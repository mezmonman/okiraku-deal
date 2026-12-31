// スポーツ予想。試合データは TheSportsDB から取得し、格闘技などは管理画面から手入力する
const LEAGUES = [
  { id: '4591', sport: '野球', name: 'プロ野球(NPB)', draw: false },
  { id: '4424', sport: '野球', name: 'MLB', draw: false },
  { id: '4633', sport: 'サッカー', name: 'J1リーグ', draw: true },
  { id: '4328', sport: 'サッカー', name: 'プレミアリーグ', draw: true },
  { id: '4387', sport: 'バスケ', name: 'NBA', draw: false },
];
const DONE = ['FT', 'AOT', 'AET', 'AP', 'PEN', 'MATCH FINISHED'];
const OFF = ['PST', 'POSTPONED', 'CANC', 'CANCELLED', 'ABD', 'ABANDONED', 'AWD', 'WO'];
const HOUR = 3600e3, DAY = 24 * HOUR;
// 倍率(固定)。引き分けのある競技は3択
export const odds = g => g.draw ? { home: 2.5, draw: 3, away: 2.5 } : { home: 1.9, away: 1.9 };

export function parseEvent(e, lg, now) {
  if (!e || e.idLeague !== lg.id || !e.strHomeTeam || !e.strAwayTeam) return null;
  let ts = e.strTimestamp || (e.dateEvent && e.strTime ? e.dateEvent + 'T' + e.strTime : '');
  if (ts && !/(Z|[+-]\d\d:?\d\d)$/.test(ts)) ts += 'Z';
  const start = Date.parse(ts);
  if (!start) return null;
  const status = String(e.strStatus || '').toUpperCase();
  const num = v => v === null || v === undefined || v === '' ? null : Number(v);
  const hs = num(e.intHomeScore), as = num(e.intAwayScore);
  let result = null;
  if (OFF.includes(status) || e.strPostponed === 'yes') result = 'void';
  else if (hs !== null && as !== null && (DONE.includes(status) || (!status && now - start > 8 * HOUR))) {
    // 引き分けを選べない競技で同点なら返却
    result = hs > as ? 'home' : hs < as ? 'away' : lg.draw ? 'draw' : 'void';
  }
  return { id: 'tsdb' + e.idEvent, ev: String(e.idEvent), lid: lg.id, sport: lg.sport, league: lg.name, draw: lg.draw, home: e.strHomeTeam, away: e.strAwayTeam, start, hs, as, started: !['', 'NS', 'NOT STARTED', 'TBD'].includes(status), result };
}

const json = (v, status = 200) => Response.json(v, { status, headers: { 'Cache-Control': 'no-store' } });
const uidOk = v => /^[a-z0-9]{8,40}$/.test(v);

export class Sports {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  get db() { return this.ctx.storage; }

  async fetch(req) {
    const path = new URL(req.url).pathname.replace('/api/sports', '') || '/';
    let b = {};
    if (req.method === 'POST') { try { b = await req.json() || {}; } catch { return json({ error: '形式が違います' }, 400); } }
    if (path === '/' && req.method === 'GET') {
      await this.refresh();
      return json({ games: await this.listGames(), error: await this.db.get('error') || null });
    }
    if (req.method !== 'POST') return json({ error: 'not found' }, 404);
    if (path === '/bet') return this.bet(b);
    if (path === '/sync') return this.sync(b);
    if (path === '/admin') return this.admin(req, b);
    return json({ error: 'not found' }, 404);
  }

  async games() { return [...(await this.db.list({ prefix: 'g:' })).values()]; }

  async listGames() {
    const now = Date.now();
    return (await this.games()).filter(g => g.start > now - 3 * DAY && g.start < now + 14 * DAY)
      .sort((a, b) => a.start - b.start)
      .map(g => ({ id: g.id, sport: g.sport, league: g.league, home: g.home, away: g.away, start: g.start, hs: g.hs, as: g.as, result: g.result, open: !g.result && !g.started && now < g.start, odds: odds(g) }));
  }

  // 1分に1回まで、古くなったものから最大20件を取りに行く(無料キーは1分30回まで)
  async refresh() {
    const now = Date.now();
    if (now - (await this.db.get('last') || 0) < 65e3) return;
    await this.db.put('last', now);
    const seen = await this.db.get('seen') || {}, jobs = [];
    const add = (key, url, ttl, lg) => { if (now - (seen[key] || 0) >= ttl) jobs.push({ key, url, lg, at: seen[key] || 0 }); };
    const all = await this.games();
    // 予想が入っていて結果待ちの試合を最優先で確認する
    const waiting = new Set([...(await this.db.list({ prefix: 'b:' })).values()].map(x => x.game));
    for (const g of all) if (g.ev && !g.result && g.start < now && waiting.has(g.id)) {
      add('e' + g.ev, `lookupevent.php?id=${g.ev}`, 5 * 60e3, LEAGUES.find(l => l.id === g.lid));
      if (jobs.length) jobs[jobs.length - 1].at = -1;
    }
    // 全リーグの次戦と直近の結果を先に一巡し、そのあと日ごとの予定を取る
    for (const lg of LEAGUES) {
      add('n' + lg.id, `eventsnextleague.php?id=${lg.id}`, HOUR, lg);
      add('p' + lg.id, `eventspastleague.php?id=${lg.id}`, 15 * 60e3, lg);
    }
    for (let d = -1; d <= 6; d++) for (const lg of LEAGUES) {
      const date = new Date(now + d * DAY).toISOString().slice(0, 10);
      add(lg.id + date, `eventsday.php?d=${date}&l=${lg.id}`, d <= 0 ? 10 * 60e3 : 6 * HOUR, lg);
    }
    const key = this.env.SPORTS_KEY || '123';
    let ok = 0, ng = 0;
    for (const job of jobs.sort((a, b) => a.at - b.at).slice(0, 20)) {
      try {
        const res = await fetch(`https://www.thesportsdb.com/api/v1/json/${key}/${job.url}`, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(res.status);
        const data = await res.json();
        for (const e of data.events || data.results || []) {
          const g = parseEvent(e, job.lg, now);
          if (!g) continue;
          const old = await this.db.get('g:' + g.id);
          if (old?.manual) continue;            // 手で直した結果は上書きしない
          if (old?.result && !g.result) g.result = old.result;
          await this.db.put('g:' + g.id, g);
        }
        seen[job.key] = now; ok++;
      } catch (e) { ng++; if (String(e.message) === '429') break; }
    }
    for (const k of Object.keys(seen)) if (now - seen[k] > 8 * DAY) delete seen[k];
    await this.db.put('seen', seen);
    if (ok || ng) await this.db.put('error', !ok ? '試合データを取得できませんでした' : null);
    for (const g of all) if (g.start < now - 45 * DAY) await this.db.delete('g:' + g.id);
    for (const [k, v] of await this.db.list({ prefix: 'b:' })) if (v.at < now - 60 * DAY) await this.db.delete(k);
  }

  async bet(b) {
    const amount = Math.floor(Number(b.amount));
    if (!uidOk(b.uid) || !uidOk(b.betId) || !(amount >= 1 && amount < 1e11)) return json({ error: '入力が正しくありません' }, 400);
    const k = `b:${b.uid}:${b.betId}`;
    const had = await this.db.get(k);
    if (had) return json({ ok: true, odds: had.odds });   // 再送は二重に受け付けない
    const g = await this.db.get('g:' + b.game);
    if (!g || !(b.pick in odds(g))) return json({ error: '試合が見つかりません' }, 400);
    if (g.result || g.started || Date.now() >= g.start) return json({ error: '締め切りました' }, 409);
    const mine = [...(await this.db.list({ prefix: `b:${b.uid}:` })).values()];
    if (mine.some(x => x.game === g.id)) return json({ error: 'この試合は予想済みです' }, 409);   // 1試合につき1回
    if (mine.length >= 100) return json({ error: '予想の数が上限です' }, 409);
    const rec = { game: g.id, pick: b.pick, amount, odds: odds(g)[b.pick], at: Date.now() };
    await this.db.put(k, rec);
    return json({ ok: true, odds: rec.odds });
  }

  async sync(b) {
    if (!uidOk(b.uid) || !Array.isArray(b.ids)) return json({ error: '入力が正しくありません' }, 400);
    await this.refresh();
    const out = {};
    for (const id of b.ids.slice(0, 100)) {
      const x = uidOk(id) && await this.db.get(`b:${b.uid}:${id}`);
      if (!x) { out[id] = { state: 'unknown' }; continue; }
      const g = await this.db.get('g:' + x.game);
      let result = g?.result;
      // 結果がいつまでも届かない試合は返却する
      if (!result && (!g || Date.now() - g.start > (g.manual ? 14 : 4) * DAY)) result = 'void';
      if (!result) out[id] = { state: 'open' };
      else out[id] = { state: 'done', result, payout: result === 'void' ? x.amount : result === x.pick ? Math.floor(x.amount * x.odds) : 0 };
    }
    return json({ bets: out });
  }

  // 管理用: 試合の追加と結果の入力。ADMIN_KEY を設定したときだけ使える
  async admin(req, b) {
    const key = this.env.ADMIN_KEY;
    if (!key || req.headers.get('Authorization') !== 'Bearer ' + key) return json({ error: '管理キーが違います' }, 401);
    if (b.action === 'add') {
      const start = Number(b.start), text = v => String(v || '').trim().slice(0, 40);
      if (!text(b.home) || !text(b.away) || !(start > Date.now())) return json({ error: '対戦者と、これから始まる日時を入れてください' }, 400);
      const g = { id: 'm' + crypto.randomUUID().slice(0, 12), manual: true, sport: text(b.sport) || '格闘技', league: text(b.league), draw: !!b.draw, home: text(b.home), away: text(b.away), start, hs: null, as: null, result: null };
      await this.db.put('g:' + g.id, g);
    } else if (b.action === 'result') {
      const g = await this.db.get('g:' + b.id);
      if (!g || !['home', 'away', 'draw', 'void'].includes(b.result) || (b.result === 'draw' && !g.draw)) return json({ error: '指定が正しくありません' }, 400);
      if (g.result) return json({ error: 'この試合の結果は確定済みです' }, 409);
      if (b.result !== 'void' && Date.now() < g.start) return json({ error: '開始前の試合は中止(返却)だけ指定できます' }, 409);
      Object.assign(g, { result: b.result, manual: true });
      await this.db.put('g:' + g.id, g);
    } else if (b.action !== 'list') return json({ error: '不明な操作' }, 400);
    return json({ games: await this.listGames() });
  }
}
