// H-07: vulnerable / unused dependencies are gone and the mail fallback still builds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import nodemailer from 'nodemailer';

const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('uuid and html-to-text are no longer dependencies (unused in src/)', () => {
  assert.ok(!('uuid' in pkg.dependencies));
  assert.ok(!('html-to-text' in pkg.dependencies));
});

test('nodemailer is on the 10.x line', () => {
  const v = require('nodemailer/package.json').version;
  assert.ok(Number(v.split('.')[0]) >= 10, `installed ${v}`);
  assert.match(pkg.dependencies.nodemailer, /\^10\./);
});

test('nodemailer API used by the SMTP fallback still exists', () => {
  const t = nodemailer.createTransport({ host: 'localhost', port: 2525, secure: false, auth: { user: 'u', pass: 'p' } });
  assert.equal(typeof t.sendMail, 'function');
  t.close?.();
});

test('a lockfile exists so CI can run npm ci', () => {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(lock.name, pkg.name);
  assert.ok(lock.packages['node_modules/nodemailer']);
});
