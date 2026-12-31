// サイト運営用: お知らせ・利用状況・ランキング管理・検索向け情報・広告枠
const EVENTS = ['view', 'chin', 'bj', 'poker', 'rl', 'slot', 'bac', 'pachinko', 'online', 'sports', 'share'];
const PAGES = ['/', '/about', '/terms', '/privacy', '/contact', '/guide/chinchiro', '/guide/blackjack', '/guide/poker', '/guide/casino', '/guide/pachinko', '/guide/online', '/guide/sports'];
const json = (v, status = 200) => Response.json(v, { status, headers: { 'Cache-Control': 'no-store' } });
const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // 日本時間

export class Site {
  constructor(ctx) { this.db = ctx.storage; }
  async fetch(req) {
    const b = req.method === 'POST' ? await req.json().catch(() => ({})) || {} : {};
    const path = new URL(req.url).pathname;
    const news = await this.db.get('news') || [];
    if (path === '/api/news') return json(news.slice(0, 5));
    if (path === '/api/hit') {
      if (EVENTS.includes(b.e)) {
        const k = 's:' + today(), s = await this.db.get(k) || {};
        s[b.e] = (s[b.e] || 0) + 1;
        await this.db.put(k, s);
      }
      return new Response(null, { status: 204 });
    }
    // ここからは worker.js で管理キーを確認したあとに呼ばれる
    if (b.action === 'news_add') {
      const text = String(b.text || '').trim().slice(0, 200);
      if (!text) return json({ error: '本文を入れてください' }, 400);
      news.unshift({ id: crypto.randomUUID(), date: today(), text });
      await this.db.put('news', news.slice(0, 30));
    } else if (b.action === 'news_del') await this.db.put('news', news.filter(n => n.id !== b.id));
    const stats = [...(await this.db.list({ prefix: 's:', reverse: true, limit: 14 }))].map(([k, v]) => ({ date: k.slice(2), ...v }));
    return json({ news: await this.db.get('news') || [], stats });
  }
}

const site = env => env.SITE.get(env.SITE.idFromName('main'));
const sameOrigin = (req, url) => { const o = req.headers.get('Origin'); return !o || new URL(o).host === url.host; };

async function admin(req, env) {
  if (!env.ADMIN_KEY || req.headers.get('Authorization') !== 'Bearer ' + env.ADMIN_KEY) return json({ error: '管理キーが違います' }, 401);
  const b = await req.json().catch(() => ({})) || {};
  if (b.action === 'rank_list' || b.action === 'rank_del') {
    if (!env.RANK) return json({ error: 'RANKが未設定です' }, 503);
    if (b.action === 'rank_del') {
      if (!/^[a-z0-9]{8,40}$/.test(b.id)) return json({ error: '指定が正しくありません' }, 400);
      await env.RANK.put('ban:' + b.id, '1');
      await env.RANK.delete('p:' + b.id);
    }
    const { keys } = await env.RANK.list({ prefix: 'p:' });
    return json({ rank: keys.map(k => ({ id: k.name.slice(2), ...k.metadata })).filter(x => x.id !== b.id).sort((x, y) => y.coin - x.coin).slice(0, 100) });
  }
  return site(env).fetch('https://site/api/admin', { method: 'POST', body: JSON.stringify(b) });
}

// 検索用のURL情報、問い合わせ先、広告枠をページに差し込む
async function page(req, env, url) {
  const res = await env.ASSETS.fetch(req);
  if (!(res.headers.get('Content-Type') || '').includes('text/html')) return res;
  const here = url.origin + url.pathname;
  const client = /^ca-pub-\d+$/.test(env.AD_CLIENT || '') ? env.AD_CLIENT : '';
  const slot = /^\d+$/.test(env.AD_SLOT || '') ? env.AD_SLOT : '';
  const contact = String(env.CONTACT || '');
  return new HTMLRewriter()
    .on('head', { element(e) {
      e.append(`<link rel="canonical" href="${here}"><meta property="og:url" content="${here}"><meta property="og:image" content="${url.origin}/icon-512.png"><meta name="twitter:card" content="summary">`, { html: true });
      if (client) e.append(`<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${client}" crossorigin="anonymous"></script>`, { html: true });
    } })
    .on('.adslot', { element(e) {
      if (!client || !slot) return e.remove();
      e.setInnerContent(`<small>広告</small><ins class="adsbygoogle" style="display:block" data-ad-client="${client}" data-ad-slot="${slot}" data-ad-format="auto" data-full-width-responsive="true"></ins><script>(adsbygoogle=window.adsbygoogle||[]).push({})</script>`, { html: true });
    } })
    .on('#contact', { element(e) {
      const href = /^https:\/\/[^\s"<>]+$/.test(contact) ? contact : /^[^\s"<>@]+@[^\s"<>@]+$/.test(contact) ? 'mailto:' + contact : '';
      if (href) e.setInnerContent(`<a href="${href}" rel="noopener">お問い合わせはこちら</a>`, { html: true });
    } })
    .transform(res);
}

// このファイルで扱うURLなら応答を返し、それ以外は null
export async function handleSite(req, env, url) {
  const p = url.pathname;
  if (p === '/robots.txt') return new Response(`User-agent: *\nDisallow: /admin\nDisallow: /api/\nSitemap: ${url.origin}/sitemap.xml\n`, { headers: { 'Content-Type': 'text/plain' } });
  if (p === '/sitemap.xml') return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${PAGES.map(x => `<url><loc>${url.origin}${x}</loc></url>`).join('')}</urlset>`, { headers: { 'Content-Type': 'application/xml' } });
  if (p === '/ads.txt') {
    const m = /^ca-(pub-\d+)$/.exec(env.AD_CLIENT || '');
    return m ? new Response(`google.com, ${m[1]}, DIRECT, f08c47fec0942fa0\n`, { headers: { 'Content-Type': 'text/plain' } }) : new Response('', { status: 404 });
  }
  if (p === '/api/news' || p === '/api/hit' || p === '/api/admin') {
    if (!env.SITE) return new Response('', { status: 503 });
    if (!sameOrigin(req, url)) return new Response('', { status: 403 });
    if (p !== '/api/news' && req.method !== 'POST') return new Response('', { status: 405 });
    return p === '/api/admin' ? admin(req, env) : site(env).fetch(req);
  }
  if (PAGES.includes(p) || p === '/index.html') return page(req, env, url);
  return null;
}
