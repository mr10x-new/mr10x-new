// M-05: AES-256-GCM for new values, CBC + plaintext still readable, tampering detected,
// key validated at boot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.IMAP_ENCRYPT_KEY = 'ab'.repeat(32);
const { encryptPassword, decryptPassword, isValidKeyHex } = await import('../src/crypto-utils.js');

test('GCM round trip, random IV, 3-part format', () => {
  const a = encryptPassword('s3cret pass');
  const b = encryptPassword('s3cret pass');
  assert.notEqual(a, b);
  assert.equal(a.split(':').length, 3);
  assert.equal(decryptPassword(a), 's3cret pass');
  assert.equal(decryptPassword(encryptPassword('')), '');
});

test('tampered ciphertext or tag → empty string, never garbage', () => {
  const enc = encryptPassword('hello world');
  const [iv, tag, ct] = enc.split(':');
  const flip = h => (h[0] === '0' ? '1' : '0') + h.slice(1);
  assert.equal(decryptPassword(`${iv}:${tag}:${flip(ct)}`), '');
  assert.equal(decryptPassword(`${iv}:${flip(tag)}:${ct}`), '');
});

test('legacy AES-256-CBC values still decrypt', () => {
  const key = Buffer.from(process.env.IMAP_ENCRYPT_KEY, 'hex');
  const iv = randomBytes(16);
  const c = createCipheriv('aes-256-cbc', key, iv);
  const ct = Buffer.concat([c.update('old-app-password', 'utf8'), c.final()]);
  assert.equal(decryptPassword(`${iv.toString('hex')}:${ct.toString('hex')}`), 'old-app-password');
});

test('legacy plaintext passes through unchanged', () => {
  assert.equal(decryptPassword('plain-password'), 'plain-password');
  assert.equal(decryptPassword('1//0gGoogleRefreshToken'), '1//0gGoogleRefreshToken');
  assert.equal(decryptPassword('weird:but:plain'), 'weird:but:plain');
  assert.equal(decryptPassword(null), null);
});

test('key validation requires exactly 64 hex chars', () => {
  assert.ok(isValidKeyHex('ab'.repeat(32)));
  assert.ok(isValidKeyHex('AB'.repeat(32)));
  assert.ok(!isValidKeyHex('z'.repeat(64)));
  assert.ok(!isValidKeyHex('ab'.repeat(31)));
  assert.ok(!isValidKeyHex(undefined));
});

test('server refuses to boot with a 64-char non-hex key (checked at startup, not per request)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const r = spawnSync(process.execPath, ['src/server.js'], {
    cwd: join(here, '..'), encoding: 'utf8', timeout: 20_000,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, MR10X_NO_LISTEN: '1', NODE_ENV: 'test',
      RAILWAY_VOLUME_MOUNT_PATH: mkdtempSync(join(tmpdir(), 'mr10x-m05-')),
      ADMIN_PASS: 'test-admin-pass-not-real-0000', SECRET: 's'.repeat(48),
      IMAP_ENCRYPT_KEY: 'z'.repeat(64),
    },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /IMAP_ENCRYPT_KEY/);
});
