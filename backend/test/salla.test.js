// Salla app: only signed webhooks are accepted, a store links to a seller only with a fresh one-time
// code from that seller, mapped products on a paid order become links e-mailed to the customer, and
// each order is handled once.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { start, stop, api, makeSeller, db, sentMail } from './helpers.js';
import { verifySallaSignature, orderLines } from '../src/salla.js';

const SECRET = 'salla-test-webhook-secret-123456';
before(async () => { process.env.SALLA_WEBHOOK_SECRET = SECRET; await start(); });
after(async () => { delete process.env.SALLA_WEBHOOK_SECRET; await stop(); });

const sign = (body, secret = SECRET) => createHmac('sha256', secret).update(body).digest('hex');
const hook = (payload, { secret = SECRET, sig } = {}) => {
  const body = JSON.stringify(payload);
  return api('POST', '/api/salla/webhook', { body, headers: { 'Content-Type': 'application/json', 'x-salla-signature': sig ?? sign(body, secret) } });
};

test('signature: HMAC-SHA256 hex of the raw body, constant-time, wrong/missing refused', async () => {
  const raw = Buffer.from('{"a":1}');
  assert.equal(verifySallaSignature(raw, sign(raw)), true);
  assert.equal(verifySallaSignature(raw, sign(raw, 'other-secret-xxxxxxxxxxxxxx')), false);
  assert.equal(verifySallaSignature(raw, 'zz'), false);
  assert.equal(verifySallaSignature(raw, undefined), false);
  assert.equal((await hook({ event: 'app.uninstalled', merchant: 1 }, { secret: 'wrong-secret-wrong-secret' })).status, 401);
  assert.equal((await hook({ event: 'app.uninstalled', merchant: 1 }, { sig: '' })).status, 401);
});

test('order lines tolerate product.id / product_id and clamp quantity', () => {
  assert.deepEqual(orderLines({ items: [{ id: 901, product: { id: 5 }, quantity: 2, name: 'A' }, { id: 'x1', product_id: '7', quantity: 999 }, { name: 'no id' }] }),
    [{ productId: '5', qty: 2, name: 'A', itemId: '901' }, { productId: '7', qty: 100, name: '', itemId: null }]);
});

async function linkedSeller(merchant) {
  const s = await makeSeller();
  db.prepare('UPDATE sellers SET subscription_expires_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) + 86400 * 30, s.id);
  const mb = await api('POST', '/api/mailboxes', { token: s.token, body: { email: `chatgpt${merchant}@gmail.com`, provider: 'gmail' } });
  await hook({ event: 'app.store.authorize', merchant, data: { access_token: 'tok', refresh_token: 'ref', expires: 9999999999 } });
  const code = (await api('POST', '/api/salla/connect-code', { token: s.token })).json.code;
  const linked = await hook({ event: 'app.settings.updated', merchant, data: { settings: { mr10x_connect_code: code.toLowerCase() } } });
  assert.equal(linked.json.action, 'linked');
  return { s, mailboxId: mb.json.id };
}

test('linking needs a valid code; codes are one-time; tokens stored encrypted', async () => {
  const merchant = 9001;
  const bad = await hook({ event: 'app.settings.updated', merchant, data: { settings: { connect_code: 'NOPE1234' } } });
  assert.equal(bad.json.action, 'bad_code');
  const { s } = await linkedSeller(merchant);
  const row = db.prepare('SELECT * FROM salla_stores WHERE merchant_id = ?').get(String(merchant));
  assert.equal(row.seller_id, s.id);
  assert.ok(row.access_token && row.access_token !== 'tok', 'token encrypted');
  const st = await api('GET', '/api/salla/status', { token: s.token });
  assert.equal(st.json.stores.length, 1);
  assert.ok(!JSON.stringify(st.json).includes('tok'));
});

test('paid order with a mapped product → links e-mailed once; unpaid / unmapped / other store ignored', async () => {
  const merchant = 9002;
  const { s, mailboxId } = await linkedSeller(merchant);
  const other = await makeSeller();
  const map = await api('POST', '/api/salla/products', { token: s.token, body: { salla_product_id: '555', mailbox_id: mailboxId, label: 'ChatGPT شهر', account_email: 'acc@x.com', account_password: 'pw123' } });
  assert.equal(map.status, 200, map.text);
  const stolen = await api('POST', '/api/salla/products', { token: other.token, body: { salla_product_id: '555', mailbox_id: mailboxId, account_email: 'a@b.c', account_password: 'x' } });
  assert.equal(stolen.status, 404);

  const order = (id, status = 'under_review') => ({ event: 'order.created', merchant, data: { id, reference_id: 7000 + id, status: { slug: status },
    customer: { email: 'buyer@example.com', first_name: 'سعد' }, items: [{ product: { id: 555 }, quantity: 2, name: 'ChatGPT' }, { product: { id: 1 }, quantity: 1 }] } });

  const unpaid = await hook(order(1, 'payment_pending'));
  assert.equal(unpaid.json.action, 'not_paid');
  const before = sentMail.length;
  const r = await hook(order(2));
  assert.equal(r.json.action, 'delivered', r.text);
  const slots = db.prepare("SELECT * FROM slots WHERE seller_id = ? AND label LIKE '%7002%'").all(s.id);
  assert.equal(slots.length, 2);
  assert.equal(slots[0].account_email, 'acc@x.com');
  assert.equal(sentMail.length, before + 1);
  assert.equal(sentMail.at(-1).to, 'buyer@example.com');
  assert.ok(sentMail.at(-1).html.includes(slots[0].token));
  const again = await hook({ ...order(2), event: 'order.status.updated' });
  assert.equal(again.json.action, 'duplicate');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM slots WHERE label LIKE '%7002%'").get().n, 2);
  const unlinked = await hook({ ...order(3), merchant: 777777 });
  assert.equal(unlinked.json.action, 'store_not_linked');
});

test('product mapping validates input and is per seller', async () => {
  const s = await makeSeller();
  const mb = await api('POST', '/api/mailboxes', { token: s.token, body: { email: 'z@gmail.com', provider: 'gmail' } });
  assert.equal((await api('POST', '/api/salla/products', { token: s.token, body: { salla_product_id: 'abc', mailbox_id: mb.json.id, account_email: 'a@b.c', account_password: 'p' } })).status, 400);
  assert.equal((await api('POST', '/api/salla/products', { token: s.token, body: { salla_product_id: '12', mailbox_id: mb.json.id, account_email: 'a@b.c' } })).status, 400);
  const ok = await api('POST', '/api/salla/products', { token: s.token, body: { salla_product_id: '12', mailbox_id: mb.json.id, account_email: 'a@b.c', account_password: 'p' } });
  assert.equal(ok.status, 200);
  const st = await api('GET', '/api/salla/status', { token: s.token });
  assert.equal(st.json.products.length, 1);
  assert.ok(!('account_password' in st.json.products[0]));
  const del = await api('DELETE', `/api/salla/products/${st.json.products[0].id}`, { token: (await makeSeller()).token });
  assert.equal(del.json.changed, 0);
});
