// «إيميل Mr10x»: addresses on Mr10x's own mail domain, made for a store in one click.
//
// How mail gets here: the domain's MX is Cloudflare Email Routing with a catch-all rule that
// runs a small Email Worker (docs/ownmail-worker.js). The worker POSTs the raw message to
// /api/ownmail/inbound with a shared secret and the envelope recipient. Nothing is read from
// any outside inbox, so codes arrive in seconds and there is no per-request API cost.
//
// Configuration (Railway variables, set by the owner):
//   OWN_MAIL_DOMAIN  e.g. mr10xmail.com — the feature stays hidden until it is set
//   OWN_MAIL_SECRET  ≥ 32 random characters, the same value as the worker's MR10X_SECRET
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { parseMime } from './mime.js';
import { extractCode } from './extract.js';
import { storeCodeForMailbox } from './codes.js';

const LABEL_RE = /^[a-z0-9-]{1,63}$/;
function validDomain(d) {
  if (d.length < 4 || d.length > 100) return false;
  const labels = d.split('.');
  return labels.length >= 2 && labels.every(l => LABEL_RE.test(l) && !l.startsWith('-') && !l.endsWith('-'))
    && /^[a-z]{2,24}$/.test(labels[labels.length - 1]);
}
export const KEEP_MESSAGES = 10;
export const MESSAGE_TTL_SEC = 3 * 86400;

export function ownMailDomain() {
  const d = String(process.env.OWN_MAIL_DOMAIN || '').trim().toLowerCase();
  return validDomain(d) ? d : '';
}

export function ownMailReady() {
  return !!ownMailDomain() && String(process.env.OWN_MAIL_SECRET || '').length >= 32;
}

export function isOwnMailAddress(email) {
  const d = ownMailDomain();
  return !!d && String(email || '').toLowerCase().endsWith('@' + d);
}

const ALPHA = 'abcdefghijkmnpqrstuvwxyz23456789'; // no 0/o/1/l — easy to read out
/** A random address on the domain that no mailbox uses yet. */
export function newOwnMailAddress(db) {
  const d = ownMailDomain();
  for (let tries = 0; tries < 20; tries++) {
    const bytes = randomBytes(10);
    let local = '';
    for (const b of bytes) local += ALPHA[b % ALPHA.length];
    const email = `${local}@${d}`;
    if (!db.prepare('SELECT 1 FROM mailboxes WHERE email = ?').get(email)) return email;
  }
  throw new Error('could not allocate an address');
}

/** Constant-time check of the worker's Bearer secret. */
export function inboundAuthorized(header) {
  const secret = String(process.env.OWN_MAIL_SECRET || '');
  if (secret.length < 32) return false;
  const got = String(header || '').replace(/^Bearer\s+/i, '');
  const a = createHash('sha256').update(got).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

/**
 * Deliver one raw message to the ownmail mailbox of `to`.
 * @returns {{delivered: boolean, code?: string}}
 */
export function deliverOwnMail(db, to, raw, now = Math.floor(Date.now() / 1000)) {
  const rcpt = String(to || '').trim().toLowerCase().slice(0, 254);
  if (!isOwnMailAddress(rcpt)) return { delivered: false };
  const mailbox = db.prepare("SELECT id FROM mailboxes WHERE email = ? AND provider = 'ownmail'").get(rcpt);
  if (!mailbox) return { delivered: false };
  const msg = parseMime(raw);
  db.prepare(`INSERT INTO ownmail_messages (mailbox_id, from_addr, subject, body, received_at) VALUES (?, ?, ?, ?, ?)`)
    .run(mailbox.id, msg.from, msg.subject, msg.text, now);
  // keep only the latest few per mailbox
  db.prepare(`DELETE FROM ownmail_messages WHERE mailbox_id = ? AND id NOT IN
              (SELECT id FROM ownmail_messages WHERE mailbox_id = ? ORDER BY received_at DESC, id DESC LIMIT ?)`)
    .run(mailbox.id, mailbox.id, KEEP_MESSAGES);
  const code = extractCode(msg.subject, msg.text);
  if (code) storeCodeForMailbox(db, mailbox.id, { code, from: msg.from, subject: msg.subject, receivedAt: now, now });
  db.prepare("UPDATE mailboxes SET last_sync = ?, status = 'active', last_error = NULL WHERE id = ?").run(now, mailbox.id);
  return { delivered: true, code: code || undefined };
}

export function purgeOwnMail(db, now = Math.floor(Date.now() / 1000)) {
  return db.prepare('DELETE FROM ownmail_messages WHERE received_at < ?').run(now - MESSAGE_TTL_SEC).changes;
}
