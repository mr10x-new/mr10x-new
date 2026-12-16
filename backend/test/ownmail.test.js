// «إيميل Mr10x»: addresses are made by the server, only the Cloudflare worker (shared secret)
// can deliver mail, codes reach the customer link, and messages are visible to their store only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller, db } from './helpers.js';
import { parseMime } from '../src/mime.js';

const SECRET = 'test-ownmail-secret-'.padEnd(40, 'x');
before(async () => { process.env.OWN_MAIL_DOMAIN = 'mr10xmail.test'; process.env.OWN_MAIL_SECRET = SECRET; await start(); });
after(async () => { delete process.env.OWN_MAIL_DOMAIN; delete process.env.OWN_MAIL_SECRET; await stop(); });

const rawMail = (to, { subject = 'Your ChatGPT code is 482913', text = 'Enter this temporary verification code to continue: 482913' } = {}) => [
  'From: OpenAI <noreply@tm.openai.com>', `To: ${to}`, `Subject: ${subject}`,
  'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="b1"', '',
  '--b1', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '',
  text.replace(/=/g, '=3D'), '--b1',
  'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
  Buffer.from(`<p>${text}</p><a href="https://example.com/verify?x=1">Verify</a>`).toString('base64'), '--b1--', ''].join('\r\n');

const inbound = (to, raw, secret = SECRET) => api('POST', '/api/ownmail/inbound', {
  body: raw, headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${secret}`, 'X-Mail-To': to },
});

test('MIME: subject (encoded words), quoted-printable and base64 parts decoded', () => {
  const m = parseMime(rawMail('a@b.c', { subject: '=?UTF-8?B?2YPZiNivINin2YTYqtit2YLZgg==?= 1234' }));
  assert.equal(m.subject, 'كود التحقق 1234');
  assert.match(m.text, /482913/);
  assert.match(m.from, /openai/i);
});

test('address is chosen by the server; a seller cannot claim one on the domain', async () => {
  const s = await makeSeller();
  const cfg = await api('GET', '/api/ownmail/config', { token: s.token });
  assert.deepEqual(cfg.json, { available: true, domain: 'mr10xmail.test' });
  const r = await api('POST', '/api/mailboxes', { token: s.token, body: { provider: 'ownmail', email: 'chosen@mr10xmail.test' } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.email, /^[a-z2-9]{10}@mr10xmail\.test$/);
  assert.notEqual(r.json.email, 'chosen@mr10xmail.test');
  const steal = await api('POST', '/api/mailboxes', { token: s.token, body: { provider: 'other', email: r.json.email } });
  assert.equal(steal.status, 400);
});

test('hidden when not configured', async () => {
  const d = process.env.OWN_MAIL_DOMAIN; delete process.env.OWN_MAIL_DOMAIN;
  try {
    const s = await makeSeller();
    const r = await api('POST', '/api/mailboxes', { token: s.token, body: { provider: 'ownmail' } });
    assert.equal(r.status, 503);
    assert.equal((await inbound('x@mr10xmail.test', rawMail('x'))).status, 401);
  } finally { process.env.OWN_MAIL_DOMAIN = d; }
});

test('inbound: wrong/missing secret refused; unknown address dropped; code reaches the link', async () => {
  const s = await makeSeller();
  const mb = await api('POST', '/api/mailboxes', { token: s.token, body: { provider: 'ownmail' } });
  const to = mb.json.email;
  assert.equal((await inbound(to, rawMail(to), 'wrong-secret-'.padEnd(40, 'y'))).status, 401);
  assert.equal((await api('POST', '/api/ownmail/inbound', { body: rawMail(to), headers: { 'Content-Type': 'text/plain', 'X-Mail-To': to } })).status, 401);
  const unknown = await inbound('nobody@mr10xmail.test', rawMail('nobody@mr10xmail.test'));
  assert.equal(unknown.json.delivered, false);
  db.prepare("INSERT INTO slots (id, seller_id, mailbox_id, label, token) VALUES (?, ?, ?, 'x', ?)").run(`so-${mb.json.id}`, s.id, mb.json.id, `toko-${mb.json.id}`);
  const ok = await inbound(to.toUpperCase(), rawMail(to));
  assert.equal(ok.json.delivered, true);
  const code = await api('GET', `/api/code/toko-${mb.json.id}`);
  assert.equal(code.json.status, 'ready');
  assert.equal(code.json.code, '482913');
});

test('messages: only the owning store sees them; kept to the latest 10; removed with the mailbox', async () => {
  const s = await makeSeller();
  const mb = await api('POST', '/api/mailboxes', { token: s.token, body: { provider: 'ownmail' } });
  const to = mb.json.email;
  for (let i = 0; i < 12; i++) await inbound(to, rawMail(to, { subject: `Welcome ${i}`, text: 'Confirm your account: https://example.com/c' }));
  const list = await api('GET', `/api/mailboxes/${mb.json.id}/messages`, { token: s.token });
  assert.equal(list.status, 200);
  assert.equal(list.json.length, 10);
  assert.match(list.json[0].body, /https:\/\/example\.com\/c/);
  const other = await makeSeller();
  assert.equal((await api('GET', `/api/mailboxes/${mb.json.id}/messages`, { token: other.token })).status, 404);
  await api('DELETE', `/api/mailboxes/${mb.json.id}`, { token: s.token });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM ownmail_messages WHERE mailbox_id = ?').get(mb.json.id).n, 0);
});
