// Salla app («مستر تن اكس» in the Salla App Store).
//
// Flow:
//  1. A merchant installs the app; Salla (Easy mode) POSTs app.store.authorize to our webhook with an
//     access/refresh token for that store. We keep the tokens encrypted (encryptPassword).
//  2. The merchant links the Salla store to their Mr10x account with a one-time connect code shown in
//     the Mr10x dashboard and typed into the app's settings inside Salla (app.settings.updated). The
//     code proves the same person controls both accounts; nothing is linked by e-mail guesswork.
//     Since the embedded page: a merchant who opens the app inside the Salla dashboard gets an Mr10x
//     account made for that store automatically (see introspectEmbeddedToken / ensureSallaSeller),
//     so the code is only needed to attach a store to an account that already existed.
//  3. In the Mr10x dashboard the merchant maps a Salla product to a mailbox (with the account e-mail
//     and password the customer will see).
//  4. On a paid order containing a mapped product, Mr10x makes one link per unit and sends it to the
//     customer by e-mail, and adds it as a note on the Salla order. Each order is handled once.
//
// Every webhook is verified with HMAC-SHA256 of the raw body (header x-salla-signature) using
// SALLA_WEBHOOK_SECRET. Configuration (Railway, set by the owner): SALLA_CLIENT_ID,
// SALLA_CLIENT_SECRET, SALLA_WEBHOOK_SECRET.
import { createHmac, timingSafeEqual, randomBytes, randomUUID } from 'node:crypto';
import { encryptPassword, decryptPassword } from './crypto-utils.js';

// Salla checks where its API is called from (the app's access policy). Railway's outbound address
// changes, so in production the calls go through a Cloudflare Worker (docs/salla-proxy-worker.js)
// whose network is the one registered at Salla. Without SALLA_PROXY_URL they go to Salla directly.
const proxy = () => {
  const u = String(process.env.SALLA_PROXY_URL || '').trim().replace(/\/+$/, '');
  return /^https:\/\/[a-z0-9.-]+$/i.test(u) ? u : '';
};
const apiBase = () => (proxy() ? `${proxy()}/api` : 'https://api.salla.dev') + '/admin/v2';
const tokenUrl = () => proxy() ? `${proxy()}/accounts/oauth2/token` : 'https://accounts.salla.sa/oauth2/token';
const introspectUrl = () => (proxy() ? `${proxy()}/api` : 'https://api.salla.dev') + '/exchange-authority/v1/introspect';
const CODE_TTL_SEC = 60 * 60;
// Accounts made for a Salla store have no usable e-mail or password: the only way in is the embedded page.
const SALLA_EMAIL_DOMAIN = 'stores.mr10x.invalid';
const SALLA_NO_PASSWORD = 'salla-embedded-login-only';
export const sallaSellerEmail = merchant => `salla-${merchant}@${SALLA_EMAIL_DOMAIN}`;
/** The app's public id in the Salla Partners portal (sent as S-Source when verifying embedded tokens). */
export const sallaAppId = () => String(process.env.SALLA_APP_ID || '706485195');
// Orders in these states are not paid yet; we wait for a later status update.
const UNPAID = new Set(['payment_pending', 'pending_payment', 'awaiting_payment', 'canceled', 'cancelled', 'refunded', 'restored']);
// An order that ends in one of these loses its links: the customer's page stops working and the places go back.
const REVOKED = new Set(['canceled', 'cancelled', 'refunded', 'restored']);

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
    -- One product can use several accounts in turn: each takes up to \`capacity\` buyers (0 = no limit),
    -- and once it is full the next account (by position) takes over.
    CREATE TABLE IF NOT EXISTS salla_accounts (
      id               TEXT PRIMARY KEY,
      seller_id        TEXT NOT NULL,
      salla_product_id TEXT NOT NULL,
      mailbox_id       TEXT NOT NULL,
      label            TEXT DEFAULT '',
      account_email    TEXT DEFAULT '',
      account_password TEXT DEFAULT '',
      capacity         INTEGER NOT NULL DEFAULT 0,
      used             INTEGER NOT NULL DEFAULT 0,
      position         INTEGER NOT NULL DEFAULT 0,
      created_at       INTEGER DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS salla_accounts_product ON salla_accounts (seller_id, salla_product_id, position);
    CREATE TABLE IF NOT EXISTS salla_pending (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      merchant_id  TEXT NOT NULL,
      seller_id    TEXT NOT NULL,
      order_id     TEXT NOT NULL,
      ref          TEXT,
      product_id   TEXT NOT NULL,
      item_id      TEXT,
      name         TEXT,
      missing      INTEGER NOT NULL,
      email        TEXT,
      first_name   TEXT,
      created_at   INTEGER DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS salla_pending_product ON salla_pending (seller_id, product_id, id);
    CREATE TABLE IF NOT EXISTS salla_order_slots (
      merchant_id  TEXT NOT NULL,
      order_id     TEXT NOT NULL,
      slot_id      TEXT NOT NULL,
      account_id   TEXT,
      PRIMARY KEY (merchant_id, order_id, slot_id)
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
  // Mappings made before accounts existed become the first (unlimited) account of their product.
  // The old table stays as it is; nothing is deleted.
  db.exec(`INSERT OR IGNORE INTO salla_accounts (id, seller_id, salla_product_id, mailbox_id, label, account_email, account_password)
           SELECT id, seller_id, salla_product_id, mailbox_id, label, account_email, account_password FROM salla_products`);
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

/**
 * Verify the short-lived token Salla puts in the embedded page URL, server to server.
 * Salla answers only for tokens issued to this app (S-Source), so a valid answer proves which store
 * is looking at the page. Returns { merchant } or null — never throws.
 */
export async function introspectEmbeddedToken(token, fetchImpl = fetch) {
  // Salla's embedded tokens are long (about 6,400 characters); the request body itself is capped at 64 KB.
  if (typeof token !== 'string' || token.length < 8 || token.length > 16384) return null;
  let j;
  try {
    const r = await fetchImpl(introspectUrl(), {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', accept: 'application/json', 'S-Source': sallaAppId() },
      body: JSON.stringify({ token }),
    });
    if (!r.ok) return null;
    j = await r.json();
  } catch { return null; }
  const d = j?.data;
  if (j?.success !== true || !d || typeof d !== 'object') return null;
  const merchant = String(d.merchant_id ?? '');
  if (!/^\d{1,20}$/.test(merchant)) return null;
  if (d.exp !== undefined && d.exp !== null) {
    const exp = typeof d.exp === 'number' ? (d.exp < 1e12 ? d.exp * 1000 : d.exp) : Date.parse(String(d.exp));
    if (!(exp > Date.now())) return null;
  }
  return { merchant };
}

/**
 * The Mr10x account of a Salla store. A store already attached to an account keeps it; otherwise an
 * account is made for the store (active, standard free trial, no journey e-mails, no password login).
 */
export function ensureSallaSeller(db, merchant) {
  return db.transaction(() => {
    const store = db.prepare('SELECT seller_id FROM salla_stores WHERE merchant_id = ?').get(merchant);
    if (store?.seller_id && db.prepare('SELECT 1 FROM sellers WHERE id = ?').get(store.seller_id)) {
      db.prepare("UPDATE salla_stores SET status = 'installed' WHERE merchant_id = ?").run(merchant);
      return { sellerId: store.seller_id, created: false };
    }
    const email = sallaSellerEmail(merchant);
    let sellerId = db.prepare('SELECT id FROM sellers WHERE email = ?').get(email)?.id;
    const created = !sellerId;
    if (created) {
      sellerId = randomUUID();
      db.prepare(`INSERT INTO sellers (id, name, email, password, salt, phone, status, plan_type, api_token)
                  VALUES (?, ?, ?, ?, NULL, '', 'active', 'plan2', ?)`).run(sellerId, `متجر سلة ${merchant}`, email, SALLA_NO_PASSWORD, randomUUID());
      db.prepare('UPDATE sellers SET email_opt_out = 1 WHERE id = ?').run(sellerId);
    }
    db.prepare(`INSERT INTO salla_stores (merchant_id, seller_id, status) VALUES (?, ?, 'installed')
                ON CONFLICT(merchant_id) DO UPDATE SET seller_id = excluded.seller_id, status = 'installed'`).run(merchant, sellerId);
    return { sellerId, created };
  })();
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
    const qty = Math.max(1, Math.min(100, Math.floor(Number(it?.quantity) || 1)));
    const iid = it?.id;
    out.push({ productId: String(pid), qty, name: String(it?.name || it?.product?.name || '').slice(0, 100),
      itemId: iid !== undefined && iid !== null && /^\d{1,20}$/.test(String(iid)) ? String(iid) : null });
  }
  return out;
}

function orderStatus(order) {
  const s = order?.status;
  return String((s && typeof s === 'object' ? (s.slug || s.customized?.slug || s.name) : s) || '').toLowerCase();
}

// One refresh at a time per store: Salla refresh tokens work once, so two parallel refreshes with the
// same token would leave the store with no working token.
const refreshing = new Map(); // merchant id -> Promise<string|null>

async function getAccessToken(db, store, fetchImpl) {
  const now = Math.floor(Date.now() / 1000);
  // Always read the latest tokens: an earlier call in this same request may have refreshed them.
  const cur = db.prepare('SELECT * FROM salla_stores WHERE merchant_id = ?').get(store.merchant_id) || store;
  if (cur.access_token && (!cur.expires_at || cur.expires_at > now + 300)) return decryptPassword(cur.access_token);
  if (!cur.refresh_token || !process.env.SALLA_CLIENT_ID || !process.env.SALLA_CLIENT_SECRET) return null;
  if (refreshing.has(cur.merchant_id)) return refreshing.get(cur.merchant_id);
  const job = (async () => {
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: decryptPassword(cur.refresh_token),
        client_id: process.env.SALLA_CLIENT_ID, client_secret: process.env.SALLA_CLIENT_SECRET,
      });
      const r = await fetchImpl(tokenUrl(), { method: 'POST', redirect: 'manual', body, signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      if (!r.ok) { console.warn('[salla] token refresh refused:', r.status, cur.merchant_id); return null; }
      const t = await r.json();
      if (!t.access_token) return null;
      db.prepare('UPDATE salla_stores SET access_token = ?, refresh_token = ?, expires_at = ? WHERE merchant_id = ?')
        .run(encryptPassword(t.access_token), t.refresh_token ? encryptPassword(t.refresh_token) : cur.refresh_token,
          now + (Number(t.expires_in) || 0), cur.merchant_id);
      return t.access_token;
    } catch { return null; } finally { refreshing.delete(cur.merchant_id); }
  })();
  refreshing.set(cur.merchant_id, job);
  return job;
}

/** The store's products (id + name) for the mapping list. Empty when the store gave no token or Salla refuses. */
export async function listSallaProducts(db, store, fetchImpl = fetch) {
  const out = [];
  try {
    const token = await getAccessToken(db, store, fetchImpl);
    if (!token) return out;
    for (let page = 1; page <= 4; page++) {
      const r = await fetchImpl(`${apiBase()}/products?per_page=50&page=${page}`, {
        redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      });
      if (!r.ok) break;
      const j = await r.json();
      const rows = Array.isArray(j?.data) ? j.data : [];
      for (const p of rows) {
        if (p?.id === undefined || p?.id === null || !/^\d{1,20}$/.test(String(p.id))) continue;
        out.push({ id: String(p.id), name: String(p.name || '').slice(0, 100) });
      }
      if (rows.length < 50) break;
    }
  } catch { /* best effort */ }
  return out;
}

/** Best-effort: add the links as a note on the Salla order. Never throws. */
/**
 * Best-effort: put the links on the order item itself, so the customer finds them in the order page
 * («عرض الطلب») like a digital product's code. Salla: POST /orders/items/{item}/digital { code }.
 */
async function attachToOrderItem(db, store, itemId, code, fetchImpl) {
  try {
    const token = await getAccessToken(db, store, fetchImpl);
    if (!token) return false;
    const r = await fetchImpl(`${apiBase()}/orders/items/${encodeURIComponent(itemId)}/digital`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!r.ok) console.warn('[salla] order item code refused:', r.status);
    return r.ok;
  } catch { return false; }
}

async function noteOnOrder(db, store, orderId, text, fetchImpl) {
  try {
    const token = await getAccessToken(db, store, fetchImpl);
    if (!token) return false;
    const r = await fetchImpl(`${apiBase()}/orders/${encodeURIComponent(orderId)}/histories`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      // Salla's "Create Order History" takes exactly one field: note
      body: JSON.stringify({ note: text }),
    });
    if (!r.ok) console.warn('[salla] order note refused:', r.status);
    return r.ok;
  } catch { return false; }
}

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ── Paid plan bought inside the Salla app store ────────────────────────────────
// Salla bills the merchant (one monthly plan); we only mirror the paid period onto the store's
// account as subscription_expires_at, the same field the direct-sale site uses.
const SUBSCRIPTION_EVENTS = new Set(['app.subscription.started', 'app.subscription.renewed',
  'app.subscription.expired', 'app.subscription.canceled', 'app.trial.started', 'app.trial.expired', 'app.trial.canceled']);
const TRIAL_DAYS = 7;
const DAY = 86400;

/** End of the given Salla date (YYYY-MM-DD, Riyadh time) as unix seconds, or null. */
export function sallaEndDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  if (!m) return null;
  const ts = Date.parse(`${m[1]}-${m[2]}-${m[3]}T23:59:59+03:00`);
  return Number.isFinite(ts) ? Math.floor(ts / 1000) : null;
}

function applySallaSubscription(db, merchant, event, data, now) {
  if (data.app_type && data.app_type !== 'app') return { ok: true, action: 'ignored' }; // add-ons: none sold
  const end = sallaEndDate(data.end_date ?? data.trial_end_date);
  // Salla's own free trial: the store gets the full service for the trial days, with no 50-link cap.
  if (event === 'app.trial.started') {
    const until = end && end > now ? Math.min(end, now + 31 * DAY) : now + TRIAL_DAYS * DAY;
    const { sellerId } = ensureSallaSeller(db, merchant);
    db.prepare(`UPDATE sellers SET subscription_expires_at = MAX(COALESCE(subscription_expires_at, 0), ?), plan_type = 'plan2'
                WHERE id = ?`).run(until, sellerId);
    return { ok: true, action: 'trial_started' };
  }
  if (event === 'app.subscription.started' || event === 'app.subscription.renewed') {
    if (Number(data.total ?? data.price ?? 0) <= 0) return { ok: true, action: 'free_plan' };
    const months = Math.min(Math.max(parseInt(data.plan_period, 10) || 1, 1), 12);
    const until = end && end > now ? end : now + months * 31 * DAY;
    const { sellerId } = ensureSallaSeller(db, merchant);
    db.prepare(`UPDATE sellers SET subscription_expires_at = MAX(COALESCE(subscription_expires_at, 0), ?), plan_type = 'plan2'
                WHERE id = ?`).run(until, sellerId);
    return { ok: true, action: 'subscribed' };
  }
  const store = db.prepare('SELECT seller_id FROM salla_stores WHERE merchant_id = ?').get(merchant);
  if (!store?.seller_id) return { ok: true, action: 'store_not_linked' };
  // Cancelled: the paid month still runs to its end date. Expired: it ends now.
  // A stale event never shortens a period that a later renewal already extended past its end date.
  const ends = event === 'app.subscription.expired' || event === 'app.trial.expired' || event === 'app.trial.canceled';
  const cut = ends ? Math.min(now, end ?? now) : end;
  if (!cut) return { ok: true, action: 'ignored' };
  db.prepare(`UPDATE sellers SET subscription_expires_at = ?
              WHERE id = ? AND subscription_expires_at IS NOT NULL AND subscription_expires_at > ?
                AND subscription_expires_at <= ?`).run(cut, store.seller_id, cut, (end ?? now) + DAY);
  return { ok: true, action: event.replace(/^app\./, '').replace('.', '_') };
}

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
    // An account that exists only for this store can no longer be reached from Salla: end its sessions.
    db.prepare(`DELETE FROM sessions WHERE seller_id IN (
      SELECT st.seller_id FROM salla_stores st JOIN sellers s ON s.id = st.seller_id
      WHERE st.merchant_id = ? AND s.email = ?)`).run(merchant, sallaSellerEmail(merchant));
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
  if (SUBSCRIPTION_EVENTS.has(event)) {
    const r = applySallaSubscription(db, merchant, event, data, now);
    // Paid (or trial started): customers who were left waiting while the store's plan had ended get their links.
    if (r.action === 'subscribed' || r.action === 'trial_started') {
      const sellerId = db.prepare('SELECT seller_id FROM salla_stores WHERE merchant_id = ?').get(merchant)?.seller_id;
      const pids = sellerId ? db.prepare('SELECT DISTINCT product_id FROM salla_pending WHERE seller_id = ?').all(sellerId) : [];
      for (const { product_id } of pids) {
        try { await fulfilPendingSalla(db, sellerId, product_id, deps); } catch (e) { console.error('[salla] pending after renewal', e.message); }
      }
    }
    return r;
  }
  if (!['order.created', 'order.updated', 'order.status.updated', 'order.payment.updated'].includes(event)) return { ok: true, action: 'ignored' };

  const store = db.prepare("SELECT * FROM salla_stores WHERE merchant_id = ? AND status = 'installed'").get(merchant);
  if (!store?.seller_id) return { ok: true, action: 'store_not_linked' };
  const orderId = String(data.id ?? '');
  if (!orderId) return { ok: true, action: 'ignored' };
  if (REVOKED.has(orderStatus(data)) && db.prepare('SELECT 1 FROM salla_orders WHERE merchant_id = ? AND order_id = ?').get(merchant, orderId)) {
    return revokeOrder(db, store, merchant, orderId, deps);
  }
  if (UNPAID.has(orderStatus(data))) return { ok: true, action: 'not_paid' };
  if (db.prepare('SELECT 1 FROM salla_orders WHERE merchant_id = ? AND order_id = ?').get(merchant, orderId)) return { ok: true, action: 'duplicate' };

  const lines = orderLines(data);
  const ref = data.reference_id ?? orderId;
  const links = [];
  const perItem = [];
  const short = [];
  let planBlocked = false;
  for (const line of lines) {
    if (!hasAccounts(db, store.seller_id, line.productId)) continue;
    const { mine, left, name, blocked } = fillFromAccounts(db, store.seller_id, line.productId, line.qty, line.name, ref, deps, { merchant, orderId });
    if (blocked) planBlocked = true;
    if (left > 0) short.push({ name: name || `#${line.productId}`, missing: left, productId: line.productId, itemId: line.itemId });
    links.push(...mine);
    if (line.itemId && mine.length) perItem.push({ itemId: line.itemId, urls: mine.map(l => l.url) });
  }
  // Remember what is still owed, so a newly added account serves these customers first.
  const email = String(data.customer?.email || '').trim();
  for (const x of short) {
    db.prepare(`INSERT INTO salla_pending (merchant_id, seller_id, order_id, ref, product_id, item_id, name, missing, email, first_name)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(merchant, store.seller_id, orderId, String(ref), String(x.productId), x.itemId ? String(x.itemId) : null,
        String(x.name || '').slice(0, 120), x.missing, email.slice(0, 254), String(data.customer?.first_name || '').slice(0, 60));
  }
  // Claim the order even when nothing matched, so a later status update does not repeat the work.
  db.prepare('INSERT OR IGNORE INTO salla_orders (merchant_id, order_id, seller_id, links) VALUES (?, ?, ?, ?)').run(merchant, orderId, store.seller_id, links.length);
  const f = deps.fetchImpl || fetch;
  // Tell the merchant (order history is not shown to the customer) when accounts ran out.
  const shortNote = !short.length ? '' : planBlocked
    ? '\n⚠️ تنبيه للمتجر: ' + short.map(x => `${x.name}: ${x.missing} بدون رابط`).join('، ') +
      ' — اشتراكك في Mr10x انتهى أو وصل حد التجربة. جدّد الاشتراك من متجر تطبيقات سلة، ويوصل الزبون رابطه تلقائياً بعد التجديد.'
    : '\n⚠️ تنبيه للمتجر: ' + short.map(x => `${x.name}: ${x.missing} بدون رابط`).join('، ') +
      ' — الحسابات المربوطة بالمنتج امتلأت. أضف حساب جديد للمنتج في Mr10x ويوصل الزبون رابطه تلقائياً.';
  // Warn early: a product whose accounts all have a limit and have 5 places or fewer left.
  const lowNote = lines.filter(l => !short.some(x => String(x.productId) === String(l.productId)))
    .map(l => ({ l, left: placesLeft(db, store.seller_id, l.productId),
      label: db.prepare('SELECT label FROM salla_accounts WHERE seller_id = ? AND salla_product_id = ? ORDER BY position LIMIT 1').get(store.seller_id, String(l.productId))?.label }))
    .filter(x => x.left !== null && x.left > 0 && x.left <= 5)
    .map(x => `\n⚠️ تنبيه للمتجر: باقي ${x.left} ${x.left === 1 ? 'مكان' : 'أماكن'} بس في حسابات ${x.l.name || x.label || 'المنتج'}. أضف حساب ثاني في Mr10x قبل ما تمتلئ.`).join('');
  if (!links.length) {
    if (short.length) { await noteOnOrder(db, store, orderId, shortNote.trim(), f); return { ok: true, action: 'accounts_full' }; }
    return { ok: true, action: 'no_mapped_items' };
  }

  await deliverLinks(db, store, { orderId, ref, links, perItem, email, firstName: data.customer?.first_name, extraNote: shortNote + lowNote }, deps);
  return { ok: true, action: 'delivered', links: links.length };
}

/** Places left across a product's accounts, or null when one account has no limit (never runs out). */
function placesLeft(db, sellerId, productId) {
  const accs = db.prepare('SELECT capacity, used FROM salla_accounts WHERE seller_id = ? AND salla_product_id = ?').all(sellerId, String(productId));
  if (!accs.length || accs.some(a => !a.capacity)) return null;
  return accs.reduce((n, a) => n + Math.max(0, a.capacity - a.used), 0);
}

/** Cancelled / refunded / returned order: its links stop working and their places return to the accounts. */
async function revokeOrder(db, store, merchant, orderId, deps) {
  const rows = db.prepare('SELECT slot_id, account_id FROM salla_order_slots WHERE merchant_id = ? AND order_id = ?').all(merchant, orderId);
  const pending = db.prepare('DELETE FROM salla_pending WHERE merchant_id = ? AND order_id = ?').run(merchant, orderId).changes;
  if (!rows.length) return { ok: true, action: pending ? 'revoked' : 'nothing_to_revoke' };
  db.transaction(() => {
    for (const r of rows) {
      const gone = db.prepare('DELETE FROM slots WHERE id = ? AND seller_id = ?').run(r.slot_id, store.seller_id).changes;
      if (gone && r.account_id) db.prepare('UPDATE salla_accounts SET used = MAX(0, used - 1) WHERE id = ? AND seller_id = ?').run(r.account_id, store.seller_id);
    }
    db.prepare('DELETE FROM salla_order_slots WHERE merchant_id = ? AND order_id = ?').run(merchant, orderId);
  })();
  await noteOnOrder(db, store, orderId, `تم إيقاف ${rows.length === 1 ? 'رابط' : 'روابط'} كود التحقق لهذا الطلب (${rows.length}) لأنه أُلغي أو استُرجع، ورجعت أماكنها للحسابات.`, deps.fetchImpl || fetch);
  return { ok: true, action: 'revoked' };
}

const hasAccounts = (db, sellerId, productId) =>
  !!db.prepare('SELECT 1 FROM salla_accounts WHERE seller_id = ? AND salla_product_id = ?').get(sellerId, String(productId));

/** Make up to `qty` links from the product's accounts in order, rolling over when one is full. */
function fillFromAccounts(db, sellerId, productId, qty, lineName, ref, deps, order = null) {
  const nextAccount = () => db.prepare(`SELECT * FROM salla_accounts WHERE seller_id = ? AND salla_product_id = ?
      AND (capacity = 0 OR used < capacity) ORDER BY position, created_at LIMIT 1`).get(sellerId, String(productId));
  let left = qty;
  let name = lineName;
  let blocked = false;
  const mine = [];
  while (left > 0) {
    const acc = nextAccount();
    if (!acc) break;
    name = acc.label || lineName;
    // At most 10 links per call (the app's own limit); the loop asks again for the rest.
    const n = Math.min(10, acc.capacity ? Math.min(left, acc.capacity - acc.used) : left);
    const r = deps.createSlots(sellerId, {
      mailbox_id: acc.mailbox_id, label: `${acc.label || lineName || 'سلة'} — طلب ${ref}`.slice(0, 100),
      account_email: acc.account_email, account_password: acc.account_password ? decryptPassword(acc.account_password) : '',
      count: n,
    });
    const made = r.created || [];
    // The account's mailbox was removed: drop the account and carry on with the next one.
    if (!made.length && r.missingMailbox) {
      db.prepare('DELETE FROM salla_accounts WHERE id = ?').run(acc.id);
      db.prepare('DELETE FROM salla_products WHERE id = ?').run(acc.id);
      continue;
    }
    if (!made.length) { if (r.blocked) blocked = true; break; } // plan or trial limit: stop, the rest is reported
    db.prepare('UPDATE salla_accounts SET used = used + ? WHERE id = ?').run(made.length, acc.id);
    if (order) {
      const link = db.prepare('INSERT OR IGNORE INTO salla_order_slots (merchant_id, order_id, slot_id, account_id) VALUES (?, ?, ?, ?)');
      for (const sl of made) if (sl.id) link.run(order.merchant, order.orderId, sl.id, acc.id);
    }
    mine.push(...made.map(sl => ({ name: acc.label || lineName, url: `${deps.baseUrl}/code.html?t=${sl.token}` })));
    left -= made.length;
    if (made.length < n) { blocked = true; break; } // a plan or trial limit cut the batch short
  }
  return { mine, left, name, blocked };
}

/** Email the customer, put each link on its order item, and write the merchant-visible order note. */
async function deliverLinks(db, store, { orderId, ref, links, perItem, email, firstName, extraNote = '' }, deps) {
  const f = deps.fetchImpl || fetch;
  const text = `روابط كود التحقق لطلبك #${ref}:\n` + links.map(l => `• ${l.name}: ${l.url}`).join('\n') +
    '\nافتح الرابط وقت تسجيل الدخول واضغط «استلام الكود».';
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    await deps.sendEmail({
      to: email, subject: `روابط كود التحقق لطلبك #${ref}`,
      html: `<div dir="rtl" style="font-family:Tahoma,Arial;font-size:15px;line-height:1.8">
        <p>هلا ${escapeHtml(firstName || '')} 👋</p><p>هذي روابط كود التحقق لطلبك <b>#${escapeHtml(ref)}</b>:</p>
        <ul>${links.map(l => `<li>${escapeHtml(l.name)}: <a href="${escapeHtml(l.url)}">${escapeHtml(l.url)}</a></li>`).join('')}</ul>
        <p>افتح الرابط وقت تسجيل الدخول واضغط «استلام الكود».</p></div>`,
    }).catch(() => {});
  }
  for (const it of perItem) await attachToOrderItem(db, store, it.itemId, it.urls.join(' \n '), f);
  await noteOnOrder(db, store, orderId, text + extraNote, f);
}

/**
 * After the merchant adds an account to a product, serve the customers who were left without a link
 * because the product's accounts were full — oldest order first, as far as the new capacity goes.
 * @returns {Promise<{served: number, still: number}>}
 */
export async function fulfilPendingSalla(db, sellerId, productId, deps) {
  const rows = db.prepare('SELECT * FROM salla_pending WHERE seller_id = ? AND product_id = ? ORDER BY id').all(sellerId, String(productId));
  let served = 0, still = 0;
  for (const p of rows) {
    const store = db.prepare("SELECT * FROM salla_stores WHERE merchant_id = ? AND seller_id = ? AND status = 'installed'").get(p.merchant_id, sellerId);
    if (!store) { still += p.missing; continue; }
    const { mine, left } = fillFromAccounts(db, sellerId, p.product_id, p.missing, p.name, p.ref || p.order_id, deps, { merchant: p.merchant_id, orderId: p.order_id });
    if (left > 0) db.prepare('UPDATE salla_pending SET missing = ? WHERE id = ?').run(left, p.id);
    else db.prepare('DELETE FROM salla_pending WHERE id = ?').run(p.id);
    still += left;
    if (!mine.length) break; // accounts are full again: later orders keep waiting
    served += mine.length;
    db.prepare('UPDATE salla_orders SET links = links + ? WHERE merchant_id = ? AND order_id = ?').run(mine.length, p.merchant_id, p.order_id);
    await deliverLinks(db, store, {
      orderId: p.order_id, ref: p.ref || p.order_id, links: mine,
      perItem: p.item_id ? [{ itemId: p.item_id, urls: mine.map(l => l.url) }] : [],
      email: p.email, firstName: p.first_name,
      extraNote: left > 0 ? `\n⚠️ تنبيه للمتجر: باقي ${left} بدون رابط — الحسابات امتلأت مرة ثانية.` : '',
    }, deps);
  }
  return { served, still };
}
