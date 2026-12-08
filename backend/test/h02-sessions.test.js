// H-02: bearer tokens are sessions with an expiry; logout and password reset
// invalidate them; the permanent api_token no longer authenticates.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { start, stop, api, makeSeller, db, sentMail } from './helpers.js';

before(start);
after(stop);

test('session token is 64 hex chars, expires in ~30 days, and api_token does not authenticate', async () => {
  const s = await makeSeller();
  assert.match(s.token, /^[a-f0-9]{64}$/);
  const row = db.prepare('SELECT expires_at FROM sessions WHERE token = ?').get(s.token);
  const now = Math.floor(Date.now() / 1000);
  assert.ok(row.expires_at > now + 29 * 86400 && row.expires_at <= now + 30 * 86400 + 5);
  const legacy = db.prepare('SELECT api_token FROM sellers WHERE id = ?').get(s.id).api_token;
  const r = await api('GET', '/api/me', { token: legacy });
  assert.equal(r.status, 401);
});

test('each login issues a new session; both remain valid until logout removes one', async () => {
  const s = await makeSeller();
  const login = await api('POST', '/api/login', { body: { email: s.email, password: s.password } });
  assert.equal(login.status, 200);
  const t2 = login.json.token;
  assert.notEqual(t2, s.token);
  assert.equal((await api('GET', '/api/me', { token: s.token })).status, 200);
  assert.equal((await api('GET', '/api/me', { token: t2 })).status, 200);
  assert.equal((await api('POST', '/api/logout', { token: t2 })).status, 200);
  assert.equal((await api('GET', '/api/me', { token: t2 })).status, 401);
  assert.equal((await api('GET', '/api/me', { token: s.token })).status, 200);
});

test('an expired session is rejected', async () => {
  const s = await makeSeller();
  db.prepare('UPDATE sessions SET expires_at = ? WHERE token = ?').run(Math.floor(Date.now() / 1000) - 1, s.token);
  assert.equal((await api('GET', '/api/me', { token: s.token })).status, 401);
});

test('password reset revokes every existing session', async () => {
  const s = await makeSeller();
  const other = (await api('POST', '/api/login', { body: { email: s.email, password: s.password } })).json.token;
  sentMail.length = 0;
  assert.equal((await api('POST', '/api/forgot-password', { body: { email: s.email } })).status, 200);
  const link = sentMail.at(-1).html.match(/token=([a-f0-9]{64})/);
  assert.ok(link, 'reset mail carries a raw token');
  const rawToken = link[1];
  // stored form is the SHA-256 of the raw token
  assert.ok(db.prepare('SELECT 1 FROM password_resets WHERE token = ?').get(createHash('sha256').update(rawToken).digest('hex')));
  const rr = await api('POST', '/api/reset-password', { body: { token: rawToken, password: 'newstrongpass2' } });
  assert.equal(rr.status, 200, rr.text);
  assert.equal((await api('GET', '/api/me', { token: s.token })).status, 401);
  assert.equal((await api('GET', '/api/me', { token: other })).status, 401);
  // old password no longer works, new one does
  assert.equal((await api('POST', '/api/login', { body: { email: s.email, password: s.password } })).status, 401);
  assert.equal((await api('POST', '/api/login', { body: { email: s.email, password: 'newstrongpass2' } })).status, 200);
});

test('malformed bearer values are rejected without touching the DB shape', async () => {
  for (const t of ['invalid.token', 'x'.repeat(64), '', 'Bearer']) {
    assert.equal((await api('GET', '/api/me', { token: t })).status, 401);
  }
});
