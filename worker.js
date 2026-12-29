// Cloudflare Pages用。KV namespaceを「RANK」という名前で紐付けて使う
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname !== '/api/rank') return env.ASSETS.fetch(req);
    // ブラウザで /api/rank を開くと設定状況を確認できる
    if (req.method === 'GET') return Response.json({ worker: 'ok', kv: env.RANK ? 'ok' : 'RANKが未設定' });
    if (req.method !== 'POST') return new Response('', { status: 405 });
    if (!env.RANK) return new Response('', { status: 503 });
    let b;
    try { b = await req.json(); } catch { return new Response('', { status: 400 }); }
    const coin = Math.floor(Number(b.coin));
    if (!/^[a-z0-9]{8,40}$/.test(b.id) || !(coin >= 0 && coin < 1e12)) return new Response('', { status: 400 });
    const me = { name: String(b.name).slice(0, 12), coin };
    await env.RANK.put('p:' + b.id, '', { metadata: me });
    const { keys } = await env.RANK.list({ prefix: 'p:' });
    const all = keys.filter(k => k.name !== 'p:' + b.id).map(k => k.metadata).concat(me);
    return Response.json(all.sort((x, y) => y.coin - x.coin).slice(0, 20));
  }
};
