// Lists: group links per seller; a link is marked "used" once its customer received a code.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller, db } from './helpers.js';

before(start);
after(stop);

async function mailboxFor(s) {
  return (await api('POST', '/api/mailboxes', { token: s.token, body: { email: `${s.id.slice(0, 8)}@box.test` } })).json.id;
}

test('create / rename / list / delete a list; deleting keeps the links', async () => {
  const s = await makeSeller();
  const mb = await mailboxFor(s);
  const l = await api('POST', '/api/lists', { token: s.token, body: { name: 'نتفليكس' } });
  assert.equal(l.status, 200, l.text);
  const slot = await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'a', list_id: l.json.id } });
  assert.equal(slot.json[0].list_id, l.json.id);

  assert.equal((await api('PATCH', `/api/lists/${l.json.id}`, { token: s.token, body: { name: 'Netflix' } })).status, 200);
  const all = (await api('GET', '/api/lists', { token: s.token })).json;
  assert.equal(all[0].name, 'Netflix');
  assert.equal(all[0].links, 1);
  assert.equal(all[0].used, 0);

  assert.equal((await api('DELETE', `/api/lists/${l.json.id}`, { token: s.token })).status, 200);
  const slots = (await api('GET', '/api/slots', { token: s.token })).json;
  assert.equal(slots.length, 1);
  assert.equal(slots[0].list_id, null);
});

test('a list name is required', async () => {
  const s = await makeSeller();
  assert.equal((await api('POST', '/api/lists', { token: s.token, body: { name: '  ' } })).status, 400);
});

test("a seller cannot use or touch another seller's list", async () => {
  const a = await makeSeller(), b = await makeSeller();
  const mbB = await mailboxFor(b);
  const la = (await api('POST', '/api/lists', { token: a.token, body: { name: 'A' } })).json;
  const r = await api('POST', '/api/slots', { token: b.token, body: { mailbox_id: mbB, label: 'x', list_id: la.id } });
  assert.equal(r.status, 404);
  assert.equal((await api('PATCH', `/api/lists/${la.id}`, { token: b.token, body: { name: 'hacked' } })).status, 404);
  await api('DELETE', `/api/lists/${la.id}`, { token: b.token });
  assert.equal((await api('GET', '/api/lists', { token: a.token })).json.length, 1);
  const sl = (await api('POST', '/api/slots', { token: b.token, body: { mailbox_id: mbB, label: 'y' } })).json[0];
  assert.equal((await api('PATCH', `/api/slots/${sl.id}`, { token: b.token, body: { list_id: la.id } })).status, 404);
});

test('a link becomes used only after the customer receives a code', async () => {
  const s = await makeSeller();
  const mb = await mailboxFor(s);
  const sl = (await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb, label: 'z' } })).json[0];

  // no code yet → still unused
  await api('GET', `/api/code/${sl.token}`);
  assert.equal((await api('GET', '/api/slots', { token: s.token })).json[0].used_at, null);

  const now = Math.floor(Date.now() / 1000);
  db.prepare('INSERT INTO codes (id, slot_id, code, received_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run('c-' + sl.id, sl.id, '123456', now, now + 600);
  const r = await api('GET', `/api/code/${sl.token}`);
  assert.equal(r.json.status, 'ready');
  assert.ok((await api('GET', '/api/slots', { token: s.token })).json[0].used_at > 0);
});

test('seller can mark a link used / unused manually (own links only)', async () => {
  const a = await makeSeller(), b = await makeSeller();
  const mb = await mailboxFor(a);
  const sl = (await api('POST', '/api/slots', { token: a.token, body: { mailbox_id: mb, label: 'm' } })).json[0];
  assert.equal((await api('PATCH', `/api/slots/${sl.id}/used`, { token: b.token, body: { used: true } })).status, 404);
  assert.equal((await api('PATCH', `/api/slots/${sl.id}/used`, { token: a.token, body: { used: true } })).status, 200);
  assert.ok((await api('GET', '/api/slots', { token: a.token })).json[0].used_at > 0);
  await api('PATCH', `/api/slots/${sl.id}/used`, { token: a.token, body: { used: false } });
  assert.equal((await api('GET', '/api/slots', { token: a.token })).json[0].used_at, null);
});
