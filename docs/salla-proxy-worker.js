// Cloudflare Worker «mr10x-salla-proxy»: relays Mr10x's calls to Salla, so they reach Salla from
// Cloudflare's network (AS13335), which is the network registered in the app's access policy in the
// Salla Partners portal. Railway's outbound address changes, so it cannot be registered itself.
//
// It forwards only these paths, and nothing else:
//   /api/admin/v2/...                         → https://api.salla.dev/admin/v2/...
//   /api/exchange-authority/v1/introspect     → https://api.salla.dev/exchange-authority/v1/introspect
//   /accounts/oauth2/token                    → https://accounts.salla.sa/oauth2/token
// It holds no secret: every request still needs the store's own Salla token (or, for the token
// endpoint, the app's client secret), sent by the Mr10x server. Railway: SALLA_PROXY_URL=<worker URL>.
const ALLOWED_HEADERS = ['authorization', 'content-type', 'accept', 's-source'];

function target(pathname) {
  if (/^\/api\/admin\/v2\/[A-Za-z0-9_\-/.]*$/.test(pathname) && !pathname.includes('..')) {
    return 'https://api.salla.dev' + pathname.slice(4);
  }
  if (pathname === '/api/exchange-authority/v1/introspect') return 'https://api.salla.dev/exchange-authority/v1/introspect';
  if (pathname === '/accounts/oauth2/token') return 'https://accounts.salla.sa/oauth2/token';
  return null;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/') return new Response('mr10x salla proxy');
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(request.method)) return new Response('method', { status: 405 });
    const to = target(url.pathname);
    if (!to) return new Response('not found', { status: 404 });

    const headers = new Headers();
    for (const h of ALLOWED_HEADERS) {
      const v = request.headers.get(h);
      if (v) headers.set(h, v);
    }
    const init = { method: request.method, headers, redirect: 'manual' };
    if (request.method !== 'GET') init.body = await request.arrayBuffer();
    const res = await fetch(to + url.search, init);
    const out = new Headers();
    const ct = res.headers.get('content-type');
    if (ct) out.set('content-type', ct);
    return new Response(res.body, { status: res.status, headers: out });
  },
};
