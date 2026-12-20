// Salla embedded page: the dashboard may be framed only at /salla.html and only by Salla; the
// sign-in trusts nothing from the browser — the store is whatever Salla's introspection says for the
// token — and each store gets exactly one account that cannot be entered with a password.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { start, stop, api, makeSeller, db } from './helpers.js';
import { introspectEmbeddedToken, sallaSellerEmail } from '../src/salla.js';

const SECRET = 'salla-test-webhook-secret-123456';
const realFetch = globalThis.fetch;
const calls = [];
const refreshes = [];
// token -> what Salla would answer. Anything else: 401, as Salla does for a token it did not issue.
const tokens = new Map();
let catalog = [];

before(async () => {
  process.env.SALLA_WEBHOOK_SECRET = SECRET;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!u.startsWith('https://api.salla.dev/') && !u.startsWith('https://relay.example.workers.dev/') && !u.startsWith('https://accounts.salla.sa/')) return realFetch(url, opts);
    calls.push({ url: u, headers: opts.headers || {}, body: opts.body });
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.endsWith('/oauth2/token')) {
      refreshes.push(String(opts.body));
      if (String(opts.body).includes('refresh_token=used')) return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: 'fresh-token', refresh_token: 'next-refresh', expires_in: 1209600 });
    }
    if (u.endsWith('/exchange-authority/v1/introspect')) {
      const data = tokens.get(JSON.parse(opts.body).token);
      return data ? json(200, { status: 200, success: true, data }) : json(401, { status: 401, success: false });
    }
    if (u.includes('/admin/v2/products')) return json(200, { data: u.includes('page=1') ? catalog : [] });
    if (/\/admin\/v2\/orders\/\d+\/histories$/.test(u)) return json(200, { status: 200, success: true, data: {} });
    if (/\/admin\/v2\/orders\/items\/\d+\/digital$/.test(u)) return json(201, { status: 201, success: true, data: { code: 201 } });
    return json(404, {});
  };
  await start();
});
after(async () => { globalThis.fetch = realFetch; delete process.env.SALLA_WEBHOOK_SECRET; await stop(); });

const future = () => new Date(Date.now() + 5 * 60_000).toISOString();
const login = token => api('POST', '/api/salla/embedded-login', { body: { token } });
const hook = payload => {
  const body = JSON.stringify(payload);
  return api('POST', '/api/salla/webhook', { body, headers: { 'Content-Type': 'application/json', 'x-salla-signature': createHmac('sha256', SECRET).update(body).digest('hex') } });
};

test('only /salla.html may be framed, and only by Salla', async () => {
  const embedded = await api('GET', '/salla.html');
  assert.equal(embedded.status, 200);
  assert.equal(embedded.headers.get('x-frame-options'), null);
  assert.match(embedded.headers.get('content-security-policy'), /frame-ancestors https:\/\/s\.salla\.sa https:\/\/\*\.salla\.sa$/);
  assert.equal(embedded.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(embedded.headers.get('cache-control'), 'no-store');
  for (const path of ['/index.html', '/', '/admin', '/code.html']) {
    const r = await api('GET', path);
    assert.equal(r.headers.get('x-frame-options'), 'DENY', path);
    assert.doesNotMatch(r.headers.get('content-security-policy'), /frame-ancestors/, path);
  }
});

test('a token Salla does not confirm opens nothing and creates nothing', async () => {
  const before = db.prepare('SELECT COUNT(*) n FROM sellers').get().n;
  assert.equal((await login('em_tok_forged_by_someone')).status, 401);
  assert.equal((await login('')).status, 401);
  assert.equal((await api('POST', '/api/salla/embedded-login', { body: {} })).status, 401);
  assert.equal((await api('POST', '/api/salla/embedded-login', { body: { token: { $ne: 1 } } })).status, 401);
  tokens.set('em_tok_expired_1', { merchant_id: 880001, user_id: 1, exp: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await login('em_tok_expired_1')).status, 401);
  tokens.set('em_tok_no_merchant', { user_id: 1, exp: future() });
  assert.equal((await login('em_tok_no_merchant')).status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sellers').get().n, before);
  assert.equal(await introspectEmbeddedToken('em_tok_x', async () => { throw new Error('network down'); }), null);
  // Oversized input never reaches Salla.
  calls.length = 0;
  assert.equal((await login('v'.repeat(16385))).status, 401);
  assert.equal(calls.length, 0);
});

test('a real-size Salla token (about 6,400 characters) is accepted', async () => {
  const long = 'v4s.public.' + 'A'.repeat(6414);
  tokens.set(long, { merchant_id: 880005, user_id: 2, exp: future() });
  assert.equal((await login(long)).status, 200);
});

test('the store comes from Salla, not from the request; one account per store', async () => {
  tokens.set('em_tok_store_a', { merchant_id: 880010, user_id: 7, exp: future() });
  calls.length = 0;
  // The browser claims to be another store: ignored.
  const r1 = await api('POST', '/api/salla/embedded-login', { body: { token: 'em_tok_store_a', merchant_id: 999, merchant: 999 } });
  assert.equal(r1.status, 200);
  assert.match(r1.json.token, /^[a-f0-9]{64}$/);
  assert.equal(calls[0].headers['S-Source'], '706485195');
  assert.deepEqual(JSON.parse(calls[0].body), { token: 'em_tok_store_a' });

  const store = db.prepare('SELECT * FROM salla_stores WHERE merchant_id = ?').get('880010');
  assert.equal(store.status, 'installed');
  assert.equal(db.prepare('SELECT 1 FROM salla_stores WHERE merchant_id = ?').get('999'), undefined);
  const seller = db.prepare('SELECT * FROM sellers WHERE id = ?').get(store.seller_id);
  assert.equal(seller.email, sallaSellerEmail('880010'));
  assert.equal(seller.status, 'active');
  assert.equal(seller.email_opt_out, 1);

  const me = await api('GET', '/api/me', { token: r1.json.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.id, seller.id);

  // Opening the app again is the same account, not a second one.
  const r2 = await login('em_tok_store_a');
  assert.equal(r2.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sellers WHERE email = ?').get(seller.email).n, 1);
  assert.equal((await api('GET', '/api/me', { token: r2.json.token })).json.id, seller.id);

  // Another store never lands in this account.
  tokens.set('em_tok_store_b', { merchant_id: 880011, user_id: 8, exp: future() });
  const other = await login('em_tok_store_b');
  assert.notEqual((await api('GET', '/api/me', { token: other.json.token })).json.id, seller.id);
});

test('a store account cannot be entered with a password', async () => {
  tokens.set('em_tok_store_c', { merchant_id: 880020, user_id: 9, exp: future() });
  assert.equal((await login('em_tok_store_c')).status, 200);
  const email = sallaSellerEmail('880020');
  const stored = db.prepare('SELECT password FROM sellers WHERE email = ?').get(email).password;
  for (const password of [stored, 'salla-embedded-login-only', 'x'])
    assert.equal((await api('POST', '/api/login', { body: { email, password } })).status, 401, password);
});

test('a store attached to an existing account opens that account', async () => {
  const s = await makeSeller();
  const code = (await api('POST', '/api/salla/connect-code', { token: s.token })).json.code;
  await hook({ event: 'app.settings.updated', merchant: 880030, data: { settings: { mr10x_connect_code: code } } });
  tokens.set('em_tok_store_d', { merchant_id: 880030, user_id: 3, exp: future() });
  const r = await login('em_tok_store_d');
  assert.equal(r.status, 200);
  assert.equal((await api('GET', '/api/me', { token: r.json.token })).json.id, s.id);
  assert.equal(db.prepare('SELECT 1 FROM sellers WHERE email = ?').get(sallaSellerEmail('880030')), undefined);
});

test('uninstall ends the sessions of a store-only account, not of a linked personal account', async () => {
  tokens.set('em_tok_store_e', { merchant_id: 880040, user_id: 4, exp: future() });
  const r = await login('em_tok_store_e');
  assert.equal((await api('GET', '/api/me', { token: r.json.token })).status, 200);
  assert.equal((await hook({ event: 'app.uninstalled', merchant: 880040 })).json.action, 'uninstalled');
  assert.equal((await api('GET', '/api/me', { token: r.json.token })).status, 401);

  const s = await makeSeller();
  const code = (await api('POST', '/api/salla/connect-code', { token: s.token })).json.code;
  await hook({ event: 'app.settings.updated', merchant: 880041, data: { settings: { mr10x_connect_code: code } } });
  await hook({ event: 'app.uninstalled', merchant: 880041 });
  assert.equal((await api('GET', '/api/me', { token: s.token })).status, 200);
});

test('catalog: the store\'s own products, nothing for an account with no store, login required', async () => {
  assert.equal((await api('GET', '/api/salla/catalog')).status, 401);
  await hook({ event: 'app.store.authorize', merchant: 880050, data: { access_token: 'tok-880050', refresh_token: 'ref', expires: 9999999999 } });
  tokens.set('em_tok_store_f', { merchant_id: 880050, user_id: 5, exp: future() });
  const r = await login('em_tok_store_f');
  catalog = [{ id: 2011550164, name: 'ChatGPT شهر' }, { id: 'not-a-number', name: 'x' }, { name: 'no id' }];
  calls.length = 0;
  const c = await api('GET', '/api/salla/catalog', { token: r.json.token });
  assert.deepEqual(c.json.products, [{ id: '2011550164', name: 'ChatGPT شهر' }]);
  assert.equal(calls[0].headers.authorization, 'Bearer tok-880050');
  const stranger = await makeSeller();
  assert.deepEqual((await api('GET', '/api/salla/catalog', { token: stranger.token })).json.products, []);
});

test('a paid order adds the links as a note on the Salla order, in the field Salla reads (note)', async () => {
  await hook({ event: 'app.store.authorize', merchant: 880060, data: { access_token: 'tok-880060', refresh_token: 'ref', expires: 9999999999 } });
  tokens.set('em_tok_store_g', { merchant_id: 880060, user_id: 6, exp: future() });
  const t = (await login('em_tok_store_g')).json.token;
  const mb = await api('POST', '/api/mailboxes', { token: t, body: { email: 'chatgpt880060@gmail.com', provider: 'gmail' } });
  assert.equal((await api('POST', '/api/salla/products', { token: t, body: {
    salla_product_id: '5550001', mailbox_id: mb.json.id, label: 'ChatGPT', account_email: 'a@b.co', account_password: 'pw-1' } })).status, 200);
  calls.length = 0;
  const r = await hook({ event: 'order.created', merchant: 880060, data: {
    id: 9990001, reference_id: 307290999, status: { slug: 'under_review' },
    customer: { email: 'buyer@example.com', first_name: 'A' }, items: [{ id: 7770001, product: { id: 5550001 }, quantity: 1 }, { id: 7770002, product: { id: 4040404 }, quantity: 1 }] } });
  assert.equal(r.json.action, 'delivered');
  const note = calls.find(c => c.url.endsWith('/admin/v2/orders/9990001/histories'));
  assert.ok(note, 'note sent to Salla');
  assert.equal(note.headers.authorization, 'Bearer tok-880060');
  const body = JSON.parse(note.body);
  assert.deepEqual(Object.keys(body), ['note']);
  assert.match(body.note, /307290999/);
  assert.match(body.note, /code\.html\?t=[a-f0-9]+/);
  // The link also goes on the order item, where the customer sees it; unmapped items get nothing.
  const item = calls.filter(c => /\/orders\/items\/\d+\/digital$/.test(c.url));
  assert.equal(item.length, 1);
  assert.ok(item[0].url.endsWith('/admin/v2/orders/items/7770001/digital'));
  assert.equal(item[0].headers.authorization, 'Bearer tok-880060');
  const ib = JSON.parse(item[0].body);
  assert.deepEqual(Object.keys(ib), ['code']);
  assert.match(ib.code, /^https?:\/\/[^ ]+\/code\.html\?t=[a-f0-9]+$/);
});

test('with SALLA_PROXY_URL, every Salla call goes through the relay (and a bad value is ignored)', async () => {
  await hook({ event: 'app.store.authorize', merchant: 880070, data: { access_token: 'tok-880070', refresh_token: 'ref', expires: 9999999999 } });
  tokens.set('em_tok_store_h', { merchant_id: 880070, user_id: 7, exp: future() });
  try {
    process.env.SALLA_PROXY_URL = 'https://relay.example.workers.dev/';
    calls.length = 0;
    const r = await login('em_tok_store_h');
    assert.equal(r.status, 200);
    assert.equal(calls[0].url, 'https://relay.example.workers.dev/api/exchange-authority/v1/introspect');
    assert.equal(calls[0].headers['S-Source'], '706485195');
    catalog = [{ id: 1, name: 'x' }];
    calls.length = 0;
    await api('GET', '/api/salla/catalog', { token: r.json.token });
    assert.ok(calls.length > 0);
    for (const c of calls) assert.ok(c.url.startsWith('https://relay.example.workers.dev/api/admin/v2/'), c.url);

    // Not https or with a path: ignored, calls go to Salla directly.
    for (const bad of ['http://relay.example.workers.dev', 'https://relay.example.workers.dev/x', 'javascript:alert(1)']) {
      process.env.SALLA_PROXY_URL = bad;
      calls.length = 0;
      await login('em_tok_store_h');
      assert.equal(calls[0].url, 'https://api.salla.dev/exchange-authority/v1/introspect', bad);
    }
  } finally { delete process.env.SALLA_PROXY_URL; }
});

test('several accounts per product: each takes up to its capacity, then the next one takes over', async () => {
  await hook({ event: 'app.store.authorize', merchant: 880080, data: { access_token: 'tok-880080', refresh_token: 'ref', expires: 9999999999 } });
  tokens.set('em_tok_store_i', { merchant_id: 880080, user_id: 8, exp: future() });
  const t = (await login('em_tok_store_i')).json.token;
  const mbA = (await api('POST', '/api/mailboxes', { token: t, body: { email: 'gptA880080@gmail.com', provider: 'gmail' } })).json.id;
  const mbB = (await api('POST', '/api/mailboxes', { token: t, body: { email: 'gptB880080@gmail.com', provider: 'gmail' } })).json.id;
  const add = (mailbox_id, account_email, capacity) => api('POST', '/api/salla/products', { token: t, body: {
    salla_product_id: '6660001', mailbox_id, label: 'ChatGPT', account_email, account_password: 'pw', capacity } });
  assert.equal((await add(mbA, 'gptA880080@gmail.com', 2)).status, 200);
  assert.equal((await add(mbB, 'gptB880080@gmail.com', 0)).status, 200);

  const order = (id, qty) => hook({ event: 'order.created', merchant: 880080, data: { id, reference_id: id, status: { slug: 'under_review' },
    customer: { email: 'b@example.com' }, items: [{ id: id * 10, product: { id: 6660001 }, quantity: qty }] } });
  assert.equal((await order(5100, 1)).json.action, 'delivered');  // A: 1/2
  assert.equal((await order(5101, 3)).json.action, 'delivered');  // A: 2/2, then B: 2
  const slots = db.prepare("SELECT account_email FROM slots WHERE label LIKE 'ChatGPT — طلب 510%' ORDER BY rowid").all().map(r => r.account_email);
  assert.deepEqual(slots, ['gptA880080@gmail.com', 'gptA880080@gmail.com', 'gptB880080@gmail.com', 'gptB880080@gmail.com']);

  const st = (await api('GET', '/api/salla/status', { token: t })).json.products;
  assert.deepEqual(st.map(p => [p.account_email, p.used, p.capacity]), [['gptA880080@gmail.com', 2, 2], ['gptB880080@gmail.com', 2, 0]]);
  assert.ok(!JSON.stringify(st).includes('pw'));
});

test('when every account of a product is full: no link, the merchant is told in the order history', async () => {
  await hook({ event: 'app.store.authorize', merchant: 880090, data: { access_token: 'tok-880090', refresh_token: 'ref', expires: 9999999999 } });
  tokens.set('em_tok_store_j', { merchant_id: 880090, user_id: 9, exp: future() });
  const t = (await login('em_tok_store_j')).json.token;
  const mb = (await api('POST', '/api/mailboxes', { token: t, body: { email: 'full880090@gmail.com', provider: 'gmail' } })).json.id;
  await api('POST', '/api/salla/products', { token: t, body: { salla_product_id: '7770009', mailbox_id: mb, label: 'Netflix', account_email: 'full880090@gmail.com', account_password: 'pw', capacity: 1 } });
  const order = (id, qty) => hook({ event: 'order.created', merchant: 880090, data: { id, reference_id: id, status: { slug: 'completed' },
    customer: { email: 'b@example.com' }, items: [{ id: id * 10, product: { id: 7770009 }, quantity: qty }] } });

  calls.length = 0;
  const partly = await order(5200, 2);                          // 1 fits, 1 does not
  assert.equal(partly.json.action, 'delivered');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM slots WHERE label LIKE 'Netflix — طلب 5200'").get().n, 1);
  const n1 = JSON.parse(calls.find(c => c.url.endsWith('/orders/5200/histories')).body).note;
  assert.match(n1, /Netflix: 1 بدون رابط/);

  calls.length = 0;
  const none = await order(5201, 1);
  assert.equal(none.json.action, 'accounts_full');
  assert.equal(calls.filter(c => /\/digital$/.test(c.url)).length, 0);
  assert.match(JSON.parse(calls.find(c => c.url.endsWith('/orders/5201/histories')).body).note, /امتلأت/);
});

test('adding an account serves the customers left waiting, oldest order first, on their order item', async () => {
  await hook({ event: 'app.store.authorize', merchant: 880095, data: { access_token: 'tok-880095', refresh_token: 'ref', expires: 9999999999 } });
  tokens.set('em_tok_store_w', { merchant_id: 880095, user_id: 9, exp: future() });
  const t = (await login('em_tok_store_w')).json.token;
  const mb = (await api('POST', '/api/mailboxes', { token: t, body: { email: 'wait880095@gmail.com', provider: 'gmail' } })).json.id;
  const add = (email, cap) => api('POST', '/api/salla/products', { token: t, body: { salla_product_id: '7770095', mailbox_id: mb, label: 'Shahid', account_email: email, account_password: 'pw', capacity: cap } });
  await add('s1@x.com', 1);
  const order = (id, qty) => hook({ event: 'order.created', merchant: 880095, data: { id, reference_id: id, status: { slug: 'completed' },
    customer: { email: `c${id}@example.com`, first_name: 'Sara' }, items: [{ id: id * 10, product: { id: 7770095 }, quantity: qty }] } });
  await order(5300, 1);                                            // takes the only place
  assert.equal((await order(5301, 1)).json.action, 'accounts_full');
  assert.equal((await order(5302, 2)).json.action, 'accounts_full');
  assert.equal(db.prepare("SELECT SUM(missing) n FROM salla_pending WHERE order_id IN ('5301','5302')").get().n, 3);

  calls.length = 0;
  const r = await add('s2@x.com', 2);                               // room for 2 of the 3 waiting
  assert.equal(r.json.pending_served, 2);
  assert.equal(r.json.pending_left, 1);
  const slots = db.prepare("SELECT label, account_email FROM slots WHERE label LIKE 'Shahid — طلب 530%' ORDER BY rowid").all();
  assert.deepEqual(slots.map(s => [s.label, s.account_email]), [['Shahid — طلب 5300', 's1@x.com'], ['Shahid — طلب 5301', 's2@x.com'], ['Shahid — طلب 5302', 's2@x.com']]);
  assert.ok(calls.some(c => c.url.endsWith('/orders/items/53010/digital')));
  assert.ok(calls.some(c => c.url.endsWith('/orders/items/53020/digital')));
  assert.match(JSON.parse(calls.find(c => c.url.endsWith('/orders/5302/histories')).body).note, /باقي 1 بدون رابط/);
  assert.equal(db.prepare("SELECT missing FROM salla_pending WHERE order_id = '5302'").get().missing, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM salla_pending WHERE order_id = '5301'").get().n, 0);

  // Another store's merchant cannot drain this store's queue by adding an account with the same product number.
  tokens.set('em_tok_store_other', { merchant_id: 880096, user_id: 9, exp: future() });
  await hook({ event: 'app.store.authorize', merchant: 880096, data: { access_token: 'tok-880096', refresh_token: 'ref', expires: 9999999999 } });
  const t2 = (await login('em_tok_store_other')).json.token;
  const mb2 = (await api('POST', '/api/mailboxes', { token: t2, body: { email: 'other880096@gmail.com', provider: 'gmail' } })).json.id;
  const r2 = await api('POST', '/api/salla/products', { token: t2, body: { salla_product_id: '7770095', mailbox_id: mb2, label: 'X', account_email: 'o@x.com', account_password: 'pw', capacity: 5 } });
  assert.equal(r2.json.pending_served, 0);
  assert.equal(db.prepare("SELECT missing FROM salla_pending WHERE order_id = '5302'").get().missing, 1);
});

test('the merchant is warned in the order history when 5 places or fewer are left', async () => {
  await hook({ event: 'app.store.authorize', merchant: 880097, data: { access_token: 'tok-880097', refresh_token: 'ref', expires: 9999999999 } });
  tokens.set('em_tok_store_low', { merchant_id: 880097, user_id: 9, exp: future() });
  const t = (await login('em_tok_store_low')).json.token;
  const mb = (await api('POST', '/api/mailboxes', { token: t, body: { email: 'low880097@gmail.com', provider: 'gmail' } })).json.id;
  await api('POST', '/api/salla/products', { token: t, body: { salla_product_id: '7770097', mailbox_id: mb, label: 'OSN', account_email: 'o@x.com', account_password: 'pw', capacity: 7 } });
  const order = (id, qty) => hook({ event: 'order.created', merchant: 880097, data: { id, reference_id: id, status: { slug: 'completed' },
    customer: { email: 'c@example.com' }, items: [{ id: id * 10, product: { id: 7770097 }, quantity: qty }] } });
  calls.length = 0;
  await order(5400, 1);                                                   // 6 left: no warning
  assert.doesNotMatch(JSON.parse(calls.find(c => c.url.endsWith('/orders/5400/histories')).body).note, /باقي/);
  calls.length = 0;
  await order(5401, 2);                                                   // 4 left: warned
  assert.match(JSON.parse(calls.find(c => c.url.endsWith('/orders/5401/histories')).body).note, /باقي 4 أماكن بس في حسابات OSN/);
});

test('a cancelled or refunded order loses its links and gives the places back', async () => {
  await hook({ event: 'app.store.authorize', merchant: 880098, data: { access_token: 'tok-880098', refresh_token: 'ref', expires: 9999999999 } });
  tokens.set('em_tok_store_rv', { merchant_id: 880098, user_id: 9, exp: future() });
  const t = (await login('em_tok_store_rv')).json.token;
  const mb = (await api('POST', '/api/mailboxes', { token: t, body: { email: 'rv880098@gmail.com', provider: 'gmail' } })).json.id;
  await api('POST', '/api/salla/products', { token: t, body: { salla_product_id: '7770098', mailbox_id: mb, label: 'Disney', account_email: 'd@x.com', account_password: 'pw', capacity: 2 } });
  const ev = (id, slug, qty = 1) => hook({ event: 'order.updated', merchant: 880098, data: { id, reference_id: id, status: { slug },
    customer: { email: 'c@example.com' }, items: [{ id: id * 10, product: { id: 7770098 }, quantity: qty }] } });
  assert.equal((await ev(5500, 'completed', 2)).json.action, 'delivered');
  const tokensOf = () => db.prepare("SELECT token FROM slots WHERE label = 'Disney — طلب 5500'").all().map(r => r.token);
  const before = tokensOf();
  assert.equal(before.length, 2);
  assert.equal((await api('GET', `/api/slot/${before[0]}`)).status, 200);
  assert.equal((await ev(5501, 'completed')).json.action, 'accounts_full');   // full: 5501 waits

  calls.length = 0;
  assert.equal((await ev(5500, 'canceled', 2)).json.action, 'revoked');
  assert.equal(tokensOf().length, 0);
  assert.equal((await api('GET', `/api/slot/${before[0]}`)).status, 404);
  assert.equal(db.prepare("SELECT used FROM salla_accounts WHERE salla_product_id = '7770098'").get().used, 0);
  assert.match(JSON.parse(calls.find(c => c.url.endsWith('/orders/5500/histories')).body).note, /تم إيقاف روابط/);
  // A repeated cancel event changes nothing more; cancelling the waiting order drops it from the queue.
  assert.equal((await ev(5500, 'canceled', 2)).json.action, 'nothing_to_revoke');
  assert.equal((await ev(5501, 'refunded')).json.action, 'revoked');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM salla_pending WHERE order_id = '5501'").get().n, 0);
  // Another store cannot cancel this store's orders: the merchant comes from the signed webhook.
  assert.equal((await hook({ event: 'order.updated', merchant: 880099, data: { id: 5500, status: { slug: 'canceled' }, items: [] } })).json.action, 'store_not_linked');
});

test('plan ended: the merchant is told to renew, and waiting customers get their links once Salla bills again', async () => {
  await hook({ event: 'app.store.authorize', merchant: 880100, data: { access_token: 'tok-880100', refresh_token: 'ref', expires: 9999999999 } });
  tokens.set('em_tok_store_exp', { merchant_id: 880100, user_id: 9, exp: future() });
  const t = (await login('em_tok_store_exp')).json.token;
  const mb = (await api('POST', '/api/mailboxes', { token: t, body: { email: 'exp880100@gmail.com', provider: 'gmail' } })).json.id;
  await api('POST', '/api/salla/products', { token: t, body: { salla_product_id: '7770100', mailbox_id: mb, label: 'Spotify', account_email: 's@x.com', account_password: 'pw', capacity: 0 } });
  const sid = db.prepare("SELECT seller_id FROM salla_stores WHERE merchant_id = '880100'").get().seller_id;
  const old = Math.floor(Date.now() / 1000) - 40 * 86400;
  db.prepare('UPDATE sellers SET created_at = ?, subscription_expires_at = ? WHERE id = ?').run(old, old + 31 * 86400, sid);

  calls.length = 0;
  const r = await hook({ event: 'order.created', merchant: 880100, data: { id: 5600, reference_id: 5600, status: { slug: 'completed' },
    customer: { email: 'c@example.com' }, items: [{ id: 56000, product: { id: 7770100 }, quantity: 1 }] } });
  assert.equal(r.json.action, 'accounts_full');
  assert.match(JSON.parse(calls.find(c => c.url.endsWith('/orders/5600/histories')).body).note, /اشتراكك في Mr10x انتهى/);

  calls.length = 0;
  const end = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
  await hook({ event: 'app.subscription.renewed', merchant: 880100, data: { app_type: 'app', end_date: end, plan_period: '1', price: 60, total: 69 } });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM slots WHERE label = 'Spotify — طلب 5600'").get().n, 1);
  assert.ok(calls.some(c => c.url.endsWith('/orders/items/56000/digital')));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM salla_pending WHERE order_id = '5600'").get().n, 0);
});

test('a removed mailbox takes its account with it; orders go to the next account; big quantities are served', async () => {
  await hook({ event: 'app.store.authorize', merchant: 880101, data: { access_token: 'tok-880101', refresh_token: 'ref', expires: 9999999999 } });
  tokens.set('em_tok_store_rm', { merchant_id: 880101, user_id: 9, exp: future() });
  const t = (await login('em_tok_store_rm')).json.token;
  const mbA = (await api('POST', '/api/mailboxes', { token: t, body: { email: 'a880101@gmail.com', provider: 'gmail' } })).json.id;
  const mbB = (await api('POST', '/api/mailboxes', { token: t, body: { email: 'b880101@gmail.com', provider: 'gmail' } })).json.id;
  const add = (mb, email) => api('POST', '/api/salla/products', { token: t, body: { salla_product_id: '7770101', mailbox_id: mb, label: 'Canva', account_email: email, account_password: 'pw', capacity: 0 } });
  await add(mbA, 'a@x.com'); await add(mbB, 'b@x.com');
  assert.equal((await api('DELETE', `/api/mailboxes/${mbA}`, { token: t })).status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM salla_accounts WHERE salla_product_id = '7770101'").get().n, 1);
  const r = await hook({ event: 'order.created', merchant: 880101, data: { id: 5700, reference_id: 5700, status: { slug: 'completed' },
    customer: { email: 'c@example.com' }, items: [{ id: 57000, product: { id: 7770101 }, quantity: 25 }] } });
  assert.equal(r.json.action, 'delivered');
  const emails = db.prepare("SELECT account_email FROM slots WHERE label = 'Canva — طلب 5700'").all().map(x => x.account_email);
  assert.equal(emails.length, 25);
  assert.ok(emails.every(e => e === 'b@x.com'));
});

test('an expired Salla token is refreshed once, and every call of the order uses the new token', async () => {
  process.env.SALLA_CLIENT_ID ??= 'cid'; process.env.SALLA_CLIENT_SECRET ??= 'csecret';
  await hook({ event: 'app.store.authorize', merchant: 880102, data: { access_token: 'old-token', refresh_token: 'good-refresh', expires: 1 } });
  tokens.set('em_tok_store_tok', { merchant_id: 880102, user_id: 9, exp: future() });
  const t = (await login('em_tok_store_tok')).json.token;
  const mb = (await api('POST', '/api/mailboxes', { token: t, body: { email: 'tok880102@gmail.com', provider: 'gmail' } })).json.id;
  await api('POST', '/api/salla/products', { token: t, body: { salla_product_id: '7770102', mailbox_id: mb, label: 'YT', account_email: 'y@x.com', account_password: 'pw', capacity: 0 } });
  refreshes.length = 0; calls.length = 0;
  await hook({ event: 'order.created', merchant: 880102, data: { id: 5800, reference_id: 5800, status: { slug: 'completed' },
    customer: { email: 'c@example.com' }, items: [{ id: 58000, product: { id: 7770102 }, quantity: 1 }, { id: 58001, product: { id: 7770102 }, quantity: 1 }] } });
  assert.equal(refreshes.length, 1);
  assert.ok(refreshes[0].includes('refresh_token=good-refresh'));
  const salla = calls.filter(c => /digital$|histories$/.test(c.url));
  assert.equal(salla.length, 3);
  assert.ok(salla.every(c => c.headers.authorization === 'Bearer fresh-token'));
});

test('mappings saved before accounts existed carry over as an unlimited account', async () => {
  const { initSallaSchema } = await import('../src/salla.js');
  db.prepare(`INSERT INTO salla_products (id, seller_id, salla_product_id, mailbox_id, label, account_email, account_password)
              VALUES ('legacy-map-1', 'seller-x', '8880001', 'mb-x', 'Old', 'old@x.co', 'enc')`).run();
  initSallaSchema(db);
  initSallaSchema(db); // idempotent
  const rows = db.prepare("SELECT * FROM salla_accounts WHERE id = 'legacy-map-1'").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].capacity, 0);
  assert.equal(rows[0].account_email, 'old@x.co');
});
