// M-06: wrong verification codes are limited per signup.
// M-07: registering an existing address is indistinguishable from a new one.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, uniq, db, sentMail, makeSeller } from './helpers.js';

before(start);
after(stop);

test('M-06: 5 wrong codes invalidate the signup; the right code no longer works', async () => {
  const email = `${uniq('att')}@test.local`;
  const { verifyId } = (await api('POST', '/api/register', { body: { name: 'Attempts', email, password: 'strongpass1' } })).json;
  const real = db.prepare('SELECT code FROM email_verifications WHERE id = ?').get(verifyId).code;
  const wrong = real === '000000' ? '000001' : '000000';
  for (let i = 0; i < 5; i++) {
    const r = await api('POST', '/api/verify-email', { body: { verifyId, code: wrong } });
    assert.equal(r.status, 400, r.text);
  }
  const r = await api('POST', '/api/verify-email', { body: { verifyId, code: real } });
  assert.ok([400, 404].includes(r.status), 'record must be invalid after 5 failures');
  assert.ok(!r.json?.token);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sellers WHERE email = ?').get(email).n, 0);
});

test('M-07: existing address → same 200 shape, "you already have an account" mail, no new record', async () => {
  const s = await makeSeller();
  const before = db.prepare('SELECT COUNT(*) n FROM email_verifications').get().n;
  sentMail.length = 0;
  const r = await api('POST', '/api/register', { body: { name: 'Someone', email: s.email.toUpperCase(), password: 'another-pass9' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.verify, true);
  assert.match(r.json.verifyId, /^[0-9a-f-]{36}$/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM email_verifications').get().n, before, 'no pending record created');
  assert.equal(sentMail.length, 1);
  assert.equal(sentMail[0].to, s.email);
  assert.ok(!sentMail[0].html.includes('Someone'), 'attacker-supplied name must not appear in the mail');
  assert.match(sentMail[0].subject + sentMail[0].html, /حساب/);
  // the opaque verifyId cannot be used
  const v = await api('POST', '/api/verify-email', { body: { verifyId: r.json.verifyId, code: '123456' } });
  assert.ok([400, 404].includes(v.status));
  // and the account password did not change
  assert.equal((await api('POST', '/api/login', { body: { email: s.email, password: s.password } })).status, 200);
});

test('M-07: response for a fresh address has the identical shape', async () => {
  const r = await api('POST', '/api/register', { body: { name: 'Fresh', email: `${uniq('new')}@test.local`, password: 'strongpass1' } });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ['verify', 'verifyId']);
});
