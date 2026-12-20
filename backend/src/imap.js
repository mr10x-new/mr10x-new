// IMAP mailbox reader — "app password" connection method.
// Lets a seller connect a mailbox with an app-specific password instead of Google OAuth.
// imapflow is loaded lazily so a problem with the module can never stop the server from starting.
import { lookup } from 'node:dns/promises';
import { extractCode } from './extract.js';
import { encryptPassword, decryptPassword } from './crypto-utils.js';
import { storeCodeForMailbox } from './codes.js';

// Stored passwords for this method carry this marker, so rows left over from the old
// (removed) IMAP system are never picked up by the poller.
export const IMAP_MARK = 'imap2|';

const KNOWN_HOSTS = {
  'gmail.com': 'imap.gmail.com', 'googlemail.com': 'imap.gmail.com',
  'outlook.com': 'outlook.office365.com', 'hotmail.com': 'outlook.office365.com',
  'live.com': 'outlook.office365.com', 'msn.com': 'outlook.office365.com',
  'yahoo.com': 'imap.mail.yahoo.com', 'ymail.com': 'imap.mail.yahoo.com',
  'icloud.com': 'imap.mail.me.com', 'me.com': 'imap.mail.me.com',
  'zoho.com': 'imap.zoho.com', 'aol.com': 'imap.aol.com',
};

export function guessHost(email) {
  const domain = String(email || '').split('@')[1]?.toLowerCase().trim() || '';
  if (!domain) return '';
  return KNOWN_HOSTS[domain] || `imap.${domain}`;
}

// Only public mail hostnames may be dialled: no IP literals, no single-label or internal names.
// Without this a seller could point the server at services inside our own network.
export function isSafeImapHost(host) {
  const h = String(host || '').toLowerCase().trim();
  if (!h || h.length > 253) return false;
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(h)) return false; // hostname with a TLD, no IPs
  if (/(^|\.)(localhost|local|internal|lan|home|corp|intranet|test|invalid|example)$/.test(h)) return false;
  if (h.endsWith('.railway.internal') || h.endsWith('.railway.app')) return false;
  return true;
}

export function packPassword(plain) { return IMAP_MARK + encryptPassword(plain); }
export function unpackPassword(stored) {
  if (!stored || !stored.startsWith(IMAP_MARK)) return '';
  return decryptPassword(stored.slice(IMAP_MARK.length));
}

function withTimeout(promise, ms, onTimeout) {
  let t;
  const timer = new Promise((_, rej) => { t = setTimeout(() => { try { onTimeout?.(); } catch {} rej(new Error('timeout')); }, ms); });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}

// A public-looking name can still point at a private address — check what it resolves to.
export function isPrivateIp(ip) {
  const a = String(ip).toLowerCase();
  if (a.includes(':')) return a === '::1' || a === '::' || a.startsWith('fc') || a.startsWith('fd') || a.startsWith('fe80') || a.startsWith('::ffff:');
  const o = a.split('.').map(Number);
  if (o.length !== 4 || o.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return o[0] === 0 || o[0] === 10 || o[0] === 127 || (o[0] === 100 && o[1] >= 64 && o[1] <= 127) ||
         (o[0] === 169 && o[1] === 254) || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
         (o[0] === 192 && o[1] === 168) || o[0] >= 224;
}
/**
 * M-10: resolve the hostname once, reject anything private, and return the exact
 * address that passed the check. The connection is then made to that address
 * (with SNI/cert checks still against the hostname), so a second DNS lookup by
 * the IMAP library cannot be answered with an internal address (DNS rebinding).
 * `lookupFn` is injectable for tests.
 */
export async function resolvePublicHost(host, lookupFn = lookup) {
  if (!isSafeImapHost(host)) throw new Error('host not allowed');
  const addrs = await lookupFn(host, { all: true });
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new Error('host not allowed');
  return addrs[0].address;
}

/** Connection options pinned to a vetted IP; TLS still validates the real hostname. */
export function buildClientOptions(email, pass, host, ip, port) {
  return {
    host: ip, port: port || 993, secure: true,
    servername: host,
    tls: { servername: host, rejectUnauthorized: true },
    auth: { user: email, pass },
    logger: false,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 25_000,
  };
}

async function openClient(email, pass, host, port) {
  const ip = await resolvePublicHost(host);
  const { ImapFlow } = await import('imapflow');
  const client = new ImapFlow(buildClientOptions(email, pass, host, ip, port));
  client.on('error', () => {}); // errors surface through the awaited calls; never crash the process
  await client.connect();
  return client;
}

// Human-readable reason for the seller. Never includes the password.
export function friendlyImapError(err) {
  const m = String(err?.responseText || err?.message || err || '').toLowerCase();
  if (err?.authenticationFailed || /auth|credential|invalid|login|password|application-specific/.test(m))
    return 'بيانات الدخول غير صحيحة. تأكد أنك استخدمت «كلمة مرور التطبيق» وليس كلمة مرور الحساب العادية.';
  if (/timeout|etimedout/.test(m)) return 'انتهت مهلة الاتصال بخادم البريد. حاول مرة أخرى.';
  if (/enotfound|eai_again|econnrefused|ehostunreach/.test(m)) return 'تعذّر الوصول لخادم البريد. تأكد من عنوان البريد.';
  return 'تعذّر الاتصال بالبريد. حاول مرة أخرى.';
}

export async function testConnection(email, pass, host, port) {
  let client;
  const run = (async () => {
    client = await openClient(email, pass, host, port);
    const lock = await client.getMailboxLock('INBOX');
    lock.release();
    await client.logout().catch(() => {});
    return true;
  })();
  return withTimeout(run, 25_000, () => client?.close());
}

function findTextPart(node) {
  if (!node) return null;
  const flat = [];
  (function walk(n) { if (!n) return; if (n.childNodes?.length) n.childNodes.forEach(walk); else flat.push(n); })(node);
  const isAttach = n => String(n.disposition || '').toLowerCase() === 'attachment';
  const pick = t => flat.find(n => String(n.type || '').toLowerCase() === t && !isAttach(n));
  const p = pick('text/plain') || pick('text/html');
  return p ? (p.part || '1') : null;
}

async function streamToString(stream, max = 300_000) {
  const chunks = []; let size = 0;
  for await (const c of stream) { size += c.length; if (size > max) break; chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Returns messages received after sinceTs from the inbox and the junk folder:
 * [{ key, subject, from, body, internalDate }]
 */
export async function fetchMessages(email, pass, host, port, sinceTs) {
  let client;
  const run = (async () => {
    client = await openClient(email, pass, host, port);
    const out = [];
    const boxes = ['INBOX'];
    try {
      const list = await client.list();
      const junk = list.find(b => b.specialUse === '\\Junk');
      if (junk && junk.path !== 'INBOX') boxes.push(junk.path);
    } catch {}
    for (const box of boxes) {
      let lock;
      try { lock = await client.getMailboxLock(box); } catch { continue; }
      try {
        const uidValidity = String(client.mailbox?.uidValidity ?? '0');
        // IMAP SINCE works on whole days — ask for one day back, then filter precisely below.
        const found = await client.search({ since: new Date((sinceTs - 86_400) * 1000) }, { uid: true });
        const uids = (found || []).slice(-25);
        if (!uids.length) continue;
        const metas = [];
        for await (const m of client.fetch(uids, { uid: true, envelope: true, internalDate: true, bodyStructure: true }, { uid: true })) {
          metas.push(m);
        }
        for (const m of metas) {
          const ts = m.internalDate ? Math.floor(new Date(m.internalDate).getTime() / 1000) : 0;
          if (ts && ts <= sinceTs) continue;
          const part = findTextPart(m.bodyStructure);
          let body = '';
          if (part) {
            try {
              const dl = await client.download(String(m.uid), part, { uid: true, maxBytes: 300_000 });
              if (dl?.content) body = await streamToString(dl.content);
            } catch {}
          }
          const f = m.envelope?.from?.[0];
          out.push({
            key: `imap:${box}:${uidValidity}:${m.uid}`,
            subject: String(m.envelope?.subject || ''),
            from: String(f?.address || f?.name || ''),
            body, internalDate: ts,
          });
        }
      } finally { lock.release(); }
    }
    await client.logout().catch(() => {});
    return out;
  })();
  return withTimeout(run, 40_000, () => client?.close());
}

// ── Poller ───────────────────────────────────────────────────────────────────
let polling = false;

// A mailbox that keeps failing (wrong app password, revoked access) is retried less and less often:
// 3s, 6s, 12s … up to every 10 minutes, and back to normal after its first success. Without this a
// broken mailbox is hammered every few seconds, which fills the logs and can get the address locked.
const failures = new Map(); // mailbox id -> { n, nextAt }
export function imapBackoffMs(n) { return Math.min(3_000 * 2 ** Math.max(0, n - 1), 10 * 60_000); }
export function imapShouldPoll(id, nowMs = Date.now()) { const f = failures.get(id); return !f || nowMs >= f.nextAt; }
export function imapRecordFailure(id, nowMs = Date.now()) {
  const n = (failures.get(id)?.n || 0) + 1;
  failures.set(id, { n, nextAt: nowMs + imapBackoffMs(n) });
  return n;
}
export function imapRecordSuccess(id) { failures.delete(id); }

async function pollOne(db, mailbox) {
  const pass = unpackPassword(mailbox.password);
  if (!pass || !isSafeImapHost(mailbox.imap_host)) return;
  // The key changes when the password or server is changed, so a fixed mailbox is polled at once.
  const fk = mailbox.id + ':' + String(mailbox.password || '').slice(-16) + ':' + mailbox.imap_host;
  if (!imapShouldPoll(fk)) return;
  const OVERLAP = 120;
  const now = Math.floor(Date.now() / 1000);
  const lastTs = mailbox.last_sync || (now - 300);
  const sinceTs = lastTs - OVERLAP;
  try {
    const msgs = await fetchMessages(mailbox.email, pass, mailbox.imap_host, mailbox.imap_port || 993, sinceTs);
    const seenStmt = db.prepare('SELECT 1 FROM gmail_seen WHERE mailbox_id = ? AND msg_id = ?');
    const markSeen = db.prepare('INSERT OR IGNORE INTO gmail_seen (mailbox_id, msg_id, seen_at) VALUES (?, ?, ?)');
    let codesFound = 0;
    for (const msg of msgs) {
      if (seenStmt.get(mailbox.id, msg.key)) continue;
      markSeen.run(mailbox.id, msg.key, now);
      const code = extractCode(msg.subject, msg.body);
      if (!code) continue;
      codesFound += storeCodeForMailbox(db, mailbox.id, { code, from: msg.from, subject: msg.subject, receivedAt: msg.internalDate, now });
    }
    db.prepare(`UPDATE mailboxes SET last_sync = ?, status = 'active', last_error = NULL WHERE id = ?`).run(now, mailbox.id);
    imapRecordSuccess(fk);
    if (codesFound) console.log(`[IMAP] ${codesFound} new code(s) for mailbox ${mailbox.id}`);
  } catch (err) {
    const n = imapRecordFailure(fk);
    // Log the 1st, 2nd, 4th, 8th … failure only.
    if ((n & (n - 1)) === 0) console.error(`[IMAP] poll error for mailbox ${mailbox.id} (x${n}):`, String(err?.message || err).slice(0, 120));
    db.prepare(`UPDATE mailboxes SET last_error = ?, status = 'error' WHERE id = ?`).run(friendlyImapError(err).slice(0, 200), mailbox.id);
  }
}

/** Called every 30s (server.js). Reads every mailbox connected with an app password. */
export async function pollImapMailboxes(db) {
  if (polling) return; // previous round still running
  polling = true;
  try {
    const rows = db.prepare(`SELECT * FROM mailboxes WHERE password LIKE ? AND gmail_refresh_token IS NULL`).all(IMAP_MARK + '%');
    for (let i = 0; i < rows.length; i += 5) {
      await Promise.all(rows.slice(i, i + 5).map(mb => pollOne(db, mb)));
    }
    if (rows.length) db.prepare("DELETE FROM gmail_seen WHERE seen_at < ? AND msg_id LIKE 'imap:%'").run(Math.floor(Date.now() / 1000) - 3 * 86_400);
  } catch (e) {
    console.error('[IMAP] poll round failed:', String(e?.message || e).slice(0, 120));
  } finally { polling = false; }
}
