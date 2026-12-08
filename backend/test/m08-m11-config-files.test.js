// M-08 (Dockerfile) and M-11 (QA runner config) — static checks on repo files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');

test('Dockerfile: multi-stage, lockfile install, non-root, production', () => {
  const d = read('../Dockerfile');
  assert.match(d, /FROM node:20-alpine AS deps/);
  assert.match(d, /COPY backend\/package\.json backend\/package-lock\.json/);
  assert.match(d, /npm ci --omit=dev/);
  assert.ok(!/npm install/.test(d), 'no unpinned npm install');
  assert.match(d, /ENV NODE_ENV=production/);
  // Non-root runtime is enforced by docker/entrypoint.sh (chown volume, then
  // su-exec node) instead of USER node, so a root-owned Railway volume works.
  assert.match(d, /^ENTRYPOINT \["\/usr\/local\/bin\/entrypoint\.sh"\]/m);
  assert.doesNotMatch(d, /^USER\s+node/m);
  // build toolchain must only appear in the builder stage
  const runtime = d.split(/^FROM node:20-alpine$/m)[1];
  assert.ok(runtime && !/apk add[^\n]*\b(python3|make|g\+\+)\b/.test(runtime), 'no toolchain in runtime image');
});

test('QA runner declares nodemailer and has no hard-coded recipient address', () => {
  const pkg = JSON.parse(read('../../qa/package.json'));
  assert.match(pkg.dependencies.nodemailer, /\^10\./);
  const lock = JSON.parse(read('../../qa/package-lock.json'));
  assert.ok(lock.packages['node_modules/nodemailer']);
  const src = read('../../qa/qa-audit.js');
  assert.ok(!/[A-Za-z0-9._%+-]+@(gmail|hotmail|outlook|yahoo|icloud)\.com/.test(src), 'no personal mailbox in source');
  assert.match(src, /REPORT_TO is not set/);
});
