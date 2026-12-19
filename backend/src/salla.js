// Salla app («مستر تن اكس» in the Salla App Store).
//
// Flow:
//  1. A merchant installs the app; Salla (Easy mode) POSTs app.store.authorize to our webhook with an
//     access/refresh token for that store. We keep the tokens encrypted (encryptPassword).
//  2. The merchant links the Salla store to their Mr10x account with a one-time connect code shown in
//     the Mr10x dashboard and typed into the app's settings inside Salla (app.settings.updated). The
//     code proves the same person controls both accounts; nothing is linked by e-mail guesswork.
//  3. In the Mr10x dashboard the merchant maps a Salla product to a mailbox (with the account e-mail
//     and password the customer will see).
//  4. On a paid order containing a mapped product, Mr10x makes one link per unit and sends it to the
//     customer by e-mail, and adds it as a note on the Salla order. Each order is handled once.
//
// Every webhook is verified with HMAC-SHA256 of the raw body (header x-salla-signature) using
// SALLA_WEBHOOK_SECRET. Configuration (Railway, set by the owner): SALLA_CLIENT_ID,
// SALLA_CLIENT_SECRET, SALLA_WEBHOOK_SECRET.
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { encryptPassword, decryptPassword } from './crypto-utils.js';

const API = 'https://api.salla.dev/admin/v2';
const TOKEN_URL = 'https://accounts.salla.sa/oauth2/token';
const CODE_TTL_SEC = 60 * 60;
// Orders in these states are not paid yet; we wait for a later status update.
const UNPAID = new Set(['payment_pending', 'pending_payment', 'awaiting_payment', 'canceled', 'cancelled', 'refunded', 'restored']);

export function initSallaSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS salla_stores (
      merchant_id   TEXT PRIMARY KEY,
      seller_id     TEXT,
      access_token  TEXT,
      refresh_token TEXT,
      expires_at    INTEGER,
      store_name    TEXT,
      status        TEXT DEFAULT 'installed',
      installed_at  INTEGER DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS salla_connect_codes (
      code       TEXT PRIMARY KEY,
      seller_id  TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS salla_products (
      id               TEXT PRIMARY KEY,
      seller_id        TEXT NOT NULL,
      salla_product_id TEXT NOT NULL,
      mailbox_id       TEXT NOT NULL,
      label            TEXT DEFAULT '',
      account_email    TEXT DEFAULT '',
      account_password TEXT DEFAULT '',
      UNIQUE (seller_id, salla_product_id)
    );
    CREATE TABLE IF NOT EXISTS salla_orders (
      merchant_id  TEXT NOT NULL,
      order_id     TEXT NOT NULL,
      seller_id    TEXT,
      links        INTEGER DEFAULT 0,
      handled_at   INTEGER DEFAULT (unixepoch()),
      PRIMARY KEY (merchant_id, order_id)
    );
  `);
}

export const sallaReady = () => String(process.env.SALLA_WEBHOOK_SECRET || '').length >= 16;

/** Constant-time check of x-salla-signature (hex HMAC-SHA256 of the raw body). */
export function verifySallaSignature(rawBody, signature, secret = process.env.SALLA_WEBHOOK_SECRET) {
  if (!secret || !Buffer.isBuffer(rawBody) || typeof signature !== 'string') return false;
  const want = createHmac('sha256', secret).update(rawBody).digest();
  let got;
  try { got = Buffer.from(signature.trim(), 'hex'); } catch { return false; }
  return got.length === want.length && timingSafeEqual(got, want);
}

const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function newConnectCode(db, sellerId, now = Math.floor(Date.now() / 1000)) {
  db.prepare('DELETE FROM salla_connect_codes WHERE seller_id = ? OR expires_at < ?').run(sellerId, now);
  let code = '';
  for (const b of randomBytes(8)) code += ALPHA[b % ALPHA.length];
  db.prepare('INSERT INTO salla_connect_codes (code, seller_id, expires_at) VALUES (?, ?, ?)').run(code, sellerId, now + CODE_TTL_SEC);
  return { code, expires_in: CODE_TTL_SEC };
}

function findSettingCode(settings) {
  if (!settings || typeof settings !== 'object') return '';
  for (const [k, v] of Object.entries(settings)) {
    if (/connect|code|mr10x/i.test(k) && typeof v === 'string') return v.trim().toUpperCase();
  }
  return '';
}

/** Product ids (as strings) and quantities of an order payload, tolerant of Salla's field names. */
export function orderLines(order) {
  const out = [];
  for (const it of Array.isArray(order?.items) ? order.items : []) {
    const pid = it?.product?.id ?? it?.product_id;
    if (pid === undefined || pid === null) continue;
    const qty = Math.max(1, Math.min(10, Math.floor(Number(it?.quantity) || 1)));
    out.push({ productId: String(pid), qty, name: String(it?.name || it?.product?.name || '').slice(0, 100) });
  }
  return out;
}

function orderStatus(order) {
  const s = order?.status;
  return String((s && typeof s === 'object' ? (s.slug || s.customized?.slug || s.name) : s) || '').toLowerCase();
}

async function getAccessToken(db, store, fetchImpl) {
  const now = Math.floor(Date.now() / 1000);
  if (store.access_token && (!store.expires_at || store.expires_at > now + 300)) return decryptPassword(store.access_token);
  if (!store.refresh_token || !process.env.SALLA_CLIENT_ID || !process.env.SALLA_CLIENT_SECRET) return null;
  const body = new URLSearchParams({
    grant_type: 'refresh_token', refresh_token: decryptPassword(store.refresh_token),
    client_id: process.env.SALLA_CLIENT_ID, client_secret: process.env.SALLA_CLIENT_SECRET,
  });
  const r = await fetchImpl(TOKEN_URL, { method: 'POST', redirect: 'manual', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  if (!r.ok) return null;
  const t = await r.json();
  if (!t.access_token) return null;
  db.prepare('UPDATE salla_stores SET access_token = ?, refresh_token = ?, expires_at = ? WHERE merchant_id = ?')
    .run(encryptPassword(t.access_token), t.refresh_token ? encryptPassword(t.refresh_token) : store.refresh_token,
      now + (Number(t.expires_in) || 0), store.merchant_id);
  return t.access_token;
}

/** Best-effort: add the links as a note on the Salla order. Never throws. */
async function noteOnOrder(db, store, orderId, text, fetchImpl) {
  try {
    const token = await getAccessToken(db, store, fetchImpl);
    if (!token) return false;
    const r = await fetchImpl(`${API}/orders/${encodeURIComponent(orderId)}/histories`, {
      method: 'POST', redirect: 'manual',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ comment: text, notify: true }),
    });
    return r.ok;
  } catch { return false; }
}

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Handle one verified webhook body.
 * deps: { createSlots(sellerId, {mailbox_id,label,account_email,account_password,count}) -> {created|error},
 *         sendEmail({to,subject,html}), baseUrl, fetchImpl }
 * @returns {Promise<{ok: true, action: string}>}
 */
export async function handleSallaEvent(db, payload, deps) {
  const event = String(payload?.event || '');
  const merchant = String(payload?.merchant ?? '');
  const data = payload?.data || {};
  const now = Math.floor(Date.now() / 1000);
  if (!merchant) return { ok: true, action: 'ignored' };

  if (event === 'app.store.authorize') {
    if (!data.access_token) return { ok: true, action: 'ignored' };
    db.prepare(`INSERT INTO salla_stores (merchant_id, access_token, refresh_token, expires_at, status) VALUES (?, ?, ?, ?, 'installed')
                ON CONFLICT(merchant_id) DO UPDATE SET access_token = excluded.access_token, refresh_token = excluded.refresh_token,
                expires_at = excluded.expires_at, status = 'installed'`)
      .run(merchant, encryptPassword(String(data.access_token)), data.refresh_token ? encryptPassword(String(data.refresh_token)) : null, Number(data.expires) || null);
    return { ok: true, action: 'authorized' };
  }
  if (event === 'app.uninstalled') {
    db.prepare("UPDATE salla_stores SET status = 'uninstalled', access_token = NULL, refresh_token = NULL WHERE merchant_id = ?").run(merchant);
    return { ok: true, action: 'uninstalled' };
  }
  if (event === 'app.settings.updated') {
    const code = findSettingCode(data.settings || data);
    if (!code) return { ok: true, action: 'no_code' };
    const row = db.prepare('SELECT seller_id FROM salla_connect_codes WHERE code = ? AND expires_at >= ?').get(code, now);
    if (!row) return { ok: true, action: 'bad_code' };
    db.prepare('DELETE FROM salla_connect_codes WHERE code = ?').run(code);
    db.prepare(`INSERT INTO salla_stores (merchant_id, seller_id, status) VALUES (?, ?, 'installed')
                ON CONFLICT(merchant_id) DO UPDATE SET seller_id = excluded.seller_id`).run(merchant, row.seller_id);
    return { ok: true, action: 'linked' };
  }
  if (!['order.created', 'order.updated', 'order.status.updated', 'order.payment.updated'].includes(event)) return { ok: true, action: 'ignored' };

  const store = db.prepare("SELECT * FROM salla_stores WHERE merchant_id = ? AND status = 'installed'").get(merchant);
  if (!store?.seller_id) return { ok: true, action: 'store_not_linked' };
  const orderId = String(data.id ?? '');
  if (!orderId) return { ok: true, action: 'ignored' };
  if (UNPAID.has(orderStatus(data))) return { ok: true, action: 'not_paid' };
  if (db.prepare('SELECT 1 FROM salla_orders WHERE merchant_id = ? AND order_id = ?').get(merchant, orderId)) return { ok: true, action: 'duplicate' };

  const lines = orderLines(data);
  const maps = db.prepare('SELECT * FROM salla_products WHERE seller_id = ?').all(store.seller_id);
  const byProduct = new Map(maps.map(m => [m.salla_product_id, m]));
  const links = [];
  for (const line of lines) {
    const map = byProduct.get(line.productId);
    if (!map) continue;
    const ref = data.reference_id ?? orderId;
    const r = deps.createSlots(store.seller_id, {
      mailbox_id: map.mailbox_id, label: `${map.label || line.name || 'سلة'} — طلب ${ref}`.slice(0, 100),
      account_email: map.account_email, account_password: map.account_password ? decryptPassword(map.account_password) : '',
      count: line.qty,
    });
    for (const s of r.created || []) links.push({ name: map.label || line.name, url: `${deps.baseUrl}/code.html?t=${s.token}` });
  }
  // Claim the order even when nothing matched, so a later status update does not repeat the work.
  db.prepare('INSERT OR IGNORE INTO salla_orders (merchant_id, order_id, seller_id, links) VALUES (?, ?, ?, ?)').run(merchant, orderId, store.seller_id, links.length);
  if (!links.length) return { ok: true, action: 'no_mapped_items' };

  const ref = data.reference_id ?? orderId;
  const text = `روابط كود التحقق لطلبك #${ref}:\n` + links.map(l => `• ${l.name}: ${l.url}`).join('\n') +
    '\nافتح الرابط وقت تسجيل الدخول واضغط «جيب الكود».';
  const email = String(data.customer?.email || '').trim();
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    await deps.sendEmail({
      to: email, subject: `روابط كود التحقق لطلبك #${ref}`,
      html: `<div dir="rtl" style="font-family:Tahoma,Arial;font-size:15px;line-height:1.8">
        <p>هلا ${escapeHtml(data.customer?.first_name || '')} 👋</p><p>هذي روابط كود التحقق لطلبك <b>#${escapeHtml(ref)}</b>:</p>
        <ul>${links.map(l => `<li>${escapeHtml(l.name)}: <a href="${escapeHtml(l.url)}">${escapeHtml(l.url)}</a></li>`).join('')}</ul>
        <p>افتح الرابط وقت تسجيل الدخول واضغط «جيب الكود».</p></div>`,
    }).catch(() => {});
  }
  await noteOnOrder(db, store, orderId, text, deps.fetchImpl || fetch);
  return { ok: true, action: 'delivered', links: links.length };
}
