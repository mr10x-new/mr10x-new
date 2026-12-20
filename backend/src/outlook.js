/**
 * outlook.js — "ربط حسابك في Outlook" (Microsoft OAuth2 + Microsoft Graph, read-only mail)
 *
 * Microsoft turned off password / app-password IMAP for Outlook.com in Sept 2024,
 * so Outlook / Hotmail / Live mailboxes connect with OAuth instead.
 * Disabled until MS_CLIENT_ID / MS_CLIENT_SECRET / MS_REDIRECT_URI are set.
 */
import { extractCode } from './extract.js';
import { storeCodeForMailbox } from './codes.js';
import { encryptPassword, decryptPassword } from './crypto-utils.js';
import { imapShouldPoll as shouldPoll, imapRecordFailure as recordFailure, imapRecordSuccess as recordSuccess } from './imap.js';

const env = (k) => (process.env[k] || '').trim();
export function outlookEnabled() {
  return !!(env('MS_CLIENT_ID') && env('MS_CLIENT_SECRET') && env('MS_REDIRECT_URI'));
}

const AUTH = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const SCOPES = 'offline_access Mail.Read User.Read';
const MS_DOMAINS = /@(outlook|hotmail|live|msn)\.[a-z.]+$/i;
export const isMicrosoftEmail = (email) => MS_DOMAINS.test(String(email || ''));

export function getOutlookAuthUrl(state, loginHint) {
  const p = new URLSearchParams({
    client_id: env('MS_CLIENT_ID'), response_type: 'code', redirect_uri: env('MS_REDIRECT_URI'),
    response_mode: 'query', scope: SCOPES, state, prompt: 'select_account',
  });
  if (loginHint) p.set('login_hint', loginHint);
  return `${AUTH}/authorize?${p}`;
}

async function tokenRequest(params) {
  const r = await fetch(`${AUTH}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env('MS_CLIENT_ID'), client_secret: env('MS_CLIENT_SECRET'), scope: SCOPES, ...params }),
    signal: AbortSignal.timeout(15_000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    const e = new Error(j.error_description || j.error || `token request failed (${r.status})`);
    e.code = j.error; throw e;
  }
  return j;
}
export const exchangeOutlookCode = (code) =>
  tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: env('MS_REDIRECT_URI') });
const refreshToken = (rt) => tokenRequest({ grant_type: 'refresh_token', refresh_token: rt });

async function graph(accessToken, path) {
  const r = await fetch('https://graph.microsoft.com/v1.0' + path, {
    headers: { Authorization: 'Bearer ' + accessToken, Prefer: 'outlook.body-content-type="text"' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`graph ${r.status}`);
  return r.json();
}
export async function getOutlookAddress(accessToken) {
  const me = await graph(accessToken, '/me?$select=mail,userPrincipalName');
  return String(me.mail || me.userPrincipalName || '').toLowerCase();
}

/** Save tokens on the mailbox row (refresh token encrypted at rest). */
export function storeOutlookTokens(db, mailboxId, tokens, email) {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`UPDATE mailboxes SET ms_refresh_token = ?, ms_access_token = ?, ms_token_expiry = ?,
              ms_email = COALESCE(?, ms_email), ms_last_sync_ts = COALESCE(ms_last_sync_ts, ?),
              status = 'active', last_error = NULL WHERE id = ?`)
    .run(encryptPassword(tokens.refresh_token), tokens.access_token, now + (tokens.expires_in || 3600) - 60, email || null, now, mailboxId);
}

async function accessTokenFor(db, mb) {
  const now = Math.floor(Date.now() / 1000);
  if (mb.ms_access_token && mb.ms_token_expiry && mb.ms_token_expiry > now + 30) return mb.ms_access_token;
  const t = await refreshToken(decryptPassword(mb.ms_refresh_token));
  // Microsoft rotates refresh tokens — always keep the newest one
  db.prepare('UPDATE mailboxes SET ms_refresh_token = ?, ms_access_token = ?, ms_token_expiry = ? WHERE id = ?')
    .run(encryptPassword(t.refresh_token || decryptPassword(mb.ms_refresh_token)), t.access_token, now + (t.expires_in || 3600) - 60, mb.id);
  return t.access_token;
}

async function pollOne(db, mb) {
  // A broken or revoked link waits longer after each failure (up to 10 min) instead of every 10 s.
  // The key changes when the mailbox is linked again, so a fresh link is polled at once.
  const fk = 'ms:' + mb.id + ':' + String(mb.ms_refresh_token || '').slice(-16);
  if (!shouldPoll(fk)) return;
  const now = Math.floor(Date.now() / 1000);
  const OVERLAP = 120;
  const sinceTs = (mb.ms_last_sync_ts || now - 300) - OVERLAP;
  try {
    const token = await accessTokenFor(db, mb);
    const since = new Date(sinceTs * 1000).toISOString();
    const data = await graph(token, `/me/messages?$filter=receivedDateTime ge ${since}&$orderby=receivedDateTime desc&$top=25&$select=id,subject,from,body,receivedDateTime,isDraft`);
    const seen = db.prepare('SELECT 1 FROM gmail_seen WHERE mailbox_id = ? AND msg_id = ?');
    const mark = db.prepare('INSERT OR IGNORE INTO gmail_seen (mailbox_id, msg_id, seen_at) VALUES (?, ?, ?)');
    let found = 0;
    for (const m of (data.value || [])) {
      if (m.isDraft) continue;
      const key = 'ms:' + m.id;
      if (seen.get(mb.id, key)) continue;
      mark.run(mb.id, key, now);
      const subject = String(m.subject || '');
      const code = extractCode(subject, String(m.body?.content || ''));
      if (!code) continue;
      const msgTs = Math.floor(new Date(m.receivedDateTime).getTime() / 1000) || now;
      const from = String(m.from?.emailAddress?.address || '').toLowerCase();
      found += storeCodeForMailbox(db, mb.id, { code, from, subject, receivedAt: msgTs, now });
    }
    db.prepare(`UPDATE mailboxes SET ms_last_sync_ts = ?, last_sync = ?, status = 'active', last_error = NULL WHERE id = ?`).run(now, now, mb.id);
    if (found) console.log(`[Outlook] ${found} new code(s) for mailbox ${mb.id}`);
    recordSuccess(fk);
  } catch (err) {
    const revoked = err.code === 'invalid_grant';
    const n = recordFailure(fk);
    if ((n & (n - 1)) === 0) console.error(`[Outlook] poll error for mailbox ${mb.id} (x${n}):`, String(err.message || err).slice(0, 120));
    db.prepare(`UPDATE mailboxes SET last_error = ?, status = 'error' WHERE id = ?`)
      .run(revoked ? 'انتهى ربط Outlook. أعد الربط من جديد.' : 'تعذّر الاتصال بـ Outlook مؤقتاً.', mb.id);
  }
}

let polling = false;
export async function pollOutlookMailboxes(db) {
  if (polling || !outlookEnabled()) return;
  polling = true;
  try {
    const rows = db.prepare('SELECT * FROM mailboxes WHERE ms_refresh_token IS NOT NULL').all();
    for (const mb of rows) await pollOne(db, mb);
    if (rows.length) db.prepare("DELETE FROM gmail_seen WHERE seen_at < ? AND msg_id LIKE 'ms:%'").run(Math.floor(Date.now() / 1000) - 86400);
  } finally { polling = false; }
}
