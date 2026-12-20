// M-03: OTP values and mailbox addresses never appear in logs.
// M-04: attempts reset only when a *different* code arrives; a repeat of the same
//       code (or any email that yields the same digits) does not unlock the slot.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller } from './helpers.js';

before(start);
after(stop);

const logs = [];
const orig = { log: console.log, warn: console.warn, error: console.error };
function captureLogs() {
  for (const k of Object.keys(orig)) console[k] = (...a) => { logs.push(a.map(String).join(' ')); };
}
function restoreLogs() { Object.assign(console, orig); }

async function setup() {
  const s = await makeSeller();
  const mbEmail = `otp-${s.id.slice(0, 6)}@inbox.test`;
  const mb = (await api('POST', '/api/mailboxes', { token: s.token, body: { email: mbEmail } })).json;
  const slot = (await api('POST', '/api/slots', { token: s.token, body: { mailbox_id: mb.id, label: 'Netflix' } })).json[0];
  return { s, mb, mbEmail, slot };
}
const inbound = (mb, code) => api('POST', `/api/inbound/${mb.webhook_token}`, { body: { subject: 'Your code', text: `Your verification code is ${code}` } });

test('M-03: webhook logs contain neither the code nor the mailbox address', async () => {
  const { mb, mbEmail } = await setup();
  logs.length = 0; captureLogs();
  try {
    await inbound(mb, '731984');
    await api('POST', `/api/inbound/${mb.webhook_token}`, { body: { text: 'no digits here' } });
  } finally { restoreLogs(); }
  const joined = logs.join('\n');
  assert.ok(!joined.includes('731984'), 'code leaked: ' + joined);
  assert.ok(!joined.includes(mbEmail), 'mailbox address leaked: ' + joined);
});

test('M-04: one view per code; same code again does not reset it; a new code does', async () => {
  const { mb, slot } = await setup();
  await inbound(mb, '111222');
  const first = (await api('GET', `/api/code/${slot.token}`)).json;
  assert.equal(first.status, 'ready');
  assert.equal(first.attempts_left, 0);           // one code per link
  assert.equal((await api('GET', `/api/code/${slot.token}`)).json.status, 'exhausted');

  // the same code arrives again (marketing mail / replay) — still exhausted
  await inbound(mb, '111222');
  assert.equal((await api('GET', `/api/code/${slot.token}`)).json.status, 'exhausted');

  // a genuinely new code unlocks the slot and is the one delivered
  await inbound(mb, '333444');
  const r = await api('GET', `/api/code/${slot.token}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'ready');
  assert.equal(r.json.code, '333444');
});
