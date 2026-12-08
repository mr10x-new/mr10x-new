// M-09: only /.well-known is served from dotfiles; any other dotfile under frontend/ is 404.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { start, stop, api } from './helpers.js';

const frontend = join(dirname(fileURLToPath(import.meta.url)), '../../frontend');
const hidden = join(frontend, '.hidden-test-file');
const wk = join(frontend, '.well-known');
const wkFile = join(wk, 'test-verification.txt');

before(async () => {
  writeFileSync(hidden, 'secret');
  if (!existsSync(wk)) mkdirSync(wk);
  writeFileSync(wkFile, 'ok-verification');
  await start();
});
after(async () => { await stop(); unlinkSync(hidden); unlinkSync(wkFile); });

test('dotfile outside .well-known → 404', async () => {
  const r = await api('GET', '/.hidden-test-file');
  assert.equal(r.status, 404);
  assert.ok(!r.text.includes('secret'));
});

test('.well-known files are served', async () => {
  const r = await api('GET', '/.well-known/test-verification.txt');
  assert.equal(r.status, 200);
  assert.equal(r.text, 'ok-verification');
});

test('normal static pages still work', async () => {
  assert.equal((await api('GET', '/code.html')).status, 200);
  assert.equal((await api('GET', '/')).status, 200);
});
