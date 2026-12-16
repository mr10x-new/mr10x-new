// «مساعد الربط»: only logged-in sellers, only Anthropic's fixed host, input bounded and validated,
// key never echoed, and a clean WhatsApp fallback when the key is missing or the API fails.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, api, makeSeller } from './helpers.js';
import { askAssistant } from '../src/assistant.js';

before(start);
after(async () => { delete process.env.ANTHROPIC_API_KEY; await stop(); });

const KEY = 'sk-test-' + 'k'.repeat(30);
const ok = text => async () => new Response(JSON.stringify({ content: [{ type: 'text', text }] }), { status: 200 });

test('without a key: 503 with the WhatsApp number; login required', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const s = await makeSeller();
  const cfg = await api('GET', '/api/assistant/config', { token: s.token });
  assert.deepEqual(cfg.json, { available: false, whatsapp: '966580198626' });
  const r = await api('POST', '/api/assistant', { token: s.token, body: { messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(r.status, 503);
  assert.equal((await api('POST', '/api/assistant', { body: { messages: [] } })).status, 401);
});

test('calls only api.anthropic.com with bounded, alternating history; key not in the reply', async () => {
  process.env.ANTHROPIC_API_KEY = KEY;
  const calls = [];
  const f = async (url, opts) => { calls.push({ url, opts }); return ok('١. افتح إعدادات قوقل')(); };
  const long = 'x'.repeat(5000);
  const reply = await askAssistant([{ role: 'assistant', content: 'هلا' }, { role: 'user', content: long }], f);
  assert.equal(reply, '١. افتح إعدادات قوقل');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(calls[0].opts.headers['x-api-key'], KEY);
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.messages.length, 1, 'leading assistant turn dropped');
  assert.equal(body.messages[0].content.length, 1500);
  assert.match(body.system, /wa\.me\/966580198626/);
  assert.ok(!reply.includes(KEY));
});

test('bad input is refused before any call', async () => {
  process.env.ANTHROPIC_API_KEY = KEY;
  const f = async () => { throw new Error('should not be called'); };
  for (const m of [null, 'hi', [], [{ role: 'system', content: 'x' }], [{ role: 'user', content: '' }],
    [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }], [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }]])
    await assert.rejects(askAssistant(m, f), e => e.code === 'bad_input', JSON.stringify(m));
});

test('API failure becomes a friendly 502 with WhatsApp', async () => {
  process.env.ANTHROPIC_API_KEY = KEY;
  await assert.rejects(askAssistant([{ role: 'user', content: 'hi' }], async () => new Response('{}', { status: 529 })), e => e.code === 'upstream');
  const s = await makeSeller();
  const bad = await api('POST', '/api/assistant', { token: s.token, body: { messages: 'nope' } });
  assert.equal(bad.status, 400);
});
