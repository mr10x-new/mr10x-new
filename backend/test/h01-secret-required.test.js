// H-01: the server must refuse to boot without a strong SECRET (and without
// ADMIN_PASS / IMAP_ENCRYPT_KEY) instead of silently using a default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const baseEnv = {
  PATH: process.env.PATH, HOME: process.env.HOME,
  MR10X_NO_LISTEN: '1', NODE_ENV: 'test',
  RAILWAY_VOLUME_MOUNT_PATH: mkdtempSync(join(tmpdir(), 'mr10x-h01-')),
  ADMIN_PASS: 'test-admin-pass-not-real-0000',
  SECRET: 's'.repeat(48),
  IMAP_ENCRYPT_KEY: 'cd'.repeat(32),
};

function boot(envOverride) {
  const env = { ...baseEnv, ...envOverride };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return spawnSync(process.execPath, ['src/server.js'], { cwd: join(here, '..'), env, encoding: 'utf8', timeout: 20_000 });
}

test('boots with a full configuration', () => {
  const r = boot({});
  assert.equal(r.status, 0, r.stderr);
});

test('exits 1 when SECRET is missing', () => {
  const r = boot({ SECRET: undefined });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SECRET/);
});

test('exits 1 when SECRET is too short', () => {
  const r = boot({ SECRET: 'mr10x' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SECRET/);
});

test('exits 1 when ADMIN_PASS is missing', () => {
  const r = boot({ ADMIN_PASS: undefined });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ADMIN_PASS/);
});
