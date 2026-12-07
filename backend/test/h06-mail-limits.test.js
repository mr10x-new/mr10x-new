// H-06: registration / resend / forgot-password cannot be used to flood a mailbox.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, uniq, db, sentMail, makeSeller } from './helpers.js';

before(start);
after(stop);

test('4th registration for the same address within an hour → 429 and no mail', async () => {
  const email = `${uniq('rl')}@test.local`;
  for (let i = 0; i < 3; i++) {
    const r = await api('POST', '/api/register', { body: { name: 'Rate Test', email, password: 'strongpass1' } });
    assert.equal(r.status, 200, r.text);
  }
  sentMail.length = 0;
  const r = await api('POST', '/api/register', { body: { name: 'Rate Test', email, password: 'strongpass1' } });
  assert.equal(r.status, 429);
  assert.equal(sentMail.length, 0);
});

test('resend is capped at 3 per signup and never extends the expiry', async () => {
  const email = `${uniq('rs')}@test.local`;
  const reg = await api('POST', '/api/register', { body: { name: 'Resend Test', email, password: 'strongpass1' } });
  const { verifyId } = reg.json;
  const before = db.prepare('SELECT expires_at FROM email_verifications WHERE id = ?').get(verifyId).expires_at;
  for (let i = 0; i < 3; i++) {
    const r = await api('POST', '/api/resend-verify', { body: { verifyId } });
    assert.equal(r.status, 200, r.text);
  }
  const r4 = await api('POST', '/api/resend-verify', { body: { verifyId } });
  assert.equal(r4.status, 429);
  const after = db.prepare('SELECT expires_at, resend_count FROM email_verifications WHERE id = ?').get(verifyId);
  assert.equal(after.expires_at, before, 'expiry unchanged');
  assert.equal(after.resend_count, 3);
});

test('resend of an expired signup → 400, no mail', async () => {
  const email = `${uniq('rx')}@test.local`;
  const { verifyId } = (await api('POST', '/api/register', { body: { name: 'Expired', email, password: 'strongpass1' } })).json;
  db.prepare('UPDATE email_verifications SET expires_at = 1 WHERE id = ?').run(verifyId);
  sentMail.length = 0;
  assert.equal((await api('POST', '/api/resend-verify', { body: { verifyId } })).status, 400);
  assert.equal(sentMail.length, 0);
});

test('forgot-password: 4th request for the same address within an hour → 429', async () => {
  const s = await makeSeller();
  for (let i = 0; i < 3; i++) assert.equal((await api('POST', '/api/forgot-password', { body: { email: s.email } })).status, 200);
  assert.equal((await api('POST', '/api/forgot-password', { body: { email: s.email } })).status, 429);
});
