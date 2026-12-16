// Authenticator-app mailboxes (Google Authenticator, Microsoft Authenticator, Authy…).
// These apps all use the same standard (TOTP, RFC 6238): a shared secret plus the clock give a
// 6-digit code that changes every 30 s. The seller saves the account's setup key (or the
// otpauth:// link inside its QR code) once; Mr10x then computes the current code itself when a
// customer asks for it on the public code page — no e-mail, no outside service.
//
// The secret can produce every future code of the account, so it is stored encrypted
// (encryptPassword) and is never returned by any endpoint: the customer only ever sees a code.
import { createHmac } from 'node:crypto';
import { encryptPassword, decryptPassword } from './crypto-utils.js';
import { storeCodeForMailbox } from './codes.js';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ALGOS = { SHA1: 'sha1', SHA256: 'sha256', SHA512: 'sha512' };

function base32Decode(s) {
  let bits = 0, value = 0;
  const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) return null;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

/**
 * Parse what the seller pasted: a bare setup key ("JBSW Y3DP EHPK 3PXP") or an otpauth:// link.
 * @returns {{secret: string, digits: number, period: number, algo: string} | null}
 */
export function parseTotpInput(input) {
  const raw = String(input || '').trim();
  if (!raw || raw.length > 512) return null;
  let secret = raw, digits = 6, period = 30, algo = 'SHA1';
  if (/^otpauth:\/\//i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch { return null; }
    if (u.hostname.toLowerCase() !== 'totp') return null; // HOTP (counter-based) is not supported
    secret = u.searchParams.get('secret') || '';
    if (u.searchParams.has('digits')) digits = Number(u.searchParams.get('digits'));
    if (u.searchParams.has('period')) period = Number(u.searchParams.get('period'));
    if (u.searchParams.has('algorithm')) algo = String(u.searchParams.get('algorithm')).toUpperCase();
  }
  secret = secret.replace(/[\s-]+/g, '').replace(/=+$/, '').toUpperCase();
  if (secret.length < 16 || secret.length > 128 || !/^[A-Z2-7]+$/.test(secret)) return null;
  if (![6, 8].includes(digits) || ![30, 60].includes(period) || !ALGOS[algo]) return null;
  const key = base32Decode(secret);
  if (!key || key.length < 10) return null;
  return { secret, digits, period, algo };
}

/** RFC 6238 code for `cfg` at unix time `t` (seconds). */
export function totpAt(cfg, t) {
  const key = base32Decode(cfg.secret);
  const counter = Math.floor(t / cfg.period);
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const h = createHmac(ALGOS[cfg.algo], key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** cfg.digits).padStart(cfg.digits, '0');
}

export const packTotp = cfg => encryptPassword(JSON.stringify(cfg));

export function unpackTotp(stored) {
  try {
    const cfg = JSON.parse(decryptPassword(stored));
    return parseTotpInput(`otpauth://totp/x?secret=${cfg.secret}&digits=${cfg.digits}&period=${cfg.period}&algorithm=${cfg.algo}`);
  } catch { return null; }
}

// A code shown with only a few seconds left would expire while the customer types it,
// so near the end of a window we wait for the next one.
const MIN_LEFT_SEC = 8;
const sleep = ms => new Promise(r => setTimeout(r, ms).unref());

/**
 * Put the current authenticator code on every link of `mailbox` (a row with totp_secret).
 * Unlike an e-mail code this does NOT reset the links' two-view budget: a new code appears
 * every 30 s, so resetting would make the budget unlimited. The seller resets a link by hand.
 * @returns {Promise<boolean>} true when a code is now available
 */
export async function storeCurrentTotp(db, mailbox, { now = () => Date.now() / 1000, wait = sleep } = {}) {
  const cfg = mailbox?.totp_secret ? unpackTotp(mailbox.totp_secret) : null;
  if (!cfg) return false;
  let t = Math.floor(now());
  let left = cfg.period - (t % cfg.period);
  if (left < MIN_LEFT_SEC) {
    await wait(left * 1000 + 200);
    t = Math.floor(now());
    left = cfg.period - (t % cfg.period);
  }
  storeCodeForMailbox(db, mailbox.id, {
    code: totpAt(cfg, t), from: 'authenticator', subject: 'تطبيق المصادقة',
    now: t, receivedAt: t, ttlSec: left, resetAttempts: false,
  });
  return true;
}
