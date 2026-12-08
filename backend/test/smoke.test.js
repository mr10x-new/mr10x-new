import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller } from './helpers.js';

before(start);
after(stop);

test('server boots and serves /api/version', async () => {
  const r = await api('GET', '/api/version');
  assert.equal(r.status, 200);
  assert.ok('commit' in r.json);
});

test('register → verify → /api/me works end to end', async () => {
  const s = await makeSeller();
  const me = await api('GET', '/api/me', { token: s.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.email, s.email);
});
