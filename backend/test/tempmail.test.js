// Temp-mail mailboxes: readers parse each site's real response shape, only fixed hosts are called,
// old messages are never delivered, and the public code endpoint reads the inbox on demand.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller, db } from './helpers.js';
import { readTempInbox, baselineTempInbox, pollTempMailbox, isValidTempEmail, tempServiceAvailable, _resetTempState } from '../src/tempmail.js';

before(start);
after(stop);
beforeEach(_resetTempState);

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const MSG = 'مرحباً\n\nأدخل الكود التالي لتأكيد بريدك الإلكتروني:\n\n640099\n\nينتهي الكود خلال 15 دقيقة.';

function fakeFetch(routes) {
  const calls = [];
  const f = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    for (const [prefix, handler] of routes) if (String(url).startsWith(prefix)) return handler(String(url), opts);
    throw new Error('unexpected host: ' + url);
  };
  f.calls = calls;
  return f;
}

test('tempmail.plus: list + body, PIN passed through, only tempmail.plus is called', async () => {
  const f = fakeFetch([
    ['https://tempmail.plus/api/mails/2260400335?', () => json({ result: true, text: MSG, subject: 'كود تأكيد' })],
    ['https://tempmail.plus/api/mails?', () => json({ result: true, mail_list: [{ mail_id: 2260400335, from_mail: 'noreply@mr10x.co', subject: 'كود تأكيد', time: '2026-12-15 09:26:03' }] })],
  ]);
  const msgs = await readTempInbox('tmplus', 'Shop@mailto.plus', '1234', f);
  assert.equal(msgs.length, 1);
  assert.match(await msgs[0].load(), /640099/);
  assert.ok(f.calls.every(c => c.url.startsWith('https://tempmail.plus/')));
  assert.match(f.calls[0].url, /email=shop%40mailto\.plus&epin=1234/);
});

test('tempmail.plus: a PIN-protected box with a wrong PIN gives a clear error', async () => {
  const f = fakeFetch([['https://tempmail.plus/', () => json({ result: false, err: { msg: 'pin' } })]]);
  await assert.rejects(readTempInbox('tmplus', 'a@mailto.plus', 'bad', f), e => e.code === 'auth');
});

test('mail.tm: token then messages then body; wrong password is reported', async () => {
  const f = fakeFetch([
    ['https://api.mail.tm/token', (_u, o) => JSON.parse(o.body).password === 'good' ? json({ token: 'T' }) : json({ code: 401 }, 401)],
    ['https://api.mail.tm/messages?', (_u, o) => { assert.equal(o.headers.Authorization, 'Bearer T'); return json({ 'hydra:member': [{ id: 'abc123', subject: 'Code', from: { address: 'x@y.z' }, createdAt: new Date().toISOString() }] }); }],
    ['https://api.mail.tm/messages/abc123', () => json({ text: MSG })],
  ]);
  const msgs = await readTempInbox('mailtm', 'a@euploading.com', 'good', f);
  assert.match(await msgs[0].load(), /640099/);
  await assert.rejects(readTempInbox('mailtm', 'a@euploading.com', 'bad', f), e => e.code === 'auth');
  await assert.rejects(readTempInbox('mailtm', 'a@euploading.com', '', f), e => e.code === 'secret_required');
});

test('temp-mail.io: body comes with the list; the @ is not encoded; expired box is reported', async () => {
  const f = fakeFetch([['https://api.internal.temp-mail.io/api/v3/email/', u => u.includes('gone@')
    ? json({ code: 101, message: 'Email not found' }, 404)
    : json([{ id: 'm1', from: 'Mr10x <noreply@mr10x.co>', subject: 's', body_text: MSG, created_at: new Date().toISOString() }])]]);
  const msgs = await readTempInbox('tmio', 'box@olipii.com', '', f);
  assert.match(msgs[0].body, /640099/);
  assert.match(f.calls[0].url, /\/email\/box@olipii\.com\/messages$/);
  await assert.rejects(readTempInbox('tmio', 'gone@olipii.com', '', f), e => e.code === 'not_found');
});

test('temp-mail.org: unavailable without an API key; with a key reads by md5 of the address', async () => {
  delete process.env.TEMPMAIL_ORG_API_KEY;
  assert.equal(tempServiceAvailable('tmorg'), false);
  await assert.rejects(readTempInbox('tmorg', 'a@b.com', '', fakeFetch([])), e => e.code === 'unavailable');
  process.env.TEMPMAIL_ORG_API_KEY = 'k-test';
  try {
    const f = fakeFetch([['https://privatix-temp-mail-v1.p.rapidapi.com/request/mail/id/', (_u, o) => {
      assert.equal(o.headers['x-rapidapi-key'], 'k-test');
      return json([{ mail_id: 'z1', mail_subject: 'Code', mail_from: 'x', mail_text: MSG, mail_timestamp: Math.floor(Date.now() / 1000) }]);
    }]]);
    const msgs = await readTempInbox('tmorg', 'spncbtgd@fmze.net', '', f);
    assert.match(f.calls[0].url, /\/id\/[0-9a-f]{32}\/$/);
    assert.match(msgs[0].body, /640099/);
    const none = await readTempInbox('tmorg', 'a@b.com', '', fakeFetch([['https://privatix', () => json({ error: 'There are no emails yet' })]]));
    assert.deepEqual(none, []);
  } finally { delete process.env.TEMPMAIL_ORG_API_KEY; }
});

test('addresses that could change the request path are refused before any call', async () => {
  for (const e of ['a/../x@b.com', 'a?x=1@b.com', 'a@b', '@b.com', 'a b@c.com', 'a@b.com/../../x', 'a%40@b.com']) {
    assert.ok(!isValidTempEmail(e), e);
    await assert.rejects(readTempInbox('tmplus', e, '', fakeFetch([])), err => err.code === 'bad_email', e);
  }
});

test('mohmal is not offered (its addresses cannot be opened from outside the browser that made them)', async () => {
  await assert.rejects(readTempInbox('mohmal', 'a@mailna.co', '', fakeFetch([])), e => e.code === 'bad_service');
});

async function tempBox(email = `t${Date.now()}@mailto.plus`) {
  const s = await makeSeller();
  const mb = await api('POST', '/api/mailboxes', { token: s.token, body: { email, provider: 'tempmail' } });
  assert.equal(mb.status, 200, mb.text);
  return { s, id: mb.json.id };
}

test('API: tempmail provider accepted; Gmail/Outlook refused; services list hides the key-less site', async () => {
  const { s } = await tempBox();
  for (const email of ['x@gmail.com', 'x@hotmail.com']) {
    const r = await api('POST', '/api/mailboxes', { token: s.token, body: { email, provider: 'tempmail' } });
    assert.equal(r.status, 400, email);
  }
  const list = await api('GET', '/api/tempmail/services', { token: s.token });
  assert.equal(list.status, 200);
  assert.equal(list.json.find(x => x.id === 'tmorg').available, false);
  assert.ok(!list.json.find(x => x.id === 'mohmal'));
});

test('API: connect validates the site and the secret; mail.tm needs a password; unknown site refused', async () => {
  const { s, id } = await tempBox('q@euploading.com');
  const bad = await api('POST', `/api/mailboxes/${id}/tempmail-connect`, { token: s.token, body: { service: 'evil.com' } });
  assert.equal(bad.status, 400);
  const nosecret = await api('POST', `/api/mailboxes/${id}/tempmail-connect`, { token: s.token, body: { service: 'mailtm' } });
  assert.equal(nosecret.json.error, 'secret_required');
  const unavailable = await api('POST', `/api/mailboxes/${id}/tempmail-connect`, { token: s.token, body: { service: 'tmorg' } });
  assert.equal(unavailable.status, 503);
  const other = await makeSeller();
  const foreign = await api('POST', `/api/mailboxes/${id}/tempmail-connect`, { token: other.token, body: { service: 'tmplus' } });
  assert.equal(foreign.status, 404, 'another seller cannot connect my mailbox');
});

test('poll: messages present at connect time are never delivered; a new one is, once', async () => {
  const { s, id } = await tempBox();
  db.prepare("INSERT INTO slots (id, seller_id, mailbox_id, label, token) VALUES (?, ?, ?, 'x', ?)").run(`sl-${id}`, s.id, id, `tok-${id}`);
  let inbox = [{ mail_id: 1, subject: 'old', from_mail: 'a@b.c' }];
  const bodies = { 1: 'Your code is 111111', 2: MSG };
  const f = fakeFetch([['https://tempmail.plus/api/mails', u => {
    const m = u.match(/\/api\/mails\/(\d+)\?/);
    return m ? json({ result: true, text: bodies[m[1]] }) : json({ result: true, mail_list: [...inbox].reverse() });
  }]]);
  const mb = db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(id);
  await baselineTempInbox(db, id, 'tmplus', mb.email, '', f);
  db.prepare("UPDATE mailboxes SET temp_service = 'tmplus' WHERE id = ?").run(id);
  const row = db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(id);
  assert.equal(await pollTempMailbox(db, row, f), 0, 'old message ignored');
  inbox.push({ mail_id: 2, subject: 'كود', from_mail: 'noreply@mr10x.co' });
  _resetTempState();
  assert.equal(await pollTempMailbox(db, row, f), 1);
  _resetTempState();
  assert.equal(await pollTempMailbox(db, row, f), 0, 'same message not stored twice');
  const codes = db.prepare('SELECT code FROM codes WHERE slot_id = ?').all(`sl-${id}`).map(r => r.code);
  assert.deepEqual(codes, ['640099']);
});

test('public /api/code keeps its response shape for a temp-mail mailbox even when the read fails', async () => {
  const { s, id } = await tempBox();
  db.prepare("UPDATE mailboxes SET temp_service = 'tmorg' WHERE id = ?").run(id); // no API key → the read fails without any network call
  db.prepare("INSERT INTO slots (id, seller_id, mailbox_id, label, token) VALUES (?, ?, ?, 'x', ?)").run(`sp-${id}`, s.id, id, `tokp-${id}`);
  const r = await api('GET', `/api/code/tokp-${id}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'waiting');
  assert.deepEqual(Object.keys(r.json).sort(), ['account_email', 'account_password', 'label', 'status']);
});

test('temp-mail.org (billed per request) is read at most every 15 s per mailbox', async () => {
  process.env.TEMPMAIL_ORG_API_KEY = 'k-test';
  try {
    const f = fakeFetch([['https://privatix-temp-mail-v1.p.rapidapi.com/', () => json([])]]);
    const { id } = await tempBox('rate@b.com');
    db.prepare("UPDATE mailboxes SET temp_service = 'tmorg' WHERE id = ?").run(id);
    const row = db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(id);
    await pollTempMailbox(db, row, f);
    await pollTempMailbox(db, row, f);
    await pollTempMailbox(db, row, f);
    assert.equal(f.calls.length, 1);
  } finally { delete process.env.TEMPMAIL_ORG_API_KEY; }
});
