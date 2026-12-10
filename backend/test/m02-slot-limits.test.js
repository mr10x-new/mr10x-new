// M-02: bulk `count` cannot exceed the plan / free-trial ceilings.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller, db } from './helpers.js';

before(start);
after(stop);

async function mailboxFor(s) {
  return (await api('POST', '/api/mailboxes', { token: s.token, body: { email: `${s.id.slice(0, 8)}@box.test` } })).json.id;
}
const slotCount = id => db.prepare('SELECT COUNT(*) n FROM slots WHERE seller_id = ?').get(id).n;

test('plan1: at most 3 links per mailbox, deleting frees a place, and only one mailbox', async () => {
  const s = await makeSeller({ plan: 'plan1' });
  const mb = await mailboxFor(s);
  const r = await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'x', count: 10 } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.length, 3);
  const fourth = await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'y', count: 1 } });
  assert.equal(fourth.status, 403);
  assert.equal(fourth.json.error, 'plan_limit');

  await api('DELETE', `/api/slots/${r.json[0].id}`, { token: s.token });
  const again = await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'z', count: 5 } });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.length, 1);

  const mb2 = await api('POST', '/api/mailboxes', { token: s.token, body: { email: `${s.id.slice(0, 8)}-2@box.test` } });
  assert.equal(mb2.status, 403, 'plan1 allows one mailbox only');
  assert.equal(mb2.json.code, 'plan_limit');
  assert.equal(slotCount(s.id), 3);

  // deleting the mailbox (and its links) frees the place for another app
  assert.equal((await api('DELETE', `/api/mailboxes/${mb}`, { token: s.token })).status, 200);
  const other = await api('POST', '/api/mailboxes', { token: s.token, body: { email: `${s.id.slice(0, 8)}-3@box.test` } });
  assert.equal(other.status, 200, other.text);
  assert.equal(slotCount(s.id), 0);
});

test('trial seller at 49/50 links with count:10 → only 1 created, then 403', async () => {
  const s = await makeSeller();
  const mb = await mailboxFor(s);
  db.prepare('UPDATE sellers SET trial_links_created = 49 WHERE id = ?').run(s.id);
  const r = await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'x', count: 10 } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.length, 1);
  assert.equal(db.prepare('SELECT trial_links_created n FROM sellers WHERE id = ?').get(s.id).n, 50);
  const next = await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'x', count: 1 } });
  assert.equal(next.status, 403);
  assert.equal(next.json.error, 'trial_limit');
});

test('count is clamped to 1..10 and non-numeric counts mean 1', async () => {
  const s = await makeSeller();
  const mb = await mailboxFor(s);
  assert.equal((await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'a', count: 999 } })).json.length, 10);
  assert.equal((await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'b', count: -5 } })).json.length, 1);
  assert.equal((await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'c', count: 'lots' } })).json.length, 1);
  assert.equal(slotCount(s.id), 12);
});
