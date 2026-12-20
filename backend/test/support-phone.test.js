// The store's support number on the public code page: shown only when the store entered one,
// validated, and the seller's private account phone never appears there.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller, db } from './helpers.js';

before(start);
after(stop);

async function linkFor(s) {
  const mb = (await api('POST', '/api/mailboxes', { token: s.token, body: { email: `sp${s.id.slice(0, 6)}@gmail.com`, provider: 'gmail' } })).json.id;
  const token = `tok-sp-${s.id}`;
  db.prepare("INSERT INTO slots (id, seller_id, mailbox_id, label, token) VALUES (?, ?, ?, 'Netflix', ?)").run(`sl-${s.id}`, s.id, mb, token);
  return token;
}

test('no number saved: the code page gets an empty support number, not the private account phone', async () => {
  const s = await makeSeller();
  db.prepare("UPDATE sellers SET phone = '966500000001' WHERE id = ?").run(s.id);
  const t = await linkFor(s);
  const r = await api('GET', `/api/slot/${t}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.support_phone, '');
  assert.ok(!r.text.includes('966500000001'));
});

test('a saved number is normalised and shown on the code page; clearing removes it', async () => {
  const s = await makeSeller();
  const t = await linkFor(s);
  const saved = await api('PUT', '/api/me/support-phone', { token: s.token, body: { support_phone: '0551 234 567' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.support_phone, '966551234567');
  assert.equal((await api('GET', `/api/slot/${t}`)).json.support_phone, '966551234567');
  assert.equal((await api('GET', '/api/me', { token: s.token })).json.support_phone, '966551234567');
  await api('PUT', '/api/me/support-phone', { token: s.token, body: { support_phone: '' } });
  assert.equal((await api('GET', `/api/slot/${t}`)).json.support_phone, '');
});

test('bad values are refused and nothing is stored; login is required', async () => {
  const s = await makeSeller();
  for (const bad of ['abc', '12', '<script>', '9665512345678901234', 'https://evil.example']) {
    const r = await api('PUT', '/api/me/support-phone', { token: s.token, body: { support_phone: bad } });
    assert.equal(r.status, 400, bad);
  }
  assert.equal(db.prepare('SELECT support_phone FROM sellers WHERE id = ?').get(s.id).support_phone, '');
  assert.equal((await api('PUT', '/api/me/support-phone', { body: { support_phone: '966551234567' } })).status, 401);
});
