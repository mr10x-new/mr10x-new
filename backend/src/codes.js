// Shared OTP persistence for every ingestion path (webhook, IMAP, Gmail, Outlook).
//
// M-04: a slot's two-view budget is reset ONLY when a genuinely new code arrives —
// a repeat of the latest code (replay, marketing mail with the same digits, the
// same message seen via two mailboxes) leaves `code_attempts` untouched.
// L-09: one deduplication window (60 s) for all providers.
import { randomUUID } from 'node:crypto';

export const DEDUPE_WINDOW_SEC = 60;
export const CODE_TTL_SEC = 10 * 60;

/**
 * Store `code` for every slot attached to `mailboxId`.
 * @returns {number} how many slot rows received a new code
 */
export function storeCodeForMailbox(db, mailboxId, { code, from = '', subject = '', receivedAt, now, ttlSec = CODE_TTL_SEC, resetAttempts = true }) {
  now = now ?? Math.floor(Date.now() / 1000);
  receivedAt = Math.min(now, receivedAt || now);
  const slots = db.prepare('SELECT id FROM slots WHERE mailbox_id = ?').all(mailboxId);
  const dup = db.prepare('SELECT id FROM codes WHERE slot_id = ? AND code = ? AND received_at > ?');
  const latest = db.prepare('SELECT code FROM codes WHERE slot_id = ? ORDER BY received_at DESC, rowid DESC LIMIT 1');
  const insert = db.prepare(`INSERT INTO codes (id, slot_id, code, email_from, email_subj, received_at, expires_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const reset = db.prepare('UPDATE slots SET code_attempts = 0 WHERE id = ?');
  let stored = 0;
  for (const slot of slots) {
    if (dup.get(slot.id, code, now - DEDUPE_WINDOW_SEC)) continue;
    const prev = latest.get(slot.id);
    insert.run(randomUUID(), slot.id, code, String(from).toLowerCase().slice(0, 200), String(subject).slice(0, 200), receivedAt, now + ttlSec);
    if (resetAttempts && (!prev || prev.code !== code)) reset.run(slot.id);
    stored++;
  }
  return stored;
}

/** L-07: delete codes that expired more than `graceSec` ago. Returns rows removed. */
export function purgeExpiredCodes(db, graceSec = 7 * 86400) {
  const cutoff = Math.floor(Date.now() / 1000) - graceSec;
  return db.prepare('DELETE FROM codes WHERE expires_at < ?').run(cutoff).changes;
}
