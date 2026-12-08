// C-02 / H-05: malformed input must yield a 4xx JSON error, never crash the
// process or leak a stack trace.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api } from './helpers.js';

before(start);
after(stop);

const bad = [
  ['POST', '/api/register', { name: 'a', email: ['a@b.co'], password: 'abcdefg' }],
  ['POST', '/api/register', { name: { x: 1 }, email: 'a@b.co', password: 12345678 }],
  ['POST', '/api/login', { email: ['x@y.z'], password: { a: 1 } }],
  ['POST', '/api/verify-email', { verifyId: 1, code: [1] }],
  ['POST', '/api/resend-verify', { verifyId: {} }],
  ['POST', '/api/forgot-password', { email: 42 }],
  ['POST', '/api/reset-password', { token: 123, password: 'abcdefg' }],
  ['POST', '/api/admin/login', { password: ['x'] }],
  ['POST', '/api/register', [1, 2, 3]],
  ['POST', '/api/register', 'null'],
];

for (const [method, path, body] of bad) {
  test(`${method} ${path} with ${JSON.stringify(body).slice(0, 40)} → 4xx, server alive`, async () => {
    const r = await api(method, path, { body });
    assert.ok(r.status >= 400 && r.status < 500, `expected 4xx, got ${r.status}: ${r.text}`);
    assert.ok(!/at .*\.js:\d+/.test(r.text) && !/TypeError/.test(r.text), 'no stack trace in response');
    const alive = await api('GET', '/api/version');
    assert.equal(alive.status, 200);
  });
}

test('malformed JSON body → 400 JSON, no HTML error page', async () => {
  const r = await api('POST', '/api/login', { body: '{"email": ', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 400);
  assert.ok(r.json, 'response is JSON');
  assert.ok(!r.text.includes('<pre>'));
});

test('oversized body → 413 JSON', async () => {
  const r = await api('POST', '/api/login', { body: { email: 'x'.repeat(70_000) } });
  assert.equal(r.status, 413);
  assert.ok(r.json);
});

test('internal errors are masked (no path, no message)', async () => {
  // A throwing route only exists in tests: register one on the fly.
  const { app } = await import('./helpers.js');
  app.get('/__boom', () => { throw new Error('secret internal detail /app/src/x.js'); });
  app.get('/__boom-async', async () => { throw new Error('secret async detail'); });
  // Routes added after boot sit behind the error middleware; move it back to the end.
  const stack = app._router.stack;
  const errIdx = stack.findIndex(l => l.handle.length === 4);
  stack.push(...stack.splice(errIdx, 1));
  for (const p of ['/__boom', '/__boom-async']) {
    const r = await api('GET', p);
    assert.equal(r.status, 500);
    assert.deepEqual(r.json, { error: 'internal' });
    assert.ok(!r.text.includes('secret'));
  }
  const alive = await api('GET', '/api/version');
  assert.equal(alive.status, 200);
});
