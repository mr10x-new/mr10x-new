// «إيميل آخر»: Yahoo / iCloud / دومين خاص يقدر يسجل ويربط عن طريق IMAP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller, db } from './helpers.js';
import { guessHost, isSafeImapHost } from '../src/imap.js';

before(start);
after(stop);

test('provider "other" is accepted for a custom-domain mailbox and stored as such', async () => {
  const s = await makeSeller();
  const r = await api('POST', '/api/mailboxes', { token: s.token, body: { email: `shop-${s.id.slice(0, 6)}@my-store.example.com`, provider: 'other' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(db.prepare('SELECT provider FROM mailboxes WHERE id = ?').get(r.json.id).provider, 'other');
  const list = await api('GET', '/api/mailboxes', { token: s.token });
  assert.equal(list.json.find(m => m.id === r.json.id).provider, 'other');
});

test('provider "other" works for Yahoo and iCloud addresses', async () => {
  const s = await makeSeller();
  const a = await api('POST', '/api/mailboxes', { token: s.token, body: { email: `a${s.id.slice(0, 6)}@yahoo.com`, provider: 'other' } });
  assert.equal(a.status, 200, a.text);
  const b = await api('POST', '/api/mailboxes', { token: s.token, body: { email: `b${s.id.slice(0, 6)}@icloud.com`, provider: 'other' } });
  assert.equal(b.status, 200, b.text);
});

test('provider "other" refuses Google and Microsoft addresses (they have their own options)', async () => {
  const s = await makeSeller();
  for (const email of ['x@gmail.com', 'x@googlemail.com', 'x@outlook.com', 'x@hotmail.com', 'x@live.com', 'x@msn.com']) {
    const r = await api('POST', '/api/mailboxes', { token: s.token, body: { email, provider: 'other' } });
    assert.equal(r.status, 400, email);
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mailboxes WHERE seller_id = ?').get(s.id).n, 0);
});

test('an unknown provider value is not stored', async () => {
  const s = await makeSeller();
  const r = await api('POST', '/api/mailboxes', { token: s.token, body: { email: `z${s.id.slice(0, 6)}@my-store.example.com`, provider: '<script>' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(db.prepare('SELECT provider FROM mailboxes WHERE id = ?').get(r.json.id).provider, null);
});

test('custom IMAP host: unsafe hosts are refused before any connection is attempted', async () => {
  const s = await makeSeller();
  const mb = (await api('POST', '/api/mailboxes', { token: s.token, body: { email: `h${s.id.slice(0, 6)}@my-store.example.com`, provider: 'other' } })).json.id;
  for (const host of ['localhost', '127.0.0.1', '169.254.169.254', 'db.railway.internal', 'intranet', 'x.railway.app']) {
    const r = await api('POST', `/api/mailboxes/${mb}/imap-connect`, { token: s.token, body: { password: 'abcd1234efgh', host } });
    assert.equal(r.status, 400, host);
    assert.equal(r.json.error, 'bad_host', host);
  }
});

test('IMAP host guessing: known providers, custom domains, and what a seller may type', () => {
  assert.equal(guessHost('a@yahoo.com'), 'imap.mail.yahoo.com');
  assert.equal(guessHost('a@icloud.com'), 'imap.mail.me.com');
  assert.equal(guessHost('a@zoho.com'), 'imap.zoho.com');
  assert.equal(guessHost('shop@my-store.example.com'), 'imap.my-store.example.com');
  assert.ok(isSafeImapHost('imap.my-store.example.com'));
  assert.ok(isSafeImapHost('mail.hostinger.com'));
  assert.ok(!isSafeImapHost('https://mail.example.com'));
  assert.ok(!isSafeImapHost('mail.example.com/path'));
});
