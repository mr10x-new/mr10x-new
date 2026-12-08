/**
 * crypto-utils.js — encryption at rest for mailbox passwords and OAuth refresh tokens
 * Key: IMAP_ENCRYPT_KEY env var (required, exactly 64 hex chars = 32 bytes)
 *
 * M-05: new values are written with AES-256-GCM (authenticated — tampering with the
 * ciphertext is detected). Values written by the previous AES-256-CBC scheme are
 * still readable, as is legacy plaintext, so no migration is required:
 *
 *   GCM:  "<iv 12B hex>:<tag 16B hex>:<ciphertext hex>"   (3 parts, iv = 24 hex chars)
 *   CBC:  "<iv 16B hex>:<ciphertext hex>"                 (2 parts, iv = 32 hex chars)
 *   else: returned unchanged (legacy plaintext)
 *
 * F-07: no fallback key. loadKey() is called once at boot by server.js so a missing or
 * malformed key stops the process at startup, never in the middle of a request.
 * Generate a key with:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const KEY_HEX = /^[0-9a-f]{64}$/i;
let cachedKey = null;

export function isValidKeyHex(hex) {
  return typeof hex === 'string' && KEY_HEX.test(hex);
}

/** Validate IMAP_ENCRYPT_KEY and cache it. Exits the process when invalid. */
export function loadKey() {
  const hexKey = process.env.IMAP_ENCRYPT_KEY || '';
  if (!isValidKeyHex(hexKey)) {
    console.error('[FATAL] IMAP_ENCRYPT_KEY env var is missing or invalid (must be exactly 64 hex characters = 32 bytes)');
    console.error('[FATAL] Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
    process.exit(1);
  }
  cachedKey = Buffer.from(hexKey, 'hex');
  return cachedKey;
}

function getKey() {
  return cachedKey || loadKey();
}

/** Encrypt plaintext → "iv:tag:ciphertext" (hex, AES-256-GCM) */
export function encryptPassword(plaintext) {
  const key = getKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt a stored value. Handles GCM (current), CBC (previous) and plaintext (legacy).
 * Returns '' when the value looks encrypted but cannot be decrypted/authenticated.
 */
export function decryptPassword(stored) {
  if (typeof stored !== 'string' || !stored.includes(':')) return stored; // legacy plaintext
  const parts = stored.split(':');
  try {
    if (parts.length === 3 && parts[0].length === 24 && parts[1].length === 32 && parts.every(p => /^[0-9a-f]*$/i.test(p))) {
      const decipher = createDecipheriv('aes-256-gcm', getKey(), Buffer.from(parts[0], 'hex'));
      decipher.setAuthTag(Buffer.from(parts[1], 'hex'));
      return Buffer.concat([decipher.update(Buffer.from(parts[2], 'hex')), decipher.final()]).toString('utf8');
    }
    if (parts.length === 2 && parts[0].length === 32 && parts.every(p => /^[0-9a-f]*$/i.test(p))) {
      const decipher = createDecipheriv('aes-256-cbc', getKey(), Buffer.from(parts[0], 'hex'));
      return Buffer.concat([decipher.update(Buffer.from(parts[1], 'hex')), decipher.final()]).toString('utf8');
    }
  } catch {
    return ''; // decryption/authentication failed — never expose ciphertext
  }
  return stored; // not our format — legacy plaintext that happens to contain ':'
}
