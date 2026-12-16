// Authenticator-app mailboxes: codes match the RFC 6238 test vectors, the setup key is stored
// encrypted and never returned, and the public code page keeps its two-view budget.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller, db } from './helpers.js';
import { parseTotpInput, totpAt, storeCurrentTotp, packTotp } from '../src/totp.js';

before(start);
after(stop);

// RFC 6238 appendix B secrets ("12345678901234567890" etc.) in base32
const S1 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const S256 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA';
const S512 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA';

test('RFC 6238 test vectors (SHA1 / SHA256 / SHA512, 8 digits)', () => {
  const v = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [2000000000, '69279037', '90698825', '38618901'],
  ];
  for (const [t, a, b, c] of v) {
    assert.equal(totpAt({ secret: S1, digits: 8, period: 30, algo: 'SHA1' }, t), a);
    assert.equal(totpAt({ secret: S256, digits: 8, period: 30, algo: 'SHA256' }, t), b);
    assert.equal(totpAt({ secret: S512, digits: 8, period: 30, algo: 'SHA512' }, t), c);
  }
  assert.equal(totpAt({ secret: S1, digits: 6, period: 30, algo: 'SHA1' }, 59), '287082');
});

test('setup key input: spaces/lowercase accepted, otpauth links parsed, junk refused', () => {
  assert.equal(parseTotpInput('gezd gnbv gy3t qojq gezd gnbv gy3t qojq').secret, S1);
  const u = parseTotpInput(`otpauth://totp/Netflix:a@b.com?secret=${S1}&issuer=Netflix&digits=8&period=60&algorithm=SHA256`);
  assert.deepEqual(u, { secret: S1, digits: 8, period: 60, algo: 'SHA256' });
  for (const bad of ['', '123456', 'NOT-BASE32-!!!!!!!!!!', 'A'.repeat(600), `otpauth://hotp/x?secret=${S1}`,
    `otpauth://totp/x?secret=${S1}&digits=7`, `otpauth://totp/x?secret=${S1}&algorithm=MD5`, 'https://evil.example/?secret=' + S1])
    assert.equal(parseTotpInput(bad), null, bad);
});

async function totpBox() {
  const s = await makeSeller();
  const mb = await api('POST', '/api/mailboxes', { token: s.token, body: { email: `acc${Date.now()}@gmail.com`, provider: 'totp' } });
  assert.equal(mb.status, 200, mb.text);
  return { s, id: mb.json.id };
}

test('API: connect stores the key encrypted, never returns it; bad key / other seller refused', async () => {
  const { s, id } = await totpBox();
  const bad = await api('POST', `/api/mailboxes/${id}/totp-connect`, { token: s.token, body: { secret: '123' } });
  assert.equal(bad.status, 400);
  const other = await makeSeller();
  const foreign = await api('POST', `/api/mailboxes/${id}/totp-connect`, { token: other.token, body: { secret: S1 } });
  assert.equal(foreign.status, 404);
  const ok = await api('POST', `/api/mailboxes/${id}/totp-connect`, { token: s.token, body: { secret: S1 } });
  assert.equal(ok.status, 200, ok.text);
  const row = db.prepare('SELECT totp_secret FROM mailboxes WHERE id = ?').get(id);
  assert.ok(row.totp_secret && !row.totp_secret.includes(S1), 'stored encrypted');
  const list = await api('GET', '/api/mailboxes', { token: s.token });
  const mine = list.json.find(m => m.id === id);
  assert.equal(mine.totp_connected, 1);
  assert.ok(!list.text.includes(S1) && !list.text.includes(row.totp_secret), 'key never leaves the server');
  const imap = await api('POST', `/api/mailboxes/${id}/imap-connect`, { token: s.token, body: { password: 'abcdefghijkl' } });
  assert.equal(imap.json.error, 'already_connected');
  const off = await api('POST', `/api/mailboxes/${id}/totp-disconnect`, { token: s.token });
  assert.equal(off.json.changed, 1);
});

test('public /api/code: current code, same response shape, key not exposed, two-view budget kept', async () => {
  const { s, id } = await totpBox();
  await api('POST', `/api/mailboxes/${id}/totp-connect`, { token: s.token, body: { secret: S1 } });
  db.prepare("INSERT INTO slots (id, seller_id, mailbox_id, label, token) VALUES (?, ?, ?, 'x', ?)").run(`st-${id}`, s.id, id, `tokt-${id}`);
  const r1 = await api('GET', `/api/code/tokt-${id}`);
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.json.status, 'ready');
  const t = Math.floor(Date.now() / 1000);
  const cfg = { secret: S1, digits: 6, period: 30, algo: 'SHA1' };
  assert.ok([totpAt(cfg, t), totpAt(cfg, t - 30), totpAt(cfg, t + 30)].includes(r1.json.code));
  assert.ok(r1.json.expires_in > 0 && r1.json.expires_in <= 30);
  assert.deepEqual(Object.keys(r1.json).sort(), ['account_email', 'account_password', 'attempts_left', 'code', 'expires_in', 'label', 'status']);
  assert.ok(!r1.text.includes(S1));
  await api('GET', `/api/code/tokt-${id}`);
  // a later window brings a new code, but must not refill the budget
  const row = db.prepare('SELECT id, totp_secret FROM mailboxes WHERE id = ?').get(id);
  await storeCurrentTotp(db, row, { now: () => t + 300, wait: async () => {} });
  const r3 = await api('GET', `/api/code/tokt-${id}`);
  assert.equal(r3.json.status, 'exhausted');
});

test('near the end of a window the next code is waited for', async () => {
  const { s, id } = await totpBox();
  db.prepare('UPDATE mailboxes SET totp_secret = ? WHERE id = ?').run(packTotp({ secret: S1, digits: 6, period: 30, algo: 'SHA1' }), id);
  db.prepare("INSERT INTO slots (id, seller_id, mailbox_id, label, token) VALUES (?, ?, ?, 'x', ?)").run(`sw-${id}`, s.id, id, `tokw-${id}`);
  let clock = 1_800_000_027; // 3 s left in its window
  const waited = [];
  const row = db.prepare('SELECT id, totp_secret FROM mailboxes WHERE id = ?').get(id);
  await storeCurrentTotp(db, row, { now: () => clock, wait: async ms => { waited.push(ms); clock += Math.ceil(ms / 1000); } });
  assert.equal(waited.length, 1);
  const c = db.prepare('SELECT code, expires_at, received_at FROM codes WHERE slot_id = ?').get(`sw-${id}`);
  assert.equal(c.code, totpAt({ secret: S1, digits: 6, period: 30, algo: 'SHA1' }, 1_800_000_031));
  assert.ok(c.expires_at - c.received_at >= 8);
});
