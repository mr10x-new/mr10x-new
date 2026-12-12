// Admin list of stores whose trial or subscription ended without renewing.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller, db, adminToken } from './helpers.js';

before(start);
after(stop);
const DAY = 86400;

test('lists ended trials and expired subscriptions only; admin-only', async () => {
  const now = Math.floor(Date.now() / 1000);
  const trialEnded = await makeSeller(), trialLive = await makeSeller(), subEnded = await makeSeller(), subLive = await makeSeller();
  const set = (s, created, exp) => db.prepare('UPDATE sellers SET created_at = ?, subscription_expires_at = ? WHERE id = ?').run(created, exp, s.id);
  set(trialEnded, now - 9 * DAY, null);
  set(trialLive, now - 2 * DAY, null);
  set(subEnded, now - 60 * DAY, now - DAY);
  set(subLive, now - 60 * DAY, now + 10 * DAY);

  assert.equal((await api('GET', '/api/admin/churned')).status, 401);
  assert.equal((await api('GET', '/api/admin/churned', { token: trialEnded.token })).status, 401);

  const r = await api('GET', '/api/admin/churned', { admin: await adminToken() });
  assert.equal(r.status, 200, r.text);
  const byId = Object.fromEntries(r.json.map(x => [x.id, x]));
  assert.equal(byId[trialEnded.id]?.kind, 'trial');
  assert.equal(byId[subEnded.id]?.kind, 'paid');
  assert.equal(byId[trialLive.id], undefined);
  assert.equal(byId[subLive.id], undefined);
});
