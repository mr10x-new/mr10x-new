// C-04: there is exactly one admin login path and it is rate limited.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api } from './helpers.js';

before(start);
after(stop);

test('POST /go-admin no longer exists', async () => {
  const r = await api('POST', '/go-admin', { body: { pass: process.env.ADMIN_PASS } });
  assert.equal(r.status, 404);
  assert.ok(!r.json?.token);
});

test('/api/admin/login: wrong password ×5 → 429 on the 6th, even with the right password', async () => {
  let last;
  for (let i = 0; i < 5; i++) {
    last = await api('POST', '/api/admin/login', { body: { password: 'wrong-' + i } });
    assert.equal(last.status, 401);
  }
  const blocked = await api('POST', '/api/admin/login', { body: { password: process.env.ADMIN_PASS } });
  assert.equal(blocked.status, 429);
  assert.ok(!blocked.json?.token);
});
