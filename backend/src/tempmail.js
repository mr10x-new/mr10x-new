// Temp-mail mailboxes — reads a seller's disposable inbox from the temp-mail site that issued it.
// Four sites are supported: temp-mail.org (paid RapidAPI key), temp-mail.io, mail.tm (needs the
// inbox password) and tempmail.plus (optional PIN). mohmal.com is not: an address there belongs to
// the browser session that created it, so no other client can open it ("The email is already exist").
//
// Every host below is fixed: the seller only supplies an address (validated and URL-encoded) and,
// for some sites, a secret — never a URL or hostname.
//
// Reading is on demand: a mailbox is polled only while a customer has its link open (markTempHot),
// so paid API calls stay low and the free sites are not hammered.
import { createHash } from 'node:crypto';
import { extractCode } from './extract.js';
import { encryptPassword, decryptPassword } from './crypto-utils.js';
import { storeCodeForMailbox } from './codes.js';

export const TEMP_SERVICES = {
  tmorg:  { label: 'temp-mail.org', secret: 'none' },
  tmio:   { label: 'temp-mail.io',  secret: 'none' },
  mailtm: { label: 'mail.tm',       secret: 'required' },
  tmplus: { label: 'tempmail.plus', secret: 'optional' },
};

const LOCAL_RE = /^[a-z0-9][a-z0-9._+-]{0,63}$/i;
const LABEL_RE = /^[a-z0-9-]{1,63}$/i;
export function isValidTempEmail(e) {
  const v = String(e || '');
  if (v.length > 190) return false;
  const parts = v.split('@');
  if (parts.length !== 2 || !LOCAL_RE.test(parts[0])) return false;
  const labels = parts[1].split('.');
  return labels.length >= 2 && labels.length <= 8 && labels.every(l => LABEL_RE.test(l));
}

export function tempServiceAvailable(service) {
  if (!TEMP_SERVICES[service]) return false;
  if (service === 'tmorg') return !!process.env.TEMPMAIL_ORG_API_KEY;
  return true;
}

const TIMEOUT_MS = 8_000;
const MAX_LIST = 10;
const UA = 'Mozilla/5.0 (compatible; Mr10x-OTP/1.0)';

async function getText(fetchImpl, url, opts = {}) {
  const r = await fetchImpl(url, { ...opts, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'User-Agent': UA, ...(opts.headers || {}) } });
  const text = (await r.text()).slice(0, 400_000);
  return { status: r.status, text, headers: r.headers };
}
async function getJson(fetchImpl, url, opts) {
  const { status, text } = await getText(fetchImpl, url, opts);
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status, json };
}
const stripHtml = h => String(h || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const toTs = v => { const t = Date.parse(v); return Number.isFinite(t) ? Math.floor(t / 1000) : 0; };

class TempMailError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Each reader returns up to MAX_LIST messages, newest first: { id, subject, from, ts, body?, load? }
const READERS = {
  async tmorg(email, _secret, f) {
    const key = process.env.TEMPMAIL_ORG_API_KEY;
    if (!key) throw new TempMailError('unavailable', 'temp-mail.org غير متاح حالياً.');
    const host = process.env.TEMPMAIL_ORG_API_HOST || 'privatix-temp-mail-v1.p.rapidapi.com';
    const md5 = createHash('md5').update(email).digest('hex');
    const { status, json } = await getJson(f, `https://${host}/request/mail/id/${md5}/`, { headers: { 'x-rapidapi-key': key, 'x-rapidapi-host': host } });
    if (status === 401 || status === 403) throw new TempMailError('api_key', 'مفتاح temp-mail.org غير صالح.');
    if (status === 404 || (json && !Array.isArray(json))) return []; // {"error":"There are no emails yet"}
    if (status !== 200 || !Array.isArray(json)) throw new TempMailError('upstream', 'temp-mail.org ما رد.');
    return json.slice(-MAX_LIST).reverse().map(m => ({
      id: String(m.mail_id || m._id?.$oid || ''), subject: String(m.mail_subject || ''), from: String(m.mail_from || ''),
      ts: Math.floor(Number(m.mail_timestamp) || 0), body: String(m.mail_text || '') || stripHtml(m.mail_html),
    }));
  },

  async tmio(email, _secret, f) {
    const key = process.env.TEMPMAIL_IO_API_KEY;
    const addr = email.replace(/\+/g, '%2B'); // validated: only [a-z0-9._+-]@[a-z0-9.-]; their API rejects an encoded '@'
    const url = key
      ? `https://api.temp-mail.io/v1/emails/${addr}/messages`
      : `https://api.internal.temp-mail.io/api/v3/email/${addr}/messages`;
    const { status, json } = await getJson(f, url, key ? { headers: { 'X-API-Key': key } } : {});
    const list = Array.isArray(json) ? json : Array.isArray(json?.messages) ? json.messages : null;
    if (status === 404 || json?.code === 101) throw new TempMailError('not_found', 'الإيميل غير موجود في temp-mail.io أو انتهت صلاحيته.');
    if (status !== 200 || !list) throw new TempMailError('upstream', 'temp-mail.io ما رد.');
    return list.slice(-MAX_LIST).reverse().map(m => ({
      id: String(m.id || ''), subject: String(m.subject || ''), from: String(m.from || ''),
      ts: toTs(m.created_at), body: String(m.body_text || '') || stripHtml(m.body_html),
    }));
  },

  async mailtm(email, secret, f) {
    if (!secret) throw new TempMailError('secret_required', 'اكتب كلمة مرور حساب mail.tm.');
    const base = 'https://api.mail.tm';
    const tok = await getJson(f, `${base}/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: email, password: secret }) });
    if (tok.status === 401) throw new TempMailError('auth', 'الإيميل أو كلمة مرور mail.tm غير صحيحة.');
    if (tok.status !== 200 || !tok.json?.token) throw new TempMailError('upstream', 'mail.tm ما رد.');
    const auth = { headers: { Authorization: `Bearer ${tok.json.token}` } };
    const { status, json } = await getJson(f, `${base}/messages?page=1`, auth);
    if (status !== 200 || !Array.isArray(json?.['hydra:member'])) throw new TempMailError('upstream', 'mail.tm ما رد.');
    return json['hydra:member'].slice(0, MAX_LIST).map(m => {
      const id = String(m.id || '');
      return {
        id, subject: String(m.subject || ''), from: String(m.from?.address || ''), ts: toTs(m.createdAt),
        load: async () => {
          if (!/^[a-z0-9]{1,64}$/i.test(id)) return '';
          const d = await getJson(f, `${base}/messages/${id}`, auth);
          return String(d.json?.text || '') || stripHtml(Array.isArray(d.json?.html) ? d.json.html.join(' ') : d.json?.html);
        },
      };
    });
  },

  async tmplus(email, secret, f) {
    const q = `email=${encodeURIComponent(email)}&epin=${encodeURIComponent(secret || '')}`;
    const { status, json } = await getJson(f, `https://tempmail.plus/api/mails?${q}&limit=${MAX_LIST}`);
    if (status !== 200 || !json) throw new TempMailError('upstream', 'tempmail.plus ما رد.');
    if (json.result === false) throw new TempMailError('auth', 'الصندوق محمي برمز PIN. اكتب الرمز الصحيح.');
    const list = Array.isArray(json.mail_list) ? json.mail_list : [];
    return list.slice(0, MAX_LIST).map(m => {
      const id = String(m.mail_id || '');
      return {
        id, subject: String(m.subject || ''), from: String(m.from_mail || ''), ts: 0,
        load: async () => {
          if (!/^\d{1,20}$/.test(id)) return '';
          const d = await getJson(f, `https://tempmail.plus/api/mails/${id}?${q}`);
          return String(d.json?.text || '') || stripHtml(d.json?.html);
        },
      };
    });
  },
};

/** Read the inbox; returns messages newest first, each with its body loaded. */
export async function readTempInbox(service, email, secret, fetchImpl = fetch) {
  const reader = READERS[service];
  if (!reader) throw new TempMailError('bad_service', 'الخدمة غير مدعومة.');
  if (!isValidTempEmail(email)) throw new TempMailError('bad_email', 'الإيميل غير صحيح.');
  const msgs = await reader(String(email).toLowerCase(), secret || '', fetchImpl);
  return msgs.filter(m => m.id);
}

export function friendlyTempError(err) {
  if (err instanceof TempMailError) return err.message;
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'موقع التيمب ميل تأخر في الرد. حاول مرة ثانية.';
  return 'تعذّر قراءة التيمب ميل. حاول مرة ثانية.';
}

export const packTempSecret = s => (s ? encryptPassword(s) : null);
const unpackTempSecret = s => { if (!s) return ''; try { return decryptPassword(s) || ''; } catch { return ''; } };

/** On connect: mark everything already in the inbox as seen, so old codes are never delivered. */
export async function baselineTempInbox(db, mailboxId, service, email, secret, fetchImpl = fetch) {
  const msgs = await readTempInbox(service, email, secret, fetchImpl);
  const now = Math.floor(Date.now() / 1000);
  const mark = db.prepare('INSERT OR IGNORE INTO gmail_seen (mailbox_id, msg_id, seen_at) VALUES (?, ?, ?)');
  for (const m of msgs) mark.run(mailboxId, `temp:${service}:${m.id}`, now);
  return msgs.length;
}

// ── On-demand polling ─────────────────────────────────────────────────────────
const HOT_WINDOW_SEC = 10 * 60;
const MIN_GAP_MS = 2_500;
// temp-mail.org is billed per request (free plan: 100/day), so it is read far less often.
const PAID_GAP_MS = 15_000;
const gapFor = svc => (svc === 'tmorg' ? PAID_GAP_MS : MIN_GAP_MS);
const hot = new Map();      // mailboxId -> unix seconds until which it is polled
const lastPoll = new Map(); // mailboxId -> ms of the last read
const inflight = new Map(); // mailboxId -> running promise

export function markTempHot(mailboxId) {
  if (mailboxId) hot.set(mailboxId, Math.floor(Date.now() / 1000) + HOT_WINDOW_SEC);
}

/** Read one temp-mail mailbox now (deduplicated: concurrent callers share one read). */
export function pollTempMailbox(db, mailbox, fetchImpl = fetch) {
  if (!mailbox?.temp_service || !TEMP_SERVICES[mailbox.temp_service]) return Promise.resolve(0);
  if (inflight.has(mailbox.id)) return inflight.get(mailbox.id);
  if (Date.now() - (lastPoll.get(mailbox.id) || 0) < gapFor(mailbox.temp_service)) return Promise.resolve(0);
  lastPoll.set(mailbox.id, Date.now());
  const run = (async () => {
    const now = Math.floor(Date.now() / 1000);
    try {
      const svc = mailbox.temp_service;
      const msgs = await readTempInbox(svc, mailbox.email, unpackTempSecret(mailbox.temp_secret), fetchImpl);
      const seen = db.prepare('SELECT 1 FROM gmail_seen WHERE mailbox_id = ? AND msg_id = ?');
      const mark = db.prepare('INSERT OR IGNORE INTO gmail_seen (mailbox_id, msg_id, seen_at) VALUES (?, ?, ?)');
      let stored = 0;
      for (const m of msgs) {
        const key = `temp:${svc}:${m.id}`;
        if (seen.get(mailbox.id, key)) continue;
        if (m.ts && m.ts < now - 15 * 60) { mark.run(mailbox.id, key, now); continue; } // too old to matter
        let body = m.body;
        if (body === undefined && m.load) { try { body = await m.load(); } catch { continue; } } // retry next round
        mark.run(mailbox.id, key, now);
        const code = extractCode(m.subject, body || '');
        if (code) stored += storeCodeForMailbox(db, mailbox.id, { code, from: m.from, subject: m.subject, receivedAt: m.ts || now, now });
      }
      db.prepare(`UPDATE mailboxes SET last_sync = ?, status = 'active', last_error = NULL WHERE id = ?`).run(now, mailbox.id);
      if (stored) console.log(`[TempMail] ${stored} new code(s) for mailbox ${mailbox.id}`);
      return stored;
    } catch (err) {
      console.error(`[TempMail] read failed for mailbox ${mailbox.id}:`, String(err?.message || err).slice(0, 120));
      db.prepare(`UPDATE mailboxes SET last_error = ?, status = 'error' WHERE id = ?`).run(friendlyTempError(err).slice(0, 200), mailbox.id);
      return 0;
    } finally { inflight.delete(mailbox.id); }
  })();
  inflight.set(mailbox.id, run);
  return run;
}

/** Background tick: reads only the mailboxes a customer has open right now. */
export async function pollHotTempMailboxes(db) {
  const now = Math.floor(Date.now() / 1000);
  for (const [id, until] of hot) if (until < now) hot.delete(id);
  if (!hot.size) return;
  const get = db.prepare('SELECT * FROM mailboxes WHERE id = ? AND temp_service IS NOT NULL');
  await Promise.all([...hot.keys()].slice(0, 50).map(id => {
    const mb = get.get(id);
    return mb ? pollTempMailbox(db, mb) : (hot.delete(id), 0);
  }));
}

/** Test helper. */
export function _resetTempState() { hot.clear(); lastPoll.clear(); inflight.clear(); }
