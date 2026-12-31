// Cloudflare Workers用。KV(RANK)はランキング、Durable Object(ROOM)はオンライン対戦の部屋
import { handleSite } from './site.js';
export { Sports } from './sports.js';
export { Site } from './site.js';

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const siteRes = await handleSite(req, env, url);
    if (siteRes) return siteRes;
    const room = url.pathname.match(/^\/api\/room\/([A-Z0-9]{6})$/);
    if (room) {
      if (!env.ROOM) return new Response('', { status: 503 });
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('', { status: 426 });
      const origin = req.headers.get('Origin');
      if (origin && new URL(origin).host !== url.host) return new Response('', { status: 403 });
      return env.ROOM.get(env.ROOM.idFromName(room[1])).fetch(req);
    }
    if (url.pathname === '/api/sports' || url.pathname.startsWith('/api/sports/')) {
      if (!env.SPORTS) return new Response('', { status: 503 });
      const origin = req.headers.get('Origin');
      if (origin && new URL(origin).host !== url.host) return new Response('', { status: 403 });
      return env.SPORTS.get(env.SPORTS.idFromName('main')).fetch(req);
    }
    // ランダムマッチング。待ち行列は '_lobby' という名前のDurable Objectが1つで管理する
    if (url.pathname === '/api/match') {
      if (!env.ROOM) return new Response('', { status: 503 });
      if (req.method !== 'POST') return new Response('', { status: 405 });
      const origin = req.headers.get('Origin');
      if (origin && new URL(origin).host !== url.host) return new Response('', { status: 403 });
      return env.ROOM.get(env.ROOM.idFromName('_lobby')).fetch(req);
    }
    if (url.pathname !== '/api/rank') return env.ASSETS.fetch(req);
    // ブラウザで /api/rank を開くと設定状況を確認できる
    if (req.method === 'GET') return Response.json({ worker: 'ok', kv: env.RANK ? 'ok' : 'RANKが未設定', room: env.ROOM ? 'ok' : 'ROOMが未設定', sports: env.SPORTS ? 'ok' : 'SPORTSが未設定', site: env.SITE ? 'ok' : 'SITEが未設定' });
    if (req.method !== 'POST') return new Response('', { status: 405 });
    if (!env.RANK) return new Response('', { status: 503 });
    let b;
    try { b = await req.json(); } catch { return new Response('', { status: 400 }); }
    const coin = Math.floor(Number(b.coin));
    if (!/^[a-z0-9]{8,40}$/.test(b.id) || !(coin >= 0 && coin < 1e12)) return new Response('', { status: 400 });
    // 管理画面で削除した記録は登録し直さず、一覧だけ返す
    const banned = await env.RANK.get('ban:' + b.id);
    const me = { name: String(b.name).slice(0, 12), coin };
    if (!banned) await env.RANK.put('p:' + b.id, '', { metadata: me });
    const { keys } = await env.RANK.list({ prefix: 'p:' });
    const all = keys.filter(k => k.name !== 'p:' + b.id).map(k => k.metadata).concat(banned ? [] : [me]);
    return Response.json(all.sort((x, y) => y.coin - x.coin).slice(0, 20));
  }
};

/* ===== オンライン対戦 ===== */
const TURN_MS = 45000;          // この時間操作がないと自動で進める
const IDLE_MS = 60 * 60 * 1000; // 誰もいない部屋を消すまで
const GAMES = ['chin', 'bj', 'poker', 'rl', 'bac'];
const HANDS = 5, CHIPS = 1000;  // 増やし合いの回数と、最初に配る勝負用チップ
const REDS = [1,3,5,7,9,12,14,16,18,19,21,23,25,27,30,32,34,36];
const PICKS = { rl: ['赤', '黒', '奇数', '偶数', ...Array.from({ length: 37 }, (_, i) => String(i))], bac: ['プレイヤー', 'タイ', 'バンカー'] };
function spinRoulette() {
  const x = rand(37), red = REDS.includes(x);
  const net = (p, a) => ({ '赤': red, '黒': x && !red, '奇数': x % 2 === 1, '偶数': x && x % 2 === 0 }[p] ?? +p === x) ? a * (isNaN(p) ? 1 : 35) : -a;
  return { x, net };
}
function dealBaccarat() {
  const deck = newDeck(), v = h => h.reduce((t, c) => t + (c.n > 9 ? 0 : c.n), 0) % 10;
  const P = [deck.pop(), deck.pop()], K = [deck.pop(), deck.pop()];
  if (v(P) < 8 && v(K) < 8) {
    let t = null;
    if (v(P) <= 5) { P.push(deck.pop()); t = P[2].n > 9 ? 0 : P[2].n; }
    const k = v(K);
    if (t === null ? k <= 5 : k <= 2 || (k === 3 && t !== 8) || (k === 4 && t >= 2 && t <= 7) || (k === 5 && t >= 4 && t <= 7) || (k === 6 && (t === 6 || t === 7))) K.push(deck.pop());
  }
  const win = v(P) > v(K) ? 'プレイヤー' : v(P) < v(K) ? 'バンカー' : 'タイ';
  const net = (p, a) => win === p ? Math.floor(a * (p === 'タイ' ? 8 : p === 'バンカー' ? 0.95 : 1)) : win === 'タイ' ? 0 : -a;
  return { P, K, pv: v(P), kv: v(K), win, net };
}

const rand = n => { const a = new Uint32Array(1), lim = Math.floor(4294967296 / n) * n; do crypto.getRandomValues(a); while (a[0] >= lim); return a[0] % n; };
function newDeck() {
  const d = [];
  for (let n = 1; n <= 13; n++) for (const s of '♠♥♦♣') d.push({ n, s });
  for (let i = d.length - 1; i > 0; i--) { const j = rand(i + 1); [d[i], d[j]] = [d[j], d[i]]; }
  return d;
}
function judge(d) {
  const [a, b, c] = [...d].sort();
  if (a == c) return a == 1 ? [100, 5, 'ピンゾロ'] : [80 + a, 3, a + 'のゾロ目'];
  if (a == 4 && b == 5 && c == 6) return [70, 2, 'シゴロ'];
  if (a == 1 && b == 2 && c == 3) return [-1, 2, 'ヒフミ'];
  if (a == b) return [c, 1, c + 'の目'];
  if (b == c) return [a, 1, a + 'の目'];
  return null;
}
function rollHand() {
  const tries = []; let h = null;
  while (tries.length < 3 && !h) { const d = [1 + rand(6), 1 + rand(6), 1 + rand(6)]; tries.push(d); h = judge(d); }
  return { tries, h: h || [0, 1, '目なし'] };
}
const total = h => { let t = 0, a = 0; for (const c of h) { t += Math.min(c.n, 10); if (c.n == 1) a++; } return a && t < 12 ? t + 10 : t; };
const NAMES = ['役なし', 'ワンペア', 'ツーペア', 'スリーカード', 'ストレート', 'フラッシュ', 'フルハウス', 'フォーカード', 'ストレートフラッシュ'];
function rank(h) {
  const v = h.map(c => c.n == 1 ? 14 : c.n).sort((a, b) => b - a), n = {};
  v.forEach(x => n[x] = (n[x] || 0) + 1);
  const q = Object.entries(n).map(([x, k]) => [k, +x]).sort((a, b) => b[0] - a[0] || b[1] - a[1]), fl = h.every(c => c.s == h[0].s);
  let st = q.length == 5 && v[0] - v[4] == 4, k = q.map(x => x[1]);
  if (v.join() == '14,5,4,3,2') { st = true; k = [5]; }
  const a = q[0][0], b = q[1] ? q[1][0] : 0;
  const cat = st && fl ? 8 : a == 4 ? 7 : a == 3 && b == 2 ? 6 : fl ? 5 : st ? 4 : a == 3 ? 3 : a == 2 && b == 2 ? 2 : a == 2 ? 1 : 0;
  return { cat, key: [cat, ...k] };
}
const compare = (a, b) => { for (let i = 0; i < a.length; i++) { const d = Math.sign(a[i] - b[i]); if (d) return d; } return 0; };

export class Room {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/api/match') return this.match(req);
    // 以下の2つはロビーからの内部呼び出し専用
    if (url.pathname === '/status') {
      await this.load();
      const on = this.r.seats.filter(s => this.online(s.id));
      return Response.json({ game: this.r.game, online: on.length, mine: on.some(s => s.id === url.searchParams.get('id')) });
    }
    if (url.pathname === '/init') {
      await this.load();
      this.r.game = url.searchParams.get('game');
      this.r.bet = Number(url.searchParams.get('bet'));
      await this.commit();
      return new Response('');
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  // 同じゲームを選んで1人で待っている部屋があれば案内し、なければ自分の部屋を待ち行列に残す
  async match(req) {
    let b;
    try { b = await req.json(); } catch { return new Response('', { status: 400 }); }
    const bet = Math.floor(Number(b?.bet));
    if (!b || !/^[a-z0-9]{8,40}$/.test(b.id) || !GAMES.includes(b.game) || !(bet >= 1 && bet < 1e11)) return new Response('', { status: 400 });
    const room = code => this.env.ROOM.get(this.env.ROOM.idFromName(code));
    const exclude = Array.isArray(b.exclude) ? b.exclude : [];
    const code = await this.ctx.blockConcurrencyWhile(async () => {
      let q = await this.ctx.storage.get('q') || [];
      // 待機中の人は、自分より先に並んだ部屋へだけ移る(お互いに入れ違うのを防ぐ)
      const at = q.findIndex(e => e.code === b.current);
      const before = at < 0 ? q.length : at;
      let found = null;
      const keep = [];
      for (let k = 0; k < q.length; k++) {
        const e = q[k];
        if (found || e.code === b.current) { keep.push(e); continue; }
        const st = await (await room(e.code).fetch('https://room/status?id=' + b.id)).json();
        const fresh = Date.now() - e.ts < 10000; // 作った直後は接続前のことがある
        if (!st.online && !fresh) continue;
        keep.push(e);
        if (k < before && st.online < 2 && !st.mine && st.game === b.game && !exclude.includes(e.code)) {
          found = e.code;
          e.ts = 0;
        }
      }
      q = keep;
      let result = found || (/^[A-Z0-9]{6}$/.test(b.current) ? b.current : null);
      if (!result) {
        const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        result = Array.from({ length: 6 }, () => A[rand(32)]).join('');
        await room(result).fetch(`https://room/init?game=${b.game}&bet=${bet}`);
      }
      if (found) q = q.filter(e => e.code !== b.current);
      else if (!q.some(e => e.code === result)) q.push({ code: result, ts: Date.now() });
      await this.ctx.storage.put('q', q.slice(-200));
      return result;
    });
    return Response.json({ code });
  }

  async load() {
    this.r = await this.ctx.storage.get('r') || { seats: [], game: 'chin', bet: 100, round: null, first: 0, last: {} };
  }

  idOf(ws) { return ws.deserializeAttachment()?.id; }
  online(id, except) { return this.ctx.getWebSockets().some(w => w !== except && w.readyState === 1 && this.idOf(w) === id); }

  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    await this.load();
    const r = this.r;
    const coinOf = v => { const c = Math.floor(Number(v)); return c >= 0 && c < 1e12 ? c : 0; };

    if (m.t === 'join') {
      if (!/^[a-z0-9]{8,40}$/.test(m.id)) return ws.close(1008, 'bad id');
      if (!r.round) r.seats = r.seats.filter(s => s.id === m.id || this.online(s.id));
      let s = r.seats.find(s => s.id === m.id);
      if (!s) {
        if (r.seats.length >= 2) { ws.send(JSON.stringify({ t: 'full' })); return ws.close(1000, 'full'); }
        r.seats.push(s = { id: m.id, coin: 0, ready: false });
      }
      s.name = String(m.name || '名無し').slice(0, 12);
      s.coin = coinOf(m.coin);
      ws.serializeAttachment({ id: m.id });
      return this.commit();
    }

    const i = r.seats.findIndex(s => s.id === this.idOf(ws));
    if (i < 0) return;

    if (m.t === 'set' && !r.round) {
      const bet = Math.floor(Number(m.bet));
      if (GAMES.includes(m.game)) r.game = m.game;
      if (bet >= 1 && bet < 1e11) r.bet = bet;
      r.seats.forEach(s => s.ready = false);
    } else if (m.t === 'ready' && !r.round) {
      // 相手が直前に条件を変えた場合は、同意していない条件で始めない
      if (m.game !== r.game || m.bet !== r.bet) return this.commit();
      r.seats[i].coin = coinOf(m.coin);
      r.seats[i].ready = r.seats[i].coin >= r.bet;
      if (r.seats.length === 2 && r.seats.every(s => s.ready && this.online(s.id))) this.start();
    } else if (m.t === 'unready' && !r.round) {
      r.seats[i].ready = false;
    } else if (m.t === 'coin' && !r.round) {
      r.seats[i].coin = coinOf(m.coin);
      if (r.seats[i].coin < r.bet) r.seats[i].ready = false;
    } else if (m.t === 'act' && r.round && m.step === r.round.step) {
      if (!this.act(i, m.a, m.sel, m.amount)) return;
    } else if (m.t === 'leave' && !r.round) {
      r.seats.splice(i, 1);
      r.seats.forEach(s => s.ready = false);
      ws.serializeAttachment(null);
    } else return;
    return this.commit();
  }

  start() {
    const r = this.r, bet = r.bet, min = Math.min(r.seats[0].coin, r.seats[1].coin);
    // 開始時に双方から同額を預かる(払える範囲まで)
    const max = { chin: 10, bj: 2, poker: 10, rl: 1, bac: 1 }[r.game];
    const hold = Math.min(min, bet * max);
    const o = r.round = { rid: crypto.randomUUID(), game: r.game, bet, hold, step: 0 };
    r.seats.forEach(s => s.ready = false);
    r.first ^= 1;
    if (PICKS[o.game]) Object.assign(o, { hand: 1, chips: [CHIPS, CHIPS], sel: [null, null], prev: null, hist: [] });
    else if (o.game === 'chin') { o.turn = r.first; o.dice = [null, null]; o.offer = null; o.mult = 1; }
    else if (o.game === 'bj') {
      o.deck = newDeck();
      o.hands = [0, 1].map(() => [o.deck.pop(), o.deck.pop()]);
      o.stake = [bet, bet];
      o.done = o.hands.map(h => total(h) === 21);
      if (o.done.every(Boolean)) this.finishBJ();
    } else {
      o.deck = newDeck();
      o.hands = [0, 1].map(() => [0, 0, 0, 0, 0].map(() => o.deck.pop()));
      const ante = Math.min(bet, hold);
      o.stack = [hold - ante, hold - ante];
      o.pot = ante * 2;
      o.first = r.first;
      o.drawn = [false, false];
      this.betStreet('bet1');
    }
  }

  betStreet(street) {
    const o = this.r.round;
    Object.assign(o, { street, put: [0, 0], acted: [false, false], turn: o.first });
    if (o.stack[0] === 0) this.endStreet();
  }

  endStreet() {
    const o = this.r.round;
    o.step++;
    if (o.street === 'bet1') o.street = 'draw';
    else {
      const keys = o.hands.map(h => rank(h).key), d = compare(keys[0], keys[1]);
      const share = d > 0 ? [o.pot, 0] : d < 0 ? [0, o.pot] : [Math.floor(o.pot / 2), o.pot - Math.floor(o.pot / 2)];
      this.finish([o.stack[0] + share[0], o.stack[1] + share[1]], d === 0 ? -1 : d > 0 ? 0 : 1, { hands: o.hands, names: o.hands.map(h => NAMES[rank(h).cat]) });
    }
  }

  act(i, a, sel, amount) {
    const o = this.r.round, j = 1 - i;
    if (PICKS[o.game]) {
      if (o.sel[i]) return false;
      if (a === 'pass') o.sel[i] = { pick: null, amount: 0 };
      else {
        const v = Math.floor(Number(amount));
        if (a !== 'place' || !PICKS[o.game].includes(sel) || !(v >= 1 && v <= o.chips[i])) return false;
        o.sel[i] = { pick: sel, amount: v };
      }
      // チップがなくなった側は自動で見送り
      if (!o.sel[j] && o.chips[j] < 1) o.sel[j] = { pick: null, amount: 0 };
      if (o.sel[j]) this.resolveHand();
      return true;
    }
    if (o.game === 'chin') {
      // 倍プッシュ: 先に振る人が、誰も振っていないうちに1回だけ提案できる
      if (a === 'double') {
        if (i !== o.turn || o.dice[0] || o.dice[1] || o.offer !== null || o.mult > 1 || o.hold < o.bet * 2) return false;
        o.offer = i; o.step++;
        return true;
      }
      if (o.offer !== null) {
        if (i === o.offer) return false;
        if (a === 'accept') { o.mult = 2; o.offer = null; o.step++; return true; }
        if (a !== 'decline') return false;
        // 断ると、提案した側が元の賭け額を受け取る
        const move = Math.min(o.hold, o.bet), pay = [o.hold - move, o.hold - move];
        pay[o.offer] = o.hold + move;
        this.finish(pay, o.offer, { declined: i });
        return true;
      }
      if (a !== 'roll' || i !== o.turn) return false;
      o.dice[i] = rollHand();
      o.step++;
      if (!o.dice[j]) { o.turn = j; return true; }
      const h = o.dice.map(d => d.h), s = Math.sign(h[0][0] - h[1][0]);
      let move = 0;
      if (s) {
        const win = h[s > 0 ? 0 : 1], lose = h[s > 0 ? 1 : 0];
        move = Math.min(o.hold, o.bet * o.mult * (lose[0] < 0 ? Math.max(2, win[1]) : win[1]));
      }
      this.finish([o.hold + s * move, o.hold - s * move], s === 0 ? -1 : s > 0 ? 0 : 1, { dice: o.dice });
      return true;
    }
    if (o.game === 'bj') {
      if (o.done[i]) return false;
      const h = o.hands[i];
      if (a === 'hit') { h.push(o.deck.pop()); if (total(h) >= 21) o.done[i] = true; }
      else if (a === 'stand') o.done[i] = true;
      else if (a === 'double' && h.length === 2 && o.hold >= o.bet * 2) { o.stake[i] *= 2; h.push(o.deck.pop()); o.done[i] = true; }
      else if (a === 'surrender' && h.length === 2) o.done[i] = 'surrender';
      else return false;
      // 2人が同時に操作するので step は進めない
      if (o.done.every(Boolean)) this.finishBJ();
      return true;
    }
    if (o.street === 'draw') {
      if (a !== 'draw' || o.drawn[i]) return false;
      const pick = new Set(Array.isArray(sel) ? sel : []);
      o.hands[i] = o.hands[i].map((c, k) => pick.has(k) ? o.deck.pop() : c);
      o.drawn[i] = true;
      if (o.drawn[j]) { o.step++; this.betStreet('bet2'); }
      return true;
    }
    if (i !== o.turn) return false;
    const owe = o.put[j] - o.put[i];
    let pay = 0;
    if (a === 'fold' && owe > 0) {
      const pay2 = [o.stack[0], o.stack[1]];
      pay2[j] += o.pot;
      this.finish(pay2, j, { fold: i });
      return true;
    }
    if (a === 'check' && owe === 0) pay = 0;
    else if (a === 'call' && owe > 0) pay = Math.min(owe, o.stack[i]);
    else if ((a === 'raise' || a === 'allin') && o.stack[j] > 0) {
      if (a === 'allin') pay = o.stack[i];
      else {
        // 上乗せ額は指定できる。下限は賭け額(残りが足りなければ残り全部)
        const max = o.stack[i] - owe;
        if (max <= 0) return false;
        const add = Math.floor(Number(amount)) || o.bet;
        pay = owe + Math.min(max, Math.max(o.bet, add));
      }
    }
    else return false;
    o.stack[i] -= pay; o.put[i] += pay; o.pot += pay;
    o.acted[i] = true;
    if (o.put[i] > o.put[j]) o.acted[j] = false;
    o.step++;
    if (o.acted[0] && o.acted[1] && o.put[0] === o.put[1]) this.endStreet();
    else o.turn = j;
    return true;
  }

  resolveHand() {
    const o = this.r.round, { net, ...result } = o.game === 'rl' ? spinRoulette() : dealBaccarat();
    const bets = o.sel.map(s => ({ ...s, net: s.pick === null ? 0 : net(s.pick, s.amount) }));
    bets.forEach((b, i) => o.chips[i] += b.net);
    o.prev = { n: o.hand, ...result, bets };
    o.hist.push(o.game === 'rl' ? result.x : result.win);
    o.sel = [null, null];
    o.step++;
    if (++o.hand <= HANDS && o.chips.some(c => c > 0)) return;
    const d = Math.sign(o.chips[0] - o.chips[1]);
    const pay = d > 0 ? [o.hold * 2, 0] : d < 0 ? [0, o.hold * 2] : [o.hold, o.hold];
    this.finish(pay, d === 0 ? -1 : d > 0 ? 0 : 1, { chips: o.chips, prev: o.prev, hist: o.hist });
  }

  finishBJ() {
    const o = this.r.round, t = o.hands.map(total);
    const natural = i => t[i] === 21 && o.hands[i].length === 2;
    const sur = o.done.map(d => d === 'surrender');
    let winner = -1, move = 0;
    if (sur[0] !== sur[1]) { winner = sur[0] ? 1 : 0; move = Math.floor(o.stake[1 - winner] / 2); }
    else if (!sur[0]) {
      const score = i => t[i] > 21 ? 0 : natural(i) ? 22 : t[i];
      const s = Math.sign(score(0) - score(1));
      if (s) {
        winner = s > 0 ? 0 : 1;
        // どちらかがダブルダウンしたら、その勝負は2倍
        move = natural(winner) ? Math.floor(o.bet * 1.5) : Math.max(o.stake[0], o.stake[1]);
      }
    }
    move = Math.min(move, o.hold);
    const pay = [o.hold, o.hold];
    if (winner >= 0) { pay[winner] += move; pay[1 - winner] -= move; }
    this.finish(pay, winner, { hands: o.hands, names: t.map((v, i) => sur[i] ? 'サレンダー' : v > 21 ? v + ' バースト' : natural(i) ? 'ブラックジャック' : String(v)) });
  }

  finish(pay, winner, reveal) {
    const r = this.r, o = r.round;
    r.seats.forEach((s, i) => {
      r.last[s.id] = { rid: o.rid, game: o.game, hold: o.hold, payout: pay[i], win: winner < 0 ? 0 : winner === i ? 1 : -1, seat: i, reveal };
      s.coin += pay[i] - o.hold;
    });
    // 古い結果は20人分まで保持
    for (const k of Object.keys(r.last).slice(0, -20)) delete r.last[k];
    r.round = null;
  }

  // 本人に見せてよい情報だけを組み立てる
  view(i) {
    const r = this.r, o = r.round;
    let round = null;
    if (o) {
      const j = 1 - i;
      round = { rid: o.rid, game: o.game, bet: o.bet, hold: o.hold, step: o.step, deadline: o.deadline - Date.now() };
      if (PICKS[o.game]) Object.assign(round, { hand: o.hand, hands: HANDS, chips: o.chips, mine: o.sel[i], theirDone: !!o.sel[j], prev: o.prev, hist: o.hist });
      else if (o.game === 'chin') Object.assign(round, { turn: o.turn, dice: o.dice, offer: o.offer, mult: o.mult });
      else if (o.game === 'bj') Object.assign(round, { mine: o.hands[i], total: total(o.hands[i]), theirs: [o.hands[j][0]], theirCount: o.hands[j].length, stake: o.stake[i], done: !!o.done[i], theirDone: !!o.done[j] });
      else Object.assign(round, { mine: o.hands[i], name: NAMES[rank(o.hands[i]).cat], street: o.street, turn: o.turn, pot: o.pot, stack: o.stack[i], theirStack: o.stack[j], owe: o.put[j] - o.put[i], drawn: o.drawn[i], theirDrawn: o.drawn[j] });
    }
    return {
      t: 'state', seat: i, game: r.game, bet: r.bet, round, last: r.last[r.seats[i].id] || null,
      players: r.seats.map(s => ({ name: s.name, coin: s.coin, ready: s.ready, online: this.online(s.id, this.closing) }))
    };
  }

  async commit() {
    const r = this.r;
    if (r.round) {
      const key = r.round.rid + ':' + r.round.step;
      if (r.round.key !== key) { r.round.key = key; r.round.deadline = Date.now() + TURN_MS; }
      await this.ctx.storage.setAlarm(r.round.deadline);
    } else {
      r.seats = r.seats.filter(s => this.online(s.id, this.closing));
      await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    }
    await this.ctx.storage.put('r', r);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === this.closing || ws.readyState !== 1) continue;
      const i = r.seats.findIndex(s => s.id === this.idOf(ws));
      if (i >= 0) ws.send(JSON.stringify(this.view(i)));
    }
  }

  async webSocketClose(ws) { await this.drop(ws); }
  async webSocketError(ws) { await this.drop(ws); }
  async drop(ws) {
    try { ws.close(1000); } catch {}
    if (!this.idOf(ws)) return;
    this.closing = ws;
    await this.load();
    await this.commit();
    this.closing = null;
  }

  // 時間切れ(切断・放置)は自動で進める
  async alarm() {
    await this.load();
    const r = this.r, o = r.round;
    if (!o) {
      if (!this.ctx.getWebSockets().length) return this.ctx.storage.deleteAll();
      return this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    }
    if (Date.now() < o.deadline - 500) return this.ctx.storage.setAlarm(o.deadline);
    if (PICKS[o.game]) { const n = o.hand; for (const i of [0, 1]) if (r.round && o.hand === n && !o.sel[i]) this.act(i, 'pass'); }
    else if (o.game === 'chin') { if (o.offer !== null) this.act(1 - o.offer, 'decline'); else this.act(o.turn, 'roll'); }
    else if (o.game === 'bj') { for (const i of [0, 1]) if (r.round && !o.done[i]) this.act(i, 'stand'); }
    else if (o.street === 'draw') { for (const i of [0, 1]) if (r.round && o.street === 'draw' && !o.drawn[i]) this.act(i, 'draw', []); }
    else this.act(o.turn, o.put[1 - o.turn] > o.put[o.turn] ? 'fold' : 'check');
    await this.commit();
  }
}
