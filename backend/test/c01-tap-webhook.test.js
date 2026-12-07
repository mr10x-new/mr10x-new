// C-01: the Tap webhook must never activate a subscription from the request body
// alone. A local mock stands in for Tap's API (TAP_API_BASE).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.TAP_SECRET_KEY = 'sk_test_not_real';
const charges = new Map(); // id → charge object the "Tap API" returns
const tap = http.createServer((req, res) => {
  const m = req.url.match(/^\/v2\/charges\/([^/?]+)/);
  const c = m && charges.get(decodeURIComponent(m[1]));
  if (!c || req.headers.authorization !== 'Bearer sk_test_not_real') { res.writeHead(404); return res.end('{}'); }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(c));
});
await new Promise(r => tap.listen(0, '127.0.0.1', r));
process.env.TAP_API_BASE = `http://127.0.0.1:${tap.address().port}`;

const { start, stop, api, makeSeller, db } = await import('./helpers.js');
before(start);
after(async () => { await stop(); tap.close(); });

const expiry = id => db.prepare('SELECT subscription_expires_at e FROM sellers WHERE id = ?').get(id).e;

test('forged CAPTURED body for an unknown charge does NOT activate', async () => {
  const s = await makeSeller();
  const r = await api('POST', '/api/pay/tap-webhook', { body: { object: 'charge', id: 'chg_forged_0001', status: 'CAPTURED', amount: 99, customer: { email: s.email } } });
  assert.equal(r.status, 502); // lookup failed → Tap may retry, nothing changed
  assert.equal(expiry(s.id), null);
});

test('body claims CAPTURED but Tap says INITIATED → no activation', async () => {
  const s = await makeSeller();
  charges.set('chg_init_0002', { id: 'chg_init_0002', status: 'INITIATED', amount: 99, currency: 'SAR', customer: { email: s.email } });
  const r = await api('POST', '/api/pay/tap-webhook', { body: { object: 'charge', id: 'chg_init_0002', status: 'CAPTURED', amount: 99, customer: { email: s.email } } });
  assert.equal(r.status, 200);
  assert.equal(expiry(s.id), null);
});

test('body email differs from Tap record → the Tap email is used', async () => {
  const victim = await makeSeller();
  const payer = await makeSeller();
  charges.set('chg_real_0003', { id: 'chg_real_0003', status: 'CAPTURED', amount: 99, currency: 'SAR', customer: { email: payer.email } });
  const r = await api('POST', '/api/pay/tap-webhook', { body: { object: 'charge', id: 'chg_real_0003', status: 'CAPTURED', amount: 99, customer: { email: victim.email } } });
  assert.equal(r.status, 200);
  assert.equal(expiry(victim.id), null);
  assert.ok(expiry(payer.id) > Date.now() / 1000 + 29 * 86400);
});

test('zero-amount captured charge does not activate', async () => {
  const s = await makeSeller();
  charges.set('chg_zero_0004', { id: 'chg_zero_0004', status: 'CAPTURED', amount: 0, currency: 'SAR', customer: { email: s.email } });
  await api('POST', '/api/pay/tap-webhook', { body: { object: 'charge', id: 'chg_zero_0004' } });
  assert.equal(expiry(s.id), null);
});

test('genuine captured charge (wrapped in event.data) activates for 30 days, idempotent', async () => {
  const s = await makeSeller();
  charges.set('chg_ok_0005', { id: 'chg_ok_0005', status: 'CAPTURED', amount: 49.5, currency: 'SAR', customer: { email: s.email.toUpperCase() } });
  const r1 = await api('POST', '/api/pay/tap-webhook', { body: { data: { id: 'chg_ok_0005' } } });
  assert.equal(r1.status, 200);
  const e1 = expiry(s.id);
  assert.ok(e1 > Date.now() / 1000 + 29 * 86400);
  await api('POST', '/api/pay/tap-webhook', { body: { data: { id: 'chg_ok_0005' } } });
  const rows = db.prepare('SELECT COUNT(*) n FROM tap_payments WHERE charge_id = ?').get('chg_ok_0005').n;
  assert.equal(rows, 1);
});

test('garbage charge id → 400; array body → 400', async () => {
  assert.equal((await api('POST', '/api/pay/tap-webhook', { body: { object: 'charge', id: '../x' } })).status, 400);
  assert.equal((await api('POST', '/api/pay/tap-webhook', { body: [1, 2] })).status, 400);
});
