// Paying for Mr10x inside the Salla app store: one monthly plan. Salla's signed subscription events
// set the store account's paid period; unsigned bodies change nothing, a free plan grants nothing,
// cancelling keeps the paid month, and a stale "expired" never shortens a later renewal.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { start, stop, api, db } from './helpers.js';
import { sallaSellerEmail, sallaEndDate } from '../src/salla.js';

const SECRET = 'salla-test-webhook-secret-123456';
before(async () => { process.env.SALLA_WEBHOOK_SECRET = SECRET; await start(); });
after(async () => { delete process.env.SALLA_WEBHOOK_SECRET; await stop(); });

const send = (payload, signed = true) => {
  const body = JSON.stringify(payload);
  const sig = signed ? createHmac('sha256', SECRET).update(body).digest('hex') : 'bad';
  return api('POST', '/api/salla/webhook', { body, headers: { 'Content-Type': 'application/json', 'x-salla-signature': sig } });
};
const ymd = days => new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);
const sub = (merchant, event, days, extra = {}) => ({
  event, merchant, created_at: new Date().toISOString(),
  data: { app_type: 'app', plan_type: 'recurring', plan_name: 'شهرية', plan_period: '1',
    start_date: ymd(0), end_date: ymd(days), price: 60, total: 69, ...extra },
});
const expiry = merchant => db.prepare('SELECT s.subscription_expires_at e, s.plan_type p FROM sellers s WHERE s.email = ?').get(sallaSellerEmail(merchant));

test('a paid Salla plan activates the store account until its end date', async () => {
  const r = await send(sub('9001', 'app.subscription.started', 30));
  assert.equal(r.status, 200);
  assert.equal(r.json.action, 'subscribed');
  const row = expiry('9001');
  assert.equal(row.e, sallaEndDate(ymd(30)));
  assert.equal(row.p, 'plan2');
});

test('an unsigned subscription body is refused and grants nothing', async () => {
  const r = await send(sub('9002', 'app.subscription.started', 30), false);
  assert.equal(r.status, 401);
  assert.equal(expiry('9002'), undefined);
});

test('a free plan or an add-on grants no paid period', async () => {
  assert.equal((await send(sub('9003', 'app.subscription.started', 30, { price: 0, total: 0 }))).json.action, 'free_plan');
  assert.equal((await send(sub('9003', 'app.subscription.started', 30, { app_type: 'addon' }))).json.action, 'ignored');
  assert.equal(expiry('9003'), undefined);
});

test('renewal extends; cancelling keeps the paid month; expiry ends it', async () => {
  await send(sub('9004', 'app.subscription.started', 30));
  await send(sub('9004', 'app.subscription.renewed', 60));
  assert.equal(expiry('9004').e, sallaEndDate(ymd(60)));
  // An older renewal arriving late never shortens the period.
  await send(sub('9004', 'app.subscription.renewed', 30));
  assert.equal(expiry('9004').e, sallaEndDate(ymd(60)));
  await send(sub('9004', 'app.subscription.canceled', 60));
  assert.equal(expiry('9004').e, sallaEndDate(ymd(60)));
  const now = Math.floor(Date.now() / 1000);
  await send(sub('9004', 'app.subscription.expired', 0));
  // A stale "expired" for an older period leaves the renewed period alone.
  assert.equal(expiry('9004').e, sallaEndDate(ymd(60)));
  await send(sub('9004', 'app.subscription.expired', 60));
  assert.ok(expiry('9004').e <= now + 5);
});

test('Salla free trial: the store gets the full service for the trial days, and it ends with the trial', async () => {
  const r = await send({ event: 'app.trial.started', merchant: '9010', created_at: new Date().toISOString(),
    data: { app_type: 'app', plan_type: 'recurring', start_date: ymd(0), end_date: ymd(7), price: 0 } });
  assert.equal(r.json.action, 'trial_started');
  assert.equal(expiry('9010').e, sallaEndDate(ymd(7)));
  // A trial cannot grant more than a month, whatever the payload says.
  await send({ event: 'app.trial.started', merchant: '9011', data: { start_date: ymd(0), end_date: ymd(400) } });
  assert.ok(expiry('9011').e <= Math.floor(Date.now() / 1000) + 31 * 86400 + 5);
  // Paying during the trial extends; the trial's end then leaves the paid month alone.
  await send(sub('9010', 'app.subscription.started', 37));
  await send({ event: 'app.trial.expired', merchant: '9010', data: { start_date: ymd(-7), end_date: ymd(7) } });
  assert.equal(expiry('9010').e, sallaEndDate(ymd(37)));
  // Without paying, the trial's end stops the service.
  await send({ event: 'app.trial.expired', merchant: '9011', data: { end_date: ymd(400) } });
  assert.ok(expiry('9011').e <= Math.floor(Date.now() / 1000) + 5);
});
