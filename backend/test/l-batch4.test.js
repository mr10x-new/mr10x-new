// Batch 4 (low severity) regression tests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { start, stop, api, uniq, sentMail, db, adminToken } from './helpers.js';
import { friendlyGmailError } from '../src/gmail.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
before(start);
after(stop);

test('L-01: /api/admin/debug/otp is gone (even for an authenticated admin)', async () => {
  const admin = await adminToken();
  const r = await api('GET', '/api/admin/debug/otp', { admin });
  assert.equal(r.status, 404);
});

test('L-02: welcome email escapes the seller name', async () => {
  const email = `${uniq('wel')}@test.local`;
  await api('POST', '/api/register', { body: { name: 'Tom & Jerry', email, password: 'strongpass1' } });
  const rec = db.prepare('SELECT id, code FROM email_verifications WHERE email = ?').get(email);
  sentMail.length = 0;
  await api('POST', '/api/verify-email', { body: { verifyId: rec.id, code: rec.code } });
  await new Promise(r => setTimeout(r, 20));
  const welcome = sentMail.find(m => /مرحباً بك/.test(m.subject));
  assert.ok(welcome, 'welcome mail sent');
  assert.ok(welcome.html.includes('Tom &amp; Jerry'));
  assert.ok(!welcome.html.includes('Tom & Jerry'));
});

test('L-03: security headers — HSTS present, X-XSS-Protection removed', async () => {
  const r = await api('GET', '/api/version');
  assert.match(r.headers.get('strict-transport-security') || '', /max-age=\d+/);
  assert.equal(r.headers.get('x-xss-protection'), null);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.ok(r.headers.get('content-security-policy'));
});

test('L-04: QA status key — wrong key 404, right key 200', async () => {
  assert.equal((await api('GET', '/api/qa/status/not-the-key')).status, 404);
  assert.equal((await api('GET', `/api/qa/status/${process.env.QA_STATUS_KEY}`)).status, 200);
});

test('L-05: IMAP poll interval is 30 s', () => {
  const src = readFileSync(join(root, 'backend/src/server.js'), 'utf8');
  assert.match(src, /setInterval\(\(\) => pollImapMailboxes\(db\), 30_000\)/);
  assert.ok(!/setInterval\(\(\) => pollImapMailboxes\(db\), 5_000\)/.test(src));
});

test('L-06: no silent try{}catch{} migrations left in db.js', () => {
  const src = readFileSync(join(root, 'backend/src/db.js'), 'utf8');
  assert.ok(!/try \{ db\.exec\(`ALTER TABLE/.test(src));
});

test('L-07: expired codes are purged', async () => {
  const { purgeExpiredCodes } = await import('../src/codes.js');
  const { makeSeller } = await import('./helpers.js');
  const s = await makeSeller();
  const mb = (await api('POST', '/api/mailboxes', { token: s.token, body: { email: 'purge@box.test' } })).json;
  const slot = (await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb.id, label: 'purge' } })).json[0];
  db.prepare(`INSERT INTO codes (id, slot_id, code, received_at, expires_at) VALUES ('old-1', ?, '000000', 1, 2)`).run(slot.id);
  db.prepare(`INSERT INTO codes (id, slot_id, code, received_at, expires_at) VALUES ('old-2', ?, '000001', 1, ?)`).run(slot.id, Math.floor(Date.now() / 1000) + 600);
  const removed = purgeExpiredCodes(db);
  assert.ok(removed >= 1);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM codes WHERE id = 'old-1'`).get().n, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM codes WHERE id = 'old-2'`).get().n, 1);
});

test('L-08: Gmail errors shown to sellers are friendly, never raw payloads', () => {
  const raw = new Error('listMessages: {"error":{"code":401,"message":"Request had invalid authentication credentials"}}');
  const msg = friendlyGmailError(raw);
  assert.ok(!msg.includes('{'));
  assert.ok(!/credentials/.test(msg));
  assert.ok(msg.length > 5);
});

test('L-10: dashboard.html removed and not served', async () => {
  assert.ok(!existsSync(join(root, 'frontend/dashboard.html')));
  assert.equal((await api('GET', '/dashboard.html')).status, 404);
});

test('L-11: code.html calls the same origin', () => {
  const html = readFileSync(join(root, 'frontend/code.html'), 'utf8');
  assert.match(html, /const API = '';/);
  assert.ok(!/railway\.app/.test(html));
  assert.ok(!/MR10X_API = 'https:/.test(html));
});

test('L-12: one .env.example with names only; required vars documented', () => {
  assert.ok(!existsSync(join(root, 'backend/.env.example')));
  const env = readFileSync(join(root, '.env.example'), 'utf8');
  for (const k of ['ADMIN_PASS', 'SECRET', 'IMAP_ENCRYPT_KEY', 'TAP_SECRET_KEY', 'GOOGLE_CLIENT_ID', 'MS_CLIENT_ID', 'QA_STATUS_KEY', 'BASE_URL']) {
    assert.match(env, new RegExp(`^${k}=`, 'm'), k);
  }
  for (const line of env.split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (!m) continue;
    const v = m[2].trim();
    assert.ok(v === '' || /^(4000|587)$/.test(v), `${m[1]} must not carry a value (got ${v})`);
  }
});
