// H-03: the Gmail refresh token must be stored encrypted and decrypted only when
// talking to Google. Google's endpoints are replaced by an in-process fetch mock.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.GOOGLE_CLIENT_ID = 'cid-test';
process.env.GOOGLE_CLIENT_SECRET = 'csecret-test';
process.env.GOOGLE_REDIRECT_URI = 'http://localhost/api/auth/gmail/callback';

const { start, stop, api, makeSeller, db } = await import('./helpers.js');
const { makeOAuthState, ensureFreshToken } = await import('../src/gmail.js');
const { decryptPassword } = await import('../src/crypto-utils.js');

const REFRESH = '1//0gFAKE-refresh-token-value-not-real';
const seen = { refreshBodies: [] };
const realFetch = globalThis.fetch;
before(async () => {
  await start();
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      const body = new URLSearchParams(String(opts.body));
      if (body.get('grant_type') === 'refresh_token') seen.refreshBodies.push(body.get('refresh_token'));
      return new Response(JSON.stringify({ access_token: 'at-' + Math.random(), refresh_token: REFRESH, expires_in: 3600 }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (u.startsWith('https://www.googleapis.com/oauth2/v2/userinfo')) {
      return new Response(JSON.stringify({ email: 'box@gmail.test' }), { headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(url, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await stop(); });

test('OAuth callback stores an encrypted refresh token; refresh sends the plaintext', async () => {
  const s = await makeSeller();
  const mb = (await api('POST', '/api/mailboxes', { token: s.token, body: { email: 'box@gmail.test', provider: 'gmail' } })).json;
  const state = makeOAuthState(mb.id, s.id);
  const cb = await api('GET', `/api/auth/gmail/callback?code=authcode&state=${encodeURIComponent(state)}`);
  assert.ok([302, 200].includes(cb.status), cb.text);

  const row = db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(mb.id);
  assert.ok(row.gmail_refresh_token, 'token stored');
  assert.notEqual(row.gmail_refresh_token, REFRESH, 'must not be plaintext');
  assert.ok(!row.gmail_refresh_token.includes('FAKE-refresh'));
  assert.equal(decryptPassword(row.gmail_refresh_token), REFRESH);

  // Force a refresh and check Google receives the decrypted value
  db.prepare('UPDATE mailboxes SET gmail_token_expiry = 0 WHERE id = ?').run(mb.id);
  const fresh = db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(mb.id);
  const at = await ensureFreshToken(db, fresh);
  assert.ok(at);
  assert.deepEqual(seen.refreshBodies, [REFRESH]);
});

test('legacy plaintext refresh token rows keep working', async () => {
  const s = await makeSeller();
  const mb = (await api('POST', '/api/mailboxes', { token: s.token, body: { email: 'legacy@gmail.test', provider: 'gmail' } })).json;
  db.prepare('UPDATE mailboxes SET gmail_refresh_token = ?, gmail_token_expiry = 0 WHERE id = ?').run(REFRESH, mb.id);
  seen.refreshBodies.length = 0;
  const at = await ensureFreshToken(db, db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(mb.id));
  assert.ok(at);
  assert.deepEqual(seen.refreshBodies, [REFRESH]);
});
