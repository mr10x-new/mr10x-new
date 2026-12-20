/**
 * gmail.js — Gmail OAuth2 + API helpers
 *
 * Flow:
 *   seller clicks "ربط Gmail" → GET /api/auth/gmail/start?mailbox_id=xxx (Bearer auth)
 *   → redirect to Google → callback GET /api/auth/gmail/callback?code=xxx&state=xxx
 *   → store tokens → redirect to dashboard
 *
 * Polling:
 *   every 60s, fetchGmailCodes(db) loops over mailboxes with refresh_token,
 *   refreshes access token if needed, queries Gmail for messages newer than last_sync,
 *   extracts OTP codes, stores in codes table.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { extractCode } from './extract.js';
import { decryptPassword } from './crypto-utils.js';
import { storeCodeForMailbox } from './codes.js';
import { imapShouldPoll as shouldPoll, imapRecordFailure as recordFailure, imapRecordSuccess as recordSuccess } from './imap.js';

// ── Env helpers ───────────────────────────────────────────────────────────────
// Trim stray whitespace/newlines from OAuth env vars. A trailing space or \n in
// GOOGLE_CLIENT_ID makes Google reject the authorize request with invalid_client
// ("OAuth client was not found"), even though the dashboard value looks correct.
const oauthEnv = (k) => (process.env[k] || '').trim();

export function gmailEnabled() {
  return !!(oauthEnv('GOOGLE_CLIENT_ID') && oauthEnv('GOOGLE_CLIENT_SECRET') && oauthEnv('GOOGLE_REDIRECT_URI'));
}

const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

// ── State signing ─────────────────────────────────────────────────────────────
// H-01: no fallback — server.js refuses to start without a strong SECRET.
const SECRET = () => {
  const s = process.env.SECRET || '';
  if (s.length < 32) throw new Error('SECRET not configured');
  return s;
};

export function makeOAuthState(mailboxId, sellerId) {
  const ts = Date.now();
  const payload = `${mailboxId}:${sellerId}:${ts}`;
  const sig = createHmac('sha256', SECRET()).update(payload).digest('hex');
  return Buffer.from(JSON.stringify({ mailboxId, sellerId, ts, sig })).toString('base64url');
}

export function parseOAuthState(state) {
  try {
    const { mailboxId, sellerId, ts, sig } = JSON.parse(
      Buffer.from(state, 'base64url').toString('utf-8')
    );
    if (!mailboxId || !sellerId || !ts || !sig) return null;
    // expire after 10 minutes
    if (Date.now() - ts > 10 * 60 * 1000) return null;
    const payload = `${mailboxId}:${sellerId}:${ts}`;
    const expected = createHmac('sha256', SECRET()).update(payload).digest('hex');
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    return { mailboxId, sellerId };
  } catch {
    return null;
  }
}

// ── Auth URL ──────────────────────────────────────────────────────────────────
export function getAuthUrl(state) {
  const params = new URLSearchParams({
    client_id:     oauthEnv('GOOGLE_CLIENT_ID'),
    redirect_uri:  oauthEnv('GOOGLE_REDIRECT_URI'),
    response_type: 'code',
    scope:         GMAIL_SCOPES,
    access_type:   'offline',
    prompt:        'consent select_account',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

// ── Token exchange ────────────────────────────────────────────────────────────
export async function exchangeCode(code) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id:     oauthEnv('GOOGLE_CLIENT_ID'),
      client_secret: oauthEnv('GOOGLE_CLIENT_SECRET'),
      redirect_uri:  oauthEnv('GOOGLE_REDIRECT_URI'),
      grant_type:    'authorization_code',
    }),
  });
  if (!r.ok) throw new Error(`exchangeCode: ${await r.text()}`);
  return r.json(); // { access_token, refresh_token, expires_in, token_type }
}

export async function refreshToken(refreshTok) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token:  refreshTok,
      client_id:      oauthEnv('GOOGLE_CLIENT_ID'),
      client_secret:  oauthEnv('GOOGLE_CLIENT_SECRET'),
      grant_type:     'refresh_token',
    }),
  });
  if (!r.ok) throw new Error(`refreshToken: ${await r.text()}`);
  return r.json(); // { access_token, expires_in }
}

// Get the connected Gmail address
export async function getGmailAddress(accessToken) {
  const r = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!r.ok) return null;
  const d = await r.json();
  return d.email || null;
}

// ── Ensure fresh access token ─────────────────────────────────────────────────
/**
 * Returns a valid access_token for the mailbox.
 * Updates DB if token was refreshed.
 * Returns null if unable to refresh.
 */
export async function ensureFreshToken(db, mailbox) {
  const now = Math.floor(Date.now() / 1000);
  // If token is still valid for at least 5 more minutes, use it
  if (mailbox.gmail_access_token && mailbox.gmail_token_expiry > now + 300) {
    return mailbox.gmail_access_token;
  }
  // Need to refresh
  if (!mailbox.gmail_refresh_token) return null;
  try {
    // H-03: stored encrypted (legacy plaintext rows pass through decryptPassword unchanged)
    const data = await refreshToken(decryptPassword(mailbox.gmail_refresh_token));
    const expiry = now + (data.expires_in || 3600);
    db.prepare(`
      UPDATE mailboxes SET gmail_access_token = ?, gmail_token_expiry = ?, last_error = NULL
      WHERE id = ?
    `).run(data.access_token, expiry, mailbox.id);
    return data.access_token;
  } catch (err) {
    console.error(`[Gmail] token refresh failed for mailbox ${mailbox.id}:`, err.message);
    db.prepare(`UPDATE mailboxes SET last_error = ?, status = 'error' WHERE id = ?`)
      .run('Gmail auth error — please reconnect', mailbox.id);
    return null;
  }
}

// ── Gmail API: get new message IDs ────────────────────────────────────────────
/**
 * Returns up to 20 message IDs newer than `sinceTs` (unix seconds).
 */
async function listNewMessages(accessToken, sinceTs) {
  // Gmail search query: messages after a certain epoch second
  // "after:" accepts unix timestamps
  const q = sinceTs ? `after:${sinceTs}` : 'newer_than:5m';
  // includeSpamTrash: verification emails are sometimes filed under Spam by Gmail; without this
  // flag they are invisible to the API and the code never reaches the customer. Trash is skipped below.
  const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}&maxResults=50&includeSpamTrash=true`;
  const r = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!r.ok) throw new Error(`listMessages: ${await r.text()}`);
  const data = await r.json();
  return data.messages || []; // [{ id, threadId }]
}

// ── Gmail API: fetch and decode a full message ────────────────────────────────
async function fetchMessage(accessToken, messageId) {
  const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=full`;
  const r = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!r.ok) throw new Error(`getMessage: ${await r.text()}`);
  return r.json();
}

function b64urlDecode(str) {
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
}

function extractBodyFromPayload(payload) {
  if (!payload) return '';
  if (payload.body?.data) return b64urlDecode(payload.body.data);
  if (payload.parts) {
    // prefer text/plain
    const plain = payload.parts.find(p => p.mimeType === 'text/plain');
    if (plain?.body?.data) return b64urlDecode(plain.body.data);
    // fall back to text/html
    const html = payload.parts.find(p => p.mimeType === 'text/html');
    if (html?.body?.data) return b64urlDecode(html.body.data);
    // recurse into nested multipart
    for (const part of payload.parts) {
      const nested = extractBodyFromPayload(part);
      if (nested) return nested;
    }
  }
  return '';
}

function parseMessage(msg) {
  const headers = msg.payload?.headers || [];
  const h = name => (headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value || '');
  return {
    subject: h('Subject'),
    from:    h('From'),
    body:    extractBodyFromPayload(msg.payload),
    internalDate: Math.floor(Number(msg.internalDate) / 1000), // ms → s
  };
}

// Human-readable reason for the seller. Never includes provider error payloads.
export function friendlyGmailError(err) {
  const m = String(err?.message || err || '').toLowerCase();
  if (/invalid_grant|unauthorized|401|403|insufficient/.test(m)) return 'انتهى ربط Gmail. أعد الربط من جديد.';
  if (/429|rate|quota/.test(m)) return 'تجاوزنا حد Gmail مؤقتاً. سنعيد المحاولة تلقائياً.';
  if (/timeout|etimedout|econnreset|enotfound|fetch failed/.test(m)) return 'تعذّر الاتصال بـ Gmail مؤقتاً.';
  return 'تعذّر قراءة البريد من Gmail مؤقتاً.';
}

// ── Main polling function ─────────────────────────────────────────────────────
/**
 * Called by setInterval every 60s.
 * Loops all mailboxes with gmail_refresh_token, fetches new emails, extracts OTPs.
 */
let gmailPolling = false;
export async function pollGmailMailboxes(db) {
  // One run at a time: a slow run must not overlap the next minute's run.
  if (gmailPolling) return;
  gmailPolling = true;
  try { await pollAllGmail(db); } finally { gmailPolling = false; }
}

async function pollAllGmail(db) {
  const mailboxes = db.prepare(`
    SELECT * FROM mailboxes WHERE gmail_refresh_token IS NOT NULL
  `).all();

  if (!mailboxes.length) return;

  for (const mailbox of mailboxes) {
    // The key changes when the mailbox is linked again, so a fresh link is polled at once.
    const fk = 'gm:' + mailbox.id + ':' + String(mailbox.gmail_refresh_token || '').slice(-16);
    if (!shouldPoll(fk)) continue;
    try {
      const accessToken = await ensureFreshToken(db, mailbox);
      if (!accessToken) continue;

      // Fetch messages newer than last sync (or last 5 min if never synced)
      // Re-scan a short overlap window on every poll. Gmail's search index can lag a few
      // seconds behind delivery; with a hard "after:<last poll>" cursor a message that
      // arrived just before a poll was skipped forever. gmail_seen prevents re-processing.
      const OVERLAP = 120;
      const lastTs  = mailbox.gmail_last_sync_ts || 0;
      const sinceTs = lastTs ? lastTs - OVERLAP : 0;
      const msgIds = await listNewMessages(accessToken, sinceTs);

      if (!msgIds.length) {
        // Even if no new messages, update last_sync to now
        const now = Math.floor(Date.now() / 1000);
        db.prepare(`UPDATE mailboxes SET gmail_last_sync_ts = ?, status = 'active' WHERE id = ?`)
          .run(now, mailbox.id);
        continue;
      }

      let codesFound = 0;
      const now = Math.floor(Date.now() / 1000);

      const seenStmt = db.prepare('SELECT 1 FROM gmail_seen WHERE mailbox_id = ? AND msg_id = ?');
      const markSeen = db.prepare('INSERT OR IGNORE INTO gmail_seen (mailbox_id, msg_id, seen_at) VALUES (?, ?, ?)');
      for (const { id: msgId } of msgIds) {
        try {
          if (seenStmt.get(mailbox.id, msgId)) continue;   // already handled in an earlier poll
          markSeen.run(mailbox.id, msgId, now);
          const msg = await fetchMessage(accessToken, msgId);
          if ((msg.labelIds || []).includes('TRASH')) continue; // deleted by the owner — ignore
          const { subject, from, body, internalDate } = parseMessage(msg);

          // Skip messages older than last sync (shouldn't happen but safety check)
          if (sinceTs && internalDate && internalDate <= sinceTs) continue;

          const code = extractCode(subject, body);
          if (!code) continue;

          // the email's own time is kept as received_at so the newest email wins
          codesFound += storeCodeForMailbox(db, mailbox.id, { code, from, subject, receivedAt: internalDate, now });
        } catch (msgErr) {
          console.error(`[Gmail] error fetching message ${msgId}:`, msgErr.message);
        }
      }

      db.prepare('DELETE FROM gmail_seen WHERE seen_at < ?').run(now - 86400);

      db.prepare(`
        UPDATE mailboxes
        SET gmail_last_sync_ts = ?, last_sync = ?, status = 'active', last_error = NULL
        WHERE id = ?
      `).run(now, now, mailbox.id);

      if (codesFound) console.log(`[Gmail] ${codesFound} new code(s) for mailbox ${mailbox.id}`);
      recordSuccess(fk);

    } catch (err) {
      const n = recordFailure(fk);
      if ((n & (n - 1)) === 0) console.error(`[Gmail] poll error for mailbox ${mailbox.id} (x${n}):`, String(err?.message || err).slice(0, 160));
      // L-08: the seller sees a friendly reason, never Google's raw error JSON
      db.prepare(`UPDATE mailboxes SET last_error = ?, status = 'error' WHERE id = ?`)
        .run(friendlyGmailError(err), mailbox.id);
    }
  }
}
