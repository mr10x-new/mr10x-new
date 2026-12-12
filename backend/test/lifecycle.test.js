// Purchase-journey emails: right stage at the right time, once only, opt-out works.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller, db } from './helpers.js';
import { runLifecycleEmails, unsubscribeSig } from '../src/lifecycle.js';

before(start);
after(stop);

const DAY = 86400;
const SECRET = process.env.SECRET;
const base = 'https://mr10x.test';

function age(s, days, extra = {}) {
  const now = Math.floor(Date.now() / 1000);
  db.prepare('UPDATE sellers SET created_at = ?, subscription_expires_at = ? WHERE id = ?')
    .run(now - Math.round(days * DAY), extra.exp ?? null, s.id);
}
async function run() {
  const out = [];
  await runLifecycleEmails(db, { send: async m => out.push(m), base, secret: SECRET });
  return out;
}
const to = (mails, s) => mails.filter(m => m.to === db.prepare('SELECT email FROM sellers WHERE id = ?').get(s.id).email);

test('day 1 without a mailbox → "connect your email", sent once only', async () => {
  const s = await makeSeller(); age(s, 1.2);
  const first = to(await run(), s);
  assert.equal(first.length, 1);
  assert.match(first[0].subject, /باقي خطوة/);
  assert.match(first[0].html, /\/api\/unsubscribe\?s=/);
  assert.equal(to(await run(), s).length, 0, 'not repeated');
});

test('mailbox but no links on day 2 → "generate your first link"', async () => {
  const s = await makeSeller();
  await api('POST', '/api/mailboxes', { token: s.token, body: { email: `${s.id.slice(0, 8)}@box.test` } });
  age(s, 2.5);
  const m = to(await run(), s);
  assert.equal(m.length, 1);
  assert.match(m[0].subject, /أول رابط/);
});

test('trial ending, trial ended and win-back follow the trial clock', async () => {
  const a = await makeSeller(); age(a, 5.5);
  assert.match(to(await run(), a)[0].subject, /تخلص قريب/);
  const b = await makeSeller(); age(b, 7.5);
  assert.match(to(await run(), b)[0].subject, /انتهت تجربتك/);
  const c = await makeSeller(); age(c, 10.5);
  assert.match(to(await run(), c)[0].subject, /ينتظرون/);
});

test('old accounts outside every window get nothing (no blast on deploy)', async () => {
  const s = await makeSeller(); age(s, 25);
  assert.equal(to(await run(), s).length, 0);
});

test('paid stores: reminder before expiry and after it, not trial mails', async () => {
  const now = Math.floor(Date.now() / 1000);
  const p = await makeSeller(); age(p, 60, { exp: now + 2 * DAY });
  const m = to(await run(), p);
  assert.equal(m.length, 1);
  assert.match(m[0].subject, /يخلص قريب/);
  const q = await makeSeller(); age(q, 60, { exp: now - DAY });
  assert.match(to(await run(), q)[0].subject, /انتهى اشتراكك/);
  const fine = await makeSeller(); age(fine, 1.5, { exp: now + 20 * DAY });
  assert.equal(to(await run(), fine).length, 0, 'paying store with time left: silent');
});

test('unsubscribe link needs a valid signature and stops the emails', async () => {
  const s = await makeSeller(); age(s, 1.2);
  assert.equal((await api('GET', `/api/unsubscribe?s=${s.id}&sig=${'0'.repeat(32)}`)).status, 400);
  assert.equal((await api('GET', `/api/unsubscribe?s=${s.id}&sig=${unsubscribeSig(SECRET, s.id)}`)).status, 200);
  assert.equal(to(await run(), s).length, 0);
});
