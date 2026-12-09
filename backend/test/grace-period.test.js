// روابط الزبائن تبقى شغالة 3 أيام بعد انتهاء اشتراك المتجر، ثم ترد 403
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller, db } from './helpers.js';

before(start);
after(stop);

async function slotFor() {
  const s = await makeSeller({ plan: 'plan2' });
  const mb = (await api('POST', '/api/mailboxes', { token: s.token, body: { email: `${s.id.slice(0, 8)}@box.test` } })).json.id;
  const r = await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'x', count: 1 } });
  assert.equal(r.status, 200, r.text);
  return { seller: s, token: r.json[0].token };
}
const setExpired = (id, daysAgo) =>
  db.prepare('UPDATE sellers SET subscription_expires_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - daysAgo * 86400, id);

test('link still works 2 days after subscription expiry', async () => {
  const { seller, token } = await slotFor();
  setExpired(seller.id, 2);
  assert.equal((await api('GET', `/api/slot/${token}`)).status, 200);
  const r = await api('GET', `/api/code/${token}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'waiting');
});

test('link is blocked 4 days after subscription expiry', async () => {
  const { seller, token } = await slotFor();
  setExpired(seller.id, 4);
  const s = await api('GET', `/api/slot/${token}`);
  assert.equal(s.status, 403);
  assert.equal(s.json.status, 'store_expired');
  const c = await api('GET', `/api/code/${token}`);
  assert.equal(c.status, 403);
  assert.equal(c.json.status, 'store_expired');
});

test('link with no expiry date is unaffected', async () => {
  const { token } = await slotFor();
  assert.equal((await api('GET', `/api/code/${token}`)).status, 200);
});
