import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { randomUUID, randomInt, randomBytes, createHash, pbkdf2Sync, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import db from './db.js';
import { pollAll } from './poller.js';
import { guessHost, isSafeImapHost, testConnection as testImap, packPassword, friendlyImapError, pollImapMailboxes, IMAP_MARK } from './imap.js';
import { encryptPassword, decryptPassword, loadKey } from './crypto-utils.js';
import { TEMP_SERVICES, tempServiceAvailable, isValidTempEmail, baselineTempInbox, friendlyTempError, packTempSecret, markTempHot, pollTempMailbox, pollHotTempMailboxes } from './tempmail.js';
import { outlookEnabled, getOutlookAuthUrl, exchangeOutlookCode, getOutlookAddress, storeOutlookTokens, pollOutlookMailboxes } from './outlook.js';
import { extractCode } from './extract.js';
import { storeCodeForMailbox, purgeExpiredCodes } from './codes.js';
import { parseTotpInput, packTotp, storeCurrentTotp } from './totp.js';
import { assistantReady, askAssistant, WHATSAPP } from './assistant.js';
import { initSallaSchema, sallaReady, verifySallaSignature, newConnectCode, handleSallaEvent, fulfilPendingSalla, introspectEmbeddedToken, ensureSallaSeller, listSallaProducts } from './salla.js';
import { ownMailDomain, ownMailReady, isOwnMailAddress, newOwnMailAddress, inboundAuthorized, deliverOwnMail, purgeOwnMail } from './ownmail.js';
import {
  gmailEnabled, makeOAuthState, parseOAuthState,
  getAuthUrl, exchangeCode, getGmailAddress,
  pollGmailMailboxes
} from './gmail.js';
import nodemailer from 'nodemailer';
import { initLifecycle, runLifecycleEmails, verifyUnsubscribe } from './lifecycle.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── CORS ─────────────────────────────────────────────────────────────────────
const CORS_ORIGIN = process.env.CORS_ORIGIN;
const app = express();

// ─── C-02: async-safe routing ─────────────────────────────────────────────────
// Express 4 does not catch rejected promises from async handlers; an unhandled
// rejection would kill the process. Every route registered through app.<verb>()
// is wrapped so thrown/rejected errors reach the error middleware instead.
function wrapAsync(h) {
  if (typeof h !== 'function' || h.length === 4) return h; // leave error handlers alone
  return function wrapped(req, res, next) {
    try {
      const out = h(req, res, next);
      if (out && typeof out.catch === 'function') out.catch(next);
    } catch (e) { next(e); }
  };
}
for (const verb of ['get', 'post', 'put', 'patch', 'delete']) {
  const orig = app[verb].bind(app);
  app[verb] = (path, ...handlers) => orig(path, ...handlers.map(wrapAsync));
}

// Input helpers: user-supplied values must be strings of bounded length.
// Anything else (arrays, objects, numbers) becomes '' so it fails validation
// instead of throwing deep inside a handler.
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const strOpt = (v, max = 200) => (v === undefined ? undefined : str(v, max));
// N-02: trust the first hop proxy so req.ip gives the real client IP
// (prevents X-Forwarded-For spoofing on Railway / reverse proxies)
app.set('trust proxy', 1);
// F-08: only enable CORS when CORS_ORIGIN is explicitly set.
// Calling cors(false) or cors() defaults to origin:'*' — omit entirely when not needed.
if (CORS_ORIGIN) {
  app.use(cors({ origin: CORS_ORIGIN }));
}
// «إيميل Mr10x»: the Cloudflare worker sends the raw message (it truncates to 120 KB)
app.use('/api/ownmail/inbound', express.text({ type: '*/*', limit: '128kb' }));
// سلة: نحتاج الجسم الخام للتحقق من التوقيع
app.use('/api/salla/webhook', express.raw({ type: '*/*', limit: '256kb' }));
// F-02: cap request body at 64 KB to prevent DoS via large payloads
app.use(express.json({ limit: '64kb' }));
// للـ webhook: قبول plain-text و form-encoded أيضاً
app.use('/api/inbound', express.text({ limit: '64kb' }));
app.use('/api/inbound', express.urlencoded({ extended: false, limit: '64kb' }));
// F-03: security headers (without helmet — no network access)
app.use((req, res, next) => {
  res.removeHeader('X-Powered-By');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  // L-03: X-XSS-Protection is obsolete (and harmful in old browsers); HSTS added.
  // CSP keeps 'unsafe-inline' for now: every page uses inline scripts/styles and
  // moving to nonces needs a templating step — tracked as follow-up work.
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'");
  next();
});

// ─── Serve Frontend ───────────────────────────────────────────────────────────
// SEO: one canonical home URL
app.get('/landing.html', (req, res) => res.redirect(301, '/'));
app.get('/', (req, res) => {
  res.sendFile(join(__dirname, '../../frontend/landing.html'));
});

// سلة: صفحة اللوحة داخل لوحة تحكم سلة (iframe). هذي الصفحة الوحيدة اللي يُسمح بتضمينها، ومن سلة فقط؛
// كل الصفحات الثانية تبقى X-Frame-Options: DENY. الرابط يحمل رمز سلة القصير فما نرسله كـ Referer ولا نخزّن الصفحة.
app.get('/salla.html', (req, res) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', res.getHeader('Content-Security-Policy') + '; frame-ancestors https://s.salla.sa https://*.salla.sa');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(join(__dirname, '../../frontend/index.html'));
});

app.get('/admin', (req, res) => {
  res.sendFile(join(__dirname, '../../frontend/admin.html'));
});

// C-04: the legacy POST /go-admin login (unused by the frontend) was removed — it
// accepted the admin password without the rate limit that /api/admin/login enforces.

// M-09: dotfiles are only served from /.well-known (Apple Pay / ACME verification);
// everything else that starts with a dot under frontend/ is invisible.
const FRONTEND_DIR = join(__dirname, '../../frontend');
app.use('/.well-known', express.static(join(FRONTEND_DIR, '.well-known'), { dotfiles: 'allow', index: false }));
app.use(express.static(FRONTEND_DIR, { dotfiles: 'ignore' }));

const PORT = process.env.PORT || 4000;

// ─── Startup configuration checks (fail fast, never fall back to a default) ──
// H-01: SECRET is the password pepper and the HMAC key for OAuth state. The old
// `|| 'mr10x'` fallback made both predictable whenever the variable was missing.
const APP_SECRET = process.env.SECRET || '';
if (APP_SECRET.length < 32) {
  console.error('[FATAL] SECRET environment variable is missing or shorter than 32 characters.');
  console.error('[FATAL] Generate one with: openssl rand -hex 32');
  process.exit(1);
}

// M-05: validate IMAP_ENCRYPT_KEY now (exit 1 if invalid) instead of inside a request
loadKey();

// ─── Utils ────────────────────────────────────────────────────────────────────
// F-04: PBKDF2-SHA256 password hashing (memory-hard, GPU-resistant)
// 100,000 iterations per OWASP 2023 recommendation for PBKDF2-HMAC-SHA256
const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_KEYLEN = 32; // 32 bytes = 64 hex chars

/**
 * hashPw(pw, salt) — new: PBKDF2-SHA256 (salt required)
 * Legacy path: salt=null → old SHA-256 single-secret hash (migration only)
 */
function hashPw(pw, salt) {
  if (salt) {
    const pepper = APP_SECRET;
    return pbkdf2Sync(pw + pepper, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, 'sha256').toString('hex');
  }
  // legacy (no salt): SHA-256 for checking old unsalted accounts before migration
  return createHash('sha256').update(pw + APP_SECRET).digest('hex');
}

/**
 * hashPwLegacy(pw, salt) — old SHA-256+salt method used before F-04 fix.
 * Used only in login to migrate existing salted accounts to PBKDF2.
 */
function hashPwLegacy(pw, salt) {
  return createHash('sha256')
    .update(salt + pw + APP_SECRET)
    .digest('hex');
}

function generateSalt() {
  return randomBytes(16).toString('hex');
}

function safeCompare(a, b) {
  try {
    const ba = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    if (ba.length !== bb.length) {
      // constant-time length mismatch check
      timingSafeEqual(ba, ba);
      return false;
    }
    return timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

// ─── Rate limiting (F-08, F-13) ───────────────────────────────────────────────
const rateLimitStore = new Map(); // key → { count, resetAt }

function rateLimit(key, maxPerWindow = 10, windowMs = 60_000) {
  const now = Date.now();
  let entry = rateLimitStore.get(key);
  if (!entry || entry.resetAt < now) {
    entry = { count: 0, resetAt: now + windowMs };
    rateLimitStore.set(key, entry);
  }
  entry.count++;
  return entry.count <= maxPerWindow;
}

// Cleanup stale rate-limit entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateLimitStore) {
    if (v.resetAt < now) rateLimitStore.delete(k);
  }
}, 5 * 60_000).unref();

// ─── Auth middleware (F-03: use api_token, F-07: subscription check) ──────────
// H-02: seller sessions (30 days, sliding) — see db.js `sessions`
const SESSION_TTL_SEC = 30 * 86400;
// روابط الزبائن تبقى شغالة 3 أيام بعد انتهاء اشتراك المتجر (اللوحة تنقفل فوراً)
const SUBSCRIPTION_GRACE_SEC = 3 * 86400;
const PLAN1_LINKS_PER_MAILBOX = 3;
function storeGraceExpired(db, sellerId) {
  const owner = db.prepare('SELECT subscription_expires_at FROM sellers WHERE id = ?').get(sellerId);
  return !!(owner?.subscription_expires_at &&
    owner.subscription_expires_at + SUBSCRIPTION_GRACE_SEC < Math.floor(Date.now() / 1000));
}
const SESSION_RENEW_BELOW_SEC = 15 * 86400; // extend when less than this remains

function createSellerSession(sellerId) {
  const token = randomBytes(32).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  db.prepare('INSERT INTO sessions (token, seller_id, created_at, expires_at, last_used) VALUES (?, ?, ?, ?, ?)')
    .run(token, sellerId, now, now + SESSION_TTL_SEC, now);
  return token;
}
function revokeAllSessions(sellerId) {
  db.prepare('DELETE FROM sessions WHERE seller_id = ?').run(sellerId);
}
setInterval(() => {
  try { db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Math.floor(Date.now() / 1000)); } catch {}
}, 60 * 60_000).unref();

function authMiddleware(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!/^[a-f0-9]{64}$/.test(token)) return res.status(401).json({ error: 'Unauthorized' });
  const now = Math.floor(Date.now() / 1000);
  const seller = db.prepare(`
    SELECT s.*, sess.expires_at AS _sess_expires FROM sessions sess
    JOIN sellers s ON s.id = sess.seller_id
    WHERE sess.token = ? AND sess.expires_at > ?`).get(token, now);
  if (!seller) return res.status(401).json({ error: 'انتهت الجلسة، سجّل الدخول من جديد' });
  if (seller._sess_expires - now < SESSION_RENEW_BELOW_SEC) {
    db.prepare('UPDATE sessions SET expires_at = ?, last_used = ? WHERE token = ?').run(now + SESSION_TTL_SEC, now, token);
  } else {
    db.prepare('UPDATE sessions SET last_used = ? WHERE token = ?').run(now, token);
  }
  delete seller._sess_expires;
  req.sessionToken = token;
  if (seller.status === 'pending')  return res.status(403).json({ error: 'pending' });
  if (seller.status === 'rejected') return res.status(403).json({ error: 'rejected' });
  // F-07: enforce subscription expiry
  if (seller.subscription_expires_at && seller.subscription_expires_at < Math.floor(Date.now() / 1000)) {
    return res.status(403).json({ error: 'subscription_expired', message: 'انتهت صلاحية اشتراكك. تواصل مع الدعم للتجديد.' });
  }
  req.seller = seller;
  next();
}

// ─── Admin Auth (F-01: no hardcoded fallback; F-06: session tokens) ──────────
// F-01: ADMIN_PASS must be set — no default fallback
const ADMIN_PASS = process.env.ADMIN_PASS;
if (!ADMIN_PASS) {
  console.error('[FATAL] ADMIN_PASS environment variable is not set. Set it before starting the server.');
  process.exit(1);
}

// In-memory admin sessions: token → { expiresAt }
const adminSessions = new Map();

function createAdminSession() {
  const token = randomBytes(32).toString('hex');
  adminSessions.set(token, { expiresAt: Date.now() + 8 * 60 * 60_000 }); // 8h
  return token;
}

function validateAdminSession(token) {
  const s = adminSessions.get(token);
  if (!s) return false;
  if (s.expiresAt < Date.now()) {
    adminSessions.delete(token);
    return false;
  }
  return true;
}

// Cleanup expired admin sessions every hour
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of adminSessions) {
    if (v.expiresAt < now) adminSessions.delete(k);
  }
}, 60 * 60_000).unref();

function adminMiddleware(req, res, next) {
  // F-01: Accept session token from Authorization header ONLY: "AdminSession <token>"
  // req.query.session removed — tokens must never travel via URL (server log exposure)
  const authHeader = req.headers.authorization || '';
  const sessionToken = authHeader.startsWith('AdminSession ')
    ? authHeader.slice('AdminSession '.length)
    : null;

  if (sessionToken && validateAdminSession(sessionToken)) return next();

  // N-03: x-admin-pass legacy header removed — session tokens only
  return res.status(401).json({ error: 'Unauthorized' });
}

// POST /api/admin/login — exchange password for session token
app.post('/api/admin/login', (req, res) => {
  // N-04: rate limit — 5 attempts per 15 minutes per IP to prevent brute-force
  const ip = req.ip;
  if (!rateLimit(`admin-login:${ip}`, 5, 15 * 60_000)) {
    return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
  }
  const password = str(req.body?.password, 512);
  if (!safeCompare(password, ADMIN_PASS))
    return res.status(401).json({ error: 'Invalid password' });
  const token = createAdminSession();
  res.json({ token, expiresIn: 8 * 3600 });
});

// C-03: a display name is 2–60 printable characters, no markup/quotes/control chars.
function isSafeName(name) {
  if (typeof name !== 'string') return false;
  const n = name.trim();
  if (n.length < 2 || n.length > 60) return false;
  // eslint-disable-next-line no-control-regex
  return !/[<>"'`\\\u0000-\u001f\u007f]/.test(n);
}

// ─── HTML escaping (N-06) ─────────────────────────────────────────────────────
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ─── Mailer (Mailjet API) ─────────────────────────────────────────────────────
const MAILJET_API_KEY    = process.env.MAILJET_API_KEY;
const MAILJET_SECRET_KEY = process.env.MAILJET_SECRET_KEY;
const MAILJET_FROM_EMAIL = process.env.MAILJET_FROM_EMAIL || 'noreply@mr10x.app';
const MAILJET_FROM_NAME  = 'Mr10x';

// Tests: MAIL_DRY_RUN=1 records outgoing mail instead of contacting a provider.
export const sentMail = [];

async function sendEmail({ to, subject, html }) {
  if (process.env.MAIL_DRY_RUN === '1') { sentMail.push({ to, subject, html }); return; }
  // Try Mailjet first
  if (MAILJET_API_KEY && MAILJET_SECRET_KEY) {
    try {
      const auth = Buffer.from(`${MAILJET_API_KEY}:${MAILJET_SECRET_KEY}`).toString('base64');
      const mjRes = await fetch('https://api.mailjet.com/v3.1/send', {
        method: 'POST',
        headers: {
          'Authorization': `Basic ${auth}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          Messages: [
            {
              From: { Email: MAILJET_FROM_EMAIL, Name: MAILJET_FROM_NAME },
              To:   [{ Email: to }],
              Subject: subject,
              HTMLPart: html
            }
          ]
        })
      });
      if (mjRes.ok) {
        const data = await mjRes.json();
        const status = data?.Messages?.[0]?.Status;
        if (!status || status === 'success') return; // sent successfully
        console.error(`[MAIL] Mailjet delivery status: ${status} — falling back to Resend`);
      } else {
        const err = await mjRes.text();
        console.error(`[MAIL] Mailjet error ${mjRes.status}: ${err} — falling back to Resend`);
      }
    } catch (e) {
      console.error(`[MAIL] Mailjet exception: ${e.message} — falling back to Resend`);
    }
  } else {
    console.warn('[MAIL] Mailjet keys not set — trying Resend');
  }

  // Fallback 1: Resend
  const RESEND_KEY = process.env.RESEND_API_KEY;
  if (RESEND_KEY) {
    try {
      const rsRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${RESEND_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: 'Mr10x <noreply@mr10x.co>',
          to,
          subject,
          html
        })
      });
      if (rsRes.ok) {
        console.log('[MAIL] Email sent via Resend fallback');
        return;
      }
      const err = await rsRes.text();
      console.error(`[MAIL ERROR] Resend error ${rsRes.status}: ${err} — falling back to SMTP`);
    } catch (e) {
      console.error(`[MAIL] Resend exception: ${e.message} — falling back to SMTP`);
    }
  } else {
    console.warn('[MAIL] RESEND_API_KEY not set — trying SMTP');
  }

  // Fallback 2: SMTP (Gmail via nodemailer)
  const SMTP_HOST = process.env.SMTP_HOST;
  const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
  const SMTP_USER = process.env.SMTP_USER;
  const SMTP_PASS = process.env.SMTP_PASS;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    throw new Error('No working email provider configured (Mailjet, Resend, and SMTP all failed or unconfigured)');
  }
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    connectionTimeout: 8000,
    greetingTimeout:   5000,
    socketTimeout:     10000
  });
  await transporter.sendMail({
    from: `"Mr10x" <${SMTP_USER}>`,
    to,
    subject,
    html
  });
  console.log('[MAIL] Email sent via SMTP fallback');
}

async function sendVerificationEmail(toEmail, toName, code) {
  // N-06: escape user-supplied values before inserting into HTML
  const safeName = escapeHtml(toName);
  const safeCode = escapeHtml(code);
  await sendEmail({
    to: toEmail,
    subject: 'كود تأكيد التسجيل في Mr10x',
    html: `
      <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 480px; margin: auto;">
        <h2 style="color: #7c3aed;">مرحباً ${safeName} 👋</h2>
        <p>شكراً لتسجيلك في <strong>Mr10x</strong>. أدخل الكود التالي لتأكيد بريدك الإلكتروني:</p>
        <div style="background: #1a1a2e; border: 2px solid #7c3aed; border-radius: 12px; padding: 24px; text-align: center; margin: 24px 0;">
          <span style="font-size: 36px; font-weight: bold; color: #a855f7;">${safeCode}</span>
        </div>
        <p style="color: #888;">ينتهي الكود خلال 15 دقيقة.</p>
        <p style="color: #888; font-size: 12px;">إذا لم تطلب هذا الكود تجاهل هذه الرسالة.</p>
      </div>
    `
  });
}

// ─── Auth ─────────────────────────────────────────────────────────────────────
// POST /api/register — إرسال كود التحقق على الإيميل
app.post('/api/register', async (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 200).trim(), email = str(b.email, 254).trim(), password = str(b.password, 256);
  const phone = str(b.phone, 32), plan_type = str(b.plan_type, 16);
  if (!name || !email || !password) return res.status(400).json({ error: 'عبّ جميع الخانات المطلوبة' });
  // C-03: display names are shown in the admin panel and in emails — keep them
  // short and free of markup/quote characters (defence in depth next to escaping).
  if (!isSafeName(name)) return res.status(400).json({ error: 'الاسم يجب أن يكون بين 2 و60 حرفاً بدون رموز مثل < > " \' ` \\' });
  // N-07: enforce minimum password length consistently (matches /api/reset-password)
  if (password.length < 6) return res.status(400).json({ error: 'كلمة المرور يجب أن تكون 6 أحرف على الأقل' });
  // B-06: validate email format before hitting the DB
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'صيغة البريد الإلكتروني غير صحيحة' });
  // H-06: every accepted registration sends an email — cap per IP and per address
  // so the endpoint cannot be used to flood a mailbox or burn the mail quota.
  if (!rateLimit(`register-ip:${req.ip}`, 20, 60 * 60_000) ||
      !rateLimit(`register-email:${email.toLowerCase()}`, 3, 60 * 60_000)) {
    return res.status(429).json({ error: 'طلبات كثيرة. انتظر قليلاً ثم حاول مرة أخرى.' });
  }
  // M-07: an address that already has an account gets the SAME response as a new
  // one (so the endpoint cannot be used to enumerate accounts). The owner receives
  // a "you already have an account" email instead of a verification code; the
  // returned verifyId is opaque and matches no record. Attacker-supplied fields
  // (name, password) are never used.
  const existing = db.prepare('SELECT id, name FROM sellers WHERE email = ?').get(email.toLowerCase());
  if (existing) {
    sendEmail({
      to: email.toLowerCase(),
      subject: 'لديك حساب بالفعل في Mr10x',
      html: `
        <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 480px; margin: auto;">
          <h2 style="color: #7c3aed;">مرحباً ${escapeHtml(existing.name)} 👋</h2>
          <p>وصلنا طلب تسجيل جديد بهذا البريد، لكن لديك حساب بالفعل في <strong>Mr10x</strong>.</p>
          <p>سجّل الدخول مباشرةً، وإذا نسيت كلمة المرور استخدم «نسيت كلمة المرور» في صفحة الدخول.</p>
          <p style="color: #888; font-size: 12px;">إذا لم تطلب هذا، تجاهل هذه الرسالة — لم يتغيّر شيء في حسابك.</p>
        </div>`,
    }).catch(err => console.error('[MAIL ERROR] existing-account notice:', err.message));
    return res.json({ verify: true, verifyId: randomUUID() });
  }

  const validPlan = ['plan1', 'plan2', 'plan3'].includes(plan_type) ? plan_type : 'plan2';

  // F-02: cryptographically secure OTP generation
  const code = String(randomInt(100000, 1000000));
  const expiresAt = Math.floor(Date.now() / 1000) + 900; // 15 دقيقة
  const verifyId = randomUUID();

  db.prepare('DELETE FROM email_verifications WHERE email = ?').run(email.toLowerCase());

  // F-05: generate salt and hash with salt
  const salt = generateSalt();
  db.prepare('INSERT INTO email_verifications (id, email, code, name, password, phone, plan_type, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(verifyId, email.toLowerCase(), code, name, hashPw(password, salt) + ':' + salt, phone || '', validPlan, expiresAt);

  try {
    // M-01: hard 15-second cap so the route never hangs waiting for a slow mail provider
    const mailTimeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Email send timed out after 15s')), 15_000)
    );
    await Promise.race([sendVerificationEmail(email, name, code), mailTimeout]);
  } catch (e) {
    console.error('[MAIL ERROR]', e.message);
    // B-03: clean up the pending record and tell the client — a verifyId is useless without the email
    db.prepare('DELETE FROM email_verifications WHERE id = ?').run(verifyId);
    return res.status(500).json({ error: 'فشل إرسال بريد التحقق. يرجى المحاولة مرة أخرى.' });
  }

  res.json({ verify: true, verifyId });
});

// POST /api/verify-email — تأكيد الكود وإنشاء الحساب
app.post('/api/verify-email', (req, res) => {
  const verifyId = str(req.body?.verifyId, 64), code = str(req.body?.code, 16);
  if (!verifyId || !code) return res.status(400).json({ error: 'Missing fields' });

  // X-03: rate limit — 10 attempts per 15 minutes per IP to prevent OTP brute-force
  const ip = req.ip;
  if (!rateLimit(`verify-email:${ip}`, 10, 15 * 60_000)) {
    return res.status(429).json({ error: 'محاولات كثيرة. انتظر قليلاً ثم حاول مرة أخرى.' });
  }

  const record = db.prepare('SELECT * FROM email_verifications WHERE id = ?').get(verifyId);
  if (!record) return res.status(404).json({ error: 'انتهت صلاحية الكود أو غير صحيح' });
  if (record.used) return res.status(400).json({ error: 'تم استخدام هذا الكود مسبقاً' });
  if (record.expires_at < Math.floor(Date.now() / 1000)) {
    db.prepare('DELETE FROM email_verifications WHERE id = ?').run(verifyId);
    return res.status(400).json({ error: 'انتهت صلاحية الكود، أعد التسجيل' });
  }
  // M-06: at most 5 wrong codes per signup — then the record is discarded
  const MAX_VERIFY_ATTEMPTS = 5;
  if ((record.attempts || 0) >= MAX_VERIFY_ATTEMPTS) {
    db.prepare('DELETE FROM email_verifications WHERE id = ?').run(verifyId);
    return res.status(400).json({ error: 'تجاوزت عدد المحاولات، أعد التسجيل' });
  }
  if (!safeCompare(String(code).trim(), record.code)) {
    const attempts = (record.attempts || 0) + 1;
    if (attempts >= MAX_VERIFY_ATTEMPTS) {
      db.prepare('DELETE FROM email_verifications WHERE id = ?').run(verifyId);
      return res.status(400).json({ error: 'تجاوزت عدد المحاولات، أعد التسجيل' });
    }
    db.prepare('UPDATE email_verifications SET attempts = ? WHERE id = ?').run(attempts, verifyId);
    return res.status(400).json({ error: 'الكود غير صحيح', attempts_left: MAX_VERIFY_ATTEMPTS - attempts });
  }

  const existing = db.prepare('SELECT id FROM sellers WHERE email = ?').get(record.email);
  if (existing) return res.status(409).json({ error: 'البريد الإلكتروني مسجل مسبقاً' });

  // Parse stored "hash:salt" from email_verifications
  let storedHash = record.password;
  let storedSalt = null;
  const colonIdx = record.password.lastIndexOf(':');
  if (colonIdx > 0 && colonIdx < record.password.length - 1) {
    const potentialSalt = record.password.slice(colonIdx + 1);
    if (potentialSalt.length === 32) { // 16-byte hex salt
      storedHash = record.password.slice(0, colonIdx);
      storedSalt = potentialSalt;
    }
  }

  const sellerId = randomUUID();
  const apiToken = randomUUID();
  const sellerPlan = ['plan1', 'plan2', 'plan3'].includes(record.plan_type) ? record.plan_type : 'plan2';
  db.prepare('INSERT INTO sellers (id, name, email, password, salt, phone, status, plan_type, api_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sellerId, record.name, record.email, storedHash, storedSalt, record.phone, 'active', sellerPlan, apiToken);

  db.prepare('UPDATE email_verifications SET used = 1 WHERE id = ?').run(verifyId);

  // إرسال إيميل ترحيب بعد إنشاء الحساب
  sendEmail({
    to: record.email,
    subject: 'مرحباً بك في Mr10x 🎉',
    html: `
      <!DOCTYPE html>
      <html lang="ar" dir="rtl">
      <head><meta charset="UTF-8"/></head>
      <body style="margin:0;padding:0;background:#0e0e12;font-family:'Segoe UI',Tahoma,Arial,sans-serif;color:#f4f3ef;direction:rtl;">
        <table width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;margin:40px auto;">
          <tr><td style="background:#17171d;border-radius:18px;border:1px solid rgba(255,255,255,0.07);overflow:hidden;">
            <!-- Header -->
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr><td style="background:linear-gradient(135deg,#1f1f28,#17171d);padding:32px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.07);">
                <div style="font-size:28px;font-weight:900;letter-spacing:-1px;">
                  <span style="color:#f59f0b;">M</span><span style="color:#f59f0b;">r</span><span style="color:#f4f3ef;">10</span><span style="color:#f59f0b;">x</span>
                </div>
              </td></tr>
              <!-- Body -->
              <tr><td style="padding:36px 32px;">
                <div style="font-size:22px;font-weight:800;margin-bottom:12px;">مرحباً، ${escapeHtml(record.name)} 👋</div>
                <p style="color:#8a8898;line-height:1.7;margin:0 0 24px;">
                  تم إنشاء حسابك في Mr10x وتفعيله مباشرةً. بدأت تجربتك المجانية — 7 أيام أو 50 رابط للعملاء (أيّهما أولاً). سجّل الدخول وابدأ فوراً.
                </p>

                <!-- Info box -->
                <table width="100%" cellpadding="0" cellspacing="0" style="background:#1f1f28;border-radius:12px;border:1px solid rgba(255,255,255,0.07);margin-bottom:28px;">
                  <tr><td style="padding:20px 24px;">
                    <div style="color:#8a8898;font-size:12px;font-weight:700;letter-spacing:1px;margin-bottom:12px;">تفاصيل الحساب</div>
                    <div style="margin-bottom:8px;font-size:14px;"><span style="color:#8a8898;">الاسم: </span>${escapeHtml(record.name)}</div>
                    <div style="margin-bottom:8px;font-size:14px;"><span style="color:#8a8898;">البريد: </span>${escapeHtml(record.email)}</div>
                    <div style="font-size:14px;"><span style="color:#8a8898;">الحالة: </span><span style="color:#22c55e;font-weight:700;">نشط — تجربة مجانية</span></div>
                  </td></tr>
                </table>

                <!-- Steps -->
                <div style="font-size:14px;font-weight:700;margin-bottom:14px;color:#f4f3ef;">الخطوات التالية:</div>
                <table width="100%" cellpadding="0" cellspacing="0">
                  <tr><td style="padding:0 0 12px;">
                    <div style="display:flex;gap:10px;">
                      <span style="background:rgba(245,159,11,0.12);border:1.5px solid rgba(245,159,11,0.3);color:#f59f0b;border-radius:50%;width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;margin-left:10px;">١</span>
                      <span style="color:#8a8898;font-size:14px;">حسابك نشط الآن — ابدأ فوراً، تجربتك المجانية 7 أيام أو 50 رابط</span>
                    </div>
                  </td></tr>
                  <tr><td style="padding:0 0 12px;">
                    <span style="background:rgba(245,159,11,0.12);border:1.5px solid rgba(245,159,11,0.3);color:#f59f0b;border-radius:50%;width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;margin-left:10px;">٢</span>
                    <span style="color:#8a8898;font-size:14px;">ولّد روابط OTP لعملائك مباشرةً من لوحة التحكم</span>
                  </td></tr>
                  <tr><td>
                    <span style="background:rgba(245,159,11,0.12);border:1.5px solid rgba(245,159,11,0.3);color:#f59f0b;border-radius:50%;width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;margin-left:10px;">٣</span>
                    <span style="color:#8a8898;font-size:14px;">سجّل الدخول وابدأ استخدام لوحة التحكم</span>
                  </td></tr>
                </table>

                <!-- CTA -->
                <div style="text-align:center;margin-top:32px;">
                  <a href="https://mr10x.co/index.html" style="display:inline-block;background:#f59f0b;color:#0e0e12;font-weight:800;font-size:15px;padding:14px 32px;border-radius:12px;text-decoration:none;">
                    الذهاب لصفحة تسجيل الدخول
                  </a>
                </div>
              </td></tr>
              <!-- Footer -->
              <tr><td style="padding:20px 32px;text-align:center;border-top:1px solid rgba(255,255,255,0.07);">
                <p style="color:#8a8898;font-size:12px;margin:0;">
                  بحاجة لمساعدة؟
                  <a href="https://wa.me/966580198626" style="color:#f59f0b;text-decoration:none;font-weight:700;">تواصل معنا عبر واتساب</a>
                </p>
                <p style="color:#8a8898;font-size:11px;margin:8px 0 0;">© ${new Date().getFullYear()} Mr10x — جميع الحقوق محفوظة</p>
              </td></tr>
            </table>
          </td></tr>
        </table>
      </body>
      </html>
    `
  }).catch(err => console.error('Welcome email failed:', err));

  // Return a session token so the dashboard works right after verification
  res.json({ token: createSellerSession(sellerId), name: record.name });
});

// POST /api/resend-verify — resend the verification code for a pending signup
app.post('/api/resend-verify', async (req, res) => {
  const verifyId = str(req.body?.verifyId, 64);
  if (!verifyId) return res.status(400).json({ error: 'Missing verifyId' });
  // rate limit — 5 resends per 15 minutes per IP
  const ip = req.ip;
  if (!rateLimit(`resend:${ip}`, 5, 15 * 60_000)) {
    return res.status(429).json({ error: 'طلبات كثيرة. انتظر قليلاً قبل إعادة المحاولة.' });
  }
  const record = db.prepare('SELECT * FROM email_verifications WHERE id = ?').get(verifyId);
  if (!record) return res.status(404).json({ error: 'انتهت صلاحية الطلب. أعد التسجيل.' });
  if (record.used) return res.status(400).json({ error: 'تم تأكيد هذا الحساب مسبقاً.' });
  if (record.expires_at < Math.floor(Date.now() / 1000)) return res.status(400).json({ error: 'انتهت صلاحية الكود، أعد التسجيل' });
  // H-06: at most 3 resends per signup, and the original 15-minute window is NOT extended
  if ((record.resend_count || 0) >= 3) return res.status(429).json({ error: 'تجاوزت عدد مرات إعادة الإرسال. أعد التسجيل من جديد.' });
  db.prepare('UPDATE email_verifications SET resend_count = COALESCE(resend_count, 0) + 1 WHERE id = ?').run(verifyId);
  try {
    const mailTimeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Email send timed out after 15s')), 15_000)
    );
    await Promise.race([sendVerificationEmail(record.email, record.name, record.code), mailTimeout]);
  } catch (e) {
    console.error('[MAIL ERROR] resend:', e.message);
    return res.status(500).json({ error: 'فشل إرسال البريد. حاول مرة أخرى.' });
  }
  res.json({ ok: true });
});

// POST /api/login (F-03: return api_token; F-05: salt-aware hash check)
app.post('/api/login', (req, res) => {
  // X-02: rate limit — 10 attempts per 15 minutes per IP to prevent brute-force
  const ip = req.ip;
  if (!rateLimit(`login:${ip}`, 10, 15 * 60_000)) {
    return res.status(429).json({ error: 'محاولات دخول كثيرة. انتظر قليلاً ثم حاول مرة أخرى.' });
  }

  const email = str(req.body?.email, 254), password = str(req.body?.password, 256);
  if (!email || !password) return res.status(401).json({ error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة' });
  const seller = db.prepare('SELECT * FROM sellers WHERE email = ?').get(email.toLowerCase());

  if (!seller) return res.status(401).json({ error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة' });

  // F-04: try PBKDF2 hash first (new accounts and already-migrated accounts)
  let expectedHash = hashPw(password, seller.salt || null);
  let needsMigration = false;

  if (!safeCompare(expectedHash, seller.password)) {
    if (seller.salt) {
      // Try legacy SHA-256+salt for accounts that existed before the F-04 fix
      const legacyHash = hashPwLegacy(password, seller.salt);
      if (!safeCompare(legacyHash, seller.password)) {
        return res.status(401).json({ error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة' });
      }
      // Legacy hash matched — will re-hash with PBKDF2 below
      needsMigration = true;
    } else {
      return res.status(401).json({ error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة' });
    }
  }

  if (seller.status === 'pending')
    return res.status(403).json({ error: 'pending', message: 'حسابك قيد المراجعة، سنتواصل معك على الواتساب قريباً.' });

  if (seller.status === 'rejected')
    return res.status(403).json({ error: 'rejected', message: 'تم رفض حسابك. تواصل مع الدعم للمزيد من المعلومات.' });

  // Lazily migrate: no-salt accounts and legacy SHA-256+salt accounts → PBKDF2
  if (!seller.salt || needsMigration) {
    const newSalt = generateSalt();
    const newHash = hashPw(password, newSalt);
    db.prepare('UPDATE sellers SET password = ?, salt = ? WHERE id = ?').run(newHash, newSalt, seller.id);
  }

  // H-02: a fresh session per login (expires in 30 days, renewed on use)
  res.json({
    token: createSellerSession(seller.id),
    name: seller.name,
    subscription_expires_at: seller.subscription_expires_at || null,
    plan_type: seller.plan_type || 'plan2'
  });
});

// POST /api/forgot-password — طلب إعادة تعيين كلمة المرور (F-11, F-13)
app.post('/api/forgot-password', async (req, res) => {
  const email = str(req.body?.email, 254);
  if (!email) return res.status(400).json({ error: 'أدخل البريد الإلكتروني' });

  // F-13: rate limit by IP — 5 requests per 10 minutes; H-06: and 3 per address per hour
  // N-02: use req.ip (trust proxy=1 set above) instead of parsing X-Forwarded-For manually
  const ip = req.ip;
  if (!rateLimit(`fp:${ip}`, 5, 10 * 60_000) || !rateLimit(`fp-email:${email.toLowerCase()}`, 3, 60 * 60_000)) {
    return res.status(429).json({ error: 'طلبات كثيرة. انتظر قليلاً ثم حاول مرة أخرى.' });
  }

  const seller = db.prepare('SELECT * FROM sellers WHERE email = ?').get(email.toLowerCase());
  // F-11: always return ok; never log email not-found
  if (!seller) return res.json({ ok: true });

  const rawToken = randomBytes(32).toString('hex');
  // F-06: store SHA-256 hash of token in DB — raw token only travels in the email link
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  const expiresAt = Math.floor(Date.now() / 1000) + 60 * 30; // 30 دقيقة

  db.prepare('INSERT INTO password_resets (id, email, token, expires_at) VALUES (?, ?, ?, ?)')
    .run(randomUUID(), seller.email, tokenHash, expiresAt);

  // F-12: BASE_URL is mandatory — set it in Railway environment variables
  const BASE_URL = process.env.BASE_URL;
  if (!BASE_URL) {
    console.error('[forgot-password] BASE_URL env var not set — reset link cannot be generated');
    return res.json({ ok: true }); // don't expose config error to client
  }
  const resetLink = `${BASE_URL}/reset-password.html?token=${rawToken}`;

  try {
    // N-06: escape seller.name before inserting into HTML
    const safeSellerName = escapeHtml(seller.name);
    await sendEmail({
      to: seller.email,
      subject: 'إعادة تعيين كلمة المرور — Mr10x',
      html: `
        <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 480px; margin: auto; background:#0f0f1a; color:#e2e8f0; padding:32px; border-radius:12px;">
          <h2 style="color:#a855f7; margin-bottom:8px;">Mr10x</h2>
          <p>مرحباً ${safeSellerName}،</p>
          <p>طلبت إعادة تعيين كلمة مرورك. اضغط الزر أدناه:</p>
          <a href="${resetLink}" style="display:inline-block;margin:20px 0;padding:14px 28px;background:#7c3aed;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold;">إعادة تعيين كلمة المرور</a>
          <p style="color:#94a3b8;font-size:13px;">الرابط صالح لمدة 30 دقيقة فقط. إذا لم تطلب هذا، تجاهل الرسالة.</p>
        </div>
      `
    });
  } catch (mailErr) {
    console.error(`[forgot-password] mail error:`, mailErr.message);
  }

  res.json({ ok: true });
});

// POST /api/reset-password — تعيين كلمة مرور جديدة (F-05: salt-aware)
app.post('/api/reset-password', (req, res) => {
  const token = str(req.body?.token, 128), password = str(req.body?.password, 256);
  if (!token || !password) return res.status(400).json({ error: 'Missing fields' });
  if (password.length < 6) return res.status(400).json({ error: 'كلمة المرور يجب أن تكون 6 أحرف على الأقل' });

  // F-06: hash the incoming raw token before comparing against stored hash
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const record = db.prepare('SELECT * FROM password_resets WHERE token = ? AND used = 0 AND expires_at > ?')
    .get(tokenHash, Math.floor(Date.now() / 1000));

  if (!record) return res.status(400).json({ error: 'الرابط غير صالح أو منتهي الصلاحية' });

  const newSalt = generateSalt();
  const newHash = hashPw(password, newSalt);
  db.prepare('UPDATE sellers SET password = ?, salt = ? WHERE email = ?')
    .run(newHash, newSalt, record.email);
  db.prepare('UPDATE password_resets SET used = 1 WHERE token = ?')
    .run(tokenHash);
  // H-02: a password reset ends every existing session for the account
  const owner = db.prepare('SELECT id FROM sellers WHERE email = ?').get(record.email);
  if (owner) revokeAllSessions(owner.id);

  res.json({ ok: true });
});

// POST /api/logout — end the current session (H-02)
app.post('/api/logout', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sessionToken);
  res.json({ ok: true });
});

// GET /api/me — بيانات الحساب الحالي
app.get('/api/me', authMiddleware, (req, res) => {
  const seller = db.prepare('SELECT id, name, email, phone, status, created_at, subscription_expires_at, plan_type, support_phone FROM sellers WHERE id = ?').get(req.seller.id);
  // احسب الأيام المتبقية من subscription_expires_at وأضفها للاستجابة
  // null = اشتراك غير محدود (لا تاريخ انتهاء)، 0 = منتهي
  const now = Math.floor(Date.now() / 1000);
  let subscription_days_left;
  if (!seller.subscription_expires_at) {
    subscription_days_left = null; // غير محدود
  } else if (seller.subscription_expires_at > now) {
    subscription_days_left = Math.ceil((seller.subscription_expires_at - now) / 86400);
  } else {
    subscription_days_left = 0; // منتهي
  }
  // احسب أيام الفترة المجانية المتبقية (14 يوماً من تاريخ الإنشاء)
  // يظهر فقط عندما لا يوجد اشتراك مدفوع (subscription_expires_at = null)
  const TRIAL_DAYS = 7;
  const TRIAL_LINK_LIMIT = 50;
  let free_trial_days_left = null;
  let trial_links_left = null, trial_links_used = null;
  if (!seller.subscription_expires_at && seller.created_at) {
    const trialEnd = seller.created_at + (TRIAL_DAYS * 86400);
    free_trial_days_left = Math.max(0, Math.ceil((trialEnd - now) / 86400));
    trial_links_used = (db.prepare('SELECT trial_links_created as n FROM sellers WHERE id = ?').get(seller.id) || {}).n || 0;
    trial_links_left = Math.max(0, TRIAL_LINK_LIMIT - trial_links_used);
  }
  res.json({ ...seller, subscription_days_left, free_trial_days_left, trial_links_left, trial_links_used, trial_link_limit: TRIAL_LINK_LIMIT, plan: seller.plan_type });
});

// PUT /api/me/support-phone — the number customers see on the code page ('' removes it)
app.put('/api/me/support-phone', authMiddleware, (req, res) => {
  const raw = String(req.body?.support_phone ?? '').replace(/[\s\-()]/g, '').replace(/^\+/, '').replace(/^00/, '');
  const phone = raw.startsWith('05') && raw.length === 10 ? '966' + raw.slice(1) : raw;
  if (phone && !/^\d{8,15}$/.test(phone)) return res.status(400).json({ error: 'bad_phone', message: 'اكتب رقم صحيح، مثل 9665XXXXXXXX' });
  db.prepare('UPDATE sellers SET support_phone = ? WHERE id = ?').run(phone, req.seller.id);
  res.json({ ok: true, support_phone: phone });
});

// ─── Admin API ────────────────────────────────────────────────────────────────
app.get('/api/admin/sellers', adminMiddleware, (req, res) => {
  const sellers = db.prepare('SELECT id, name, email, phone, status, created_at, subscription_expires_at, plan_type FROM sellers ORDER BY created_at DESC').all();
  res.json(sellers);
});

// Stores whose free trial ended without subscribing, or whose subscription ran out — for follow-up on WhatsApp
app.get('/api/admin/churned', adminMiddleware, (req, res) => {
  const now = Math.floor(Date.now() / 1000);
  const rows = db.prepare(`
    SELECT s.id, s.name, s.email, s.phone, s.plan_type, s.created_at, s.subscription_expires_at,
           (SELECT COUNT(*) FROM mailboxes m WHERE m.seller_id = s.id) AS mailboxes,
           (SELECT COUNT(*) FROM slots sl WHERE sl.seller_id = s.id) AS links
    FROM sellers s
    WHERE s.status = 'active' AND (
      (s.subscription_expires_at IS NULL AND s.created_at + 7 * 86400 < ?) OR
      (s.subscription_expires_at IS NOT NULL AND s.subscription_expires_at < ?))`).all(now, now);
  res.json(rows.map(r => ({
    ...r,
    kind: r.subscription_expires_at ? 'paid' : 'trial',
    ended_at: r.subscription_expires_at || r.created_at + 7 * 86400,
  })).sort((a, b) => b.ended_at - a.ended_at));
});

app.patch('/api/admin/sellers/:id/approve', adminMiddleware, (req, res) => {
  db.prepare('UPDATE sellers SET status = ? WHERE id = ?').run('active', req.params.id);
  res.json({ ok: true });
});

app.patch('/api/admin/sellers/:id/reject', adminMiddleware, (req, res) => {
  db.prepare('UPDATE sellers SET status = ? WHERE id = ?').run('rejected', req.params.id);
  res.json({ ok: true });
});

app.delete('/api/admin/sellers/:id', adminMiddleware, (req, res) => {
  db.prepare('DELETE FROM sellers WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

app.patch('/api/admin/sellers/:id/subscription', adminMiddleware, (req, res) => {
  const expires_at = str(req.body?.expires_at, 64);
  let ts = null;
  if (expires_at) {
    const parsed = new Date(expires_at).getTime();
    // B-04: reject invalid/NaN dates instead of silently storing NULL
    if (isNaN(parsed)) return res.status(400).json({ error: 'expires_at تاريخ غير صالح' });
    ts = Math.floor(parsed / 1000);
  }
  db.prepare('UPDATE sellers SET subscription_expires_at = ? WHERE id = ?').run(ts, req.params.id);
  res.json({ ok: true });
});

// Add (or take away) days from a seller's subscription. Extends from the current end date,
// or from today when the subscription is empty or already over.
app.patch('/api/admin/sellers/:id/add-days', adminMiddleware, (req, res) => {
  const days = Number((req.body || {}).days);
  if (!Number.isInteger(days) || days === 0 || days < -3650 || days > 3650)
    return res.status(400).json({ error: 'عدد الأيام يجب أن يكون رقماً صحيحاً بين -3650 و 3650' });
  const row = db.prepare('SELECT subscription_expires_at FROM sellers WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'المتجر غير موجود' });
  const now = Math.floor(Date.now() / 1000);
  const base = Math.max(now, row.subscription_expires_at || 0);
  const next = Math.max(now, base + days * 86400);
  db.prepare('UPDATE sellers SET subscription_expires_at = ? WHERE id = ?').run(next, req.params.id);
  res.json({ ok: true, subscription_expires_at: next, days_left: Math.ceil((next - now) / 86400) });
});

app.patch('/api/admin/sellers/:id/plan', adminMiddleware, (req, res) => {
  const plan_type = str(req.body?.plan_type, 16);
  if (!['plan1', 'plan2', 'plan3'].includes(plan_type))
    return res.status(400).json({ error: 'plan_type يجب أن يكون plan1 أو plan2 أو plan3' });
  db.prepare('UPDATE sellers SET plan_type = ? WHERE id = ?').run(plan_type, req.params.id);
  res.json({ ok: true });
});

// L-01: the temporary /api/admin/debug/otp route (exposed live signup codes) was removed.

// ─── QA status ─────────────────────────────────────────────────────────────────
// The QA runner posts its latest result here; a monitor reads it back through a
// secret, read-only URL (QA_STATUS_KEY). Contains check names/results only — no user data.
db.exec(`CREATE TABLE IF NOT EXISTS qa_report (id INTEGER PRIMARY KEY CHECK (id = 1), ts INTEGER NOT NULL, json TEXT NOT NULL)`);
app.post('/api/admin/qa-report', adminMiddleware, (req, res) => {
  const body = JSON.stringify(req.body || {});
  if (body.length > 60_000) return res.status(413).json({ error: 'report too large' });
  db.prepare(`INSERT INTO qa_report (id, ts, json) VALUES (1, ?, ?)
              ON CONFLICT(id) DO UPDATE SET ts = excluded.ts, json = excluded.json`)
    .run(Math.floor(Date.now() / 1000), body);
  res.json({ ok: true });
});
app.get('/api/version', (req, res) => res.json({ commit: (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7) }));
app.get('/api/qa/status/:key', (req, res) => {
  const key = (process.env.QA_STATUS_KEY || '').trim();
  // L-04: constant-time comparison
  if (!key || !safeCompare(str(req.params.key, 256), key)) return res.status(404).json({ error: 'Not found' });
  const row = db.prepare('SELECT ts, json FROM qa_report WHERE id = 1').get();
  res.json({
    deployed_commit: (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7),
    server_time: new Date().toISOString(),
    report_time: row ? new Date(row.ts * 1000).toISOString() : null,
    report_age_minutes: row ? Math.round((Date.now() / 1000 - row.ts) / 60) : null,
    report: row ? JSON.parse(row.json) : null,
  });
});

app.get('/api/admin/stats', adminMiddleware, (req, res) => {
  const totalSellers     = db.prepare("SELECT COUNT(*) as n FROM sellers").get().n;
  const activeSellers    = db.prepare("SELECT COUNT(*) as n FROM sellers WHERE status = 'active'").get().n;
  const pendingSellers   = db.prepare("SELECT COUNT(*) as n FROM sellers WHERE status = 'pending'").get().n;
  const totalMailboxes   = db.prepare("SELECT COUNT(*) as n FROM mailboxes").get().n;
  const totalSlots       = db.prepare("SELECT COUNT(*) as n FROM slots").get().n;
  const totalCodes       = db.prepare("SELECT COUNT(*) as n FROM codes").get().n;
  const codesViewed      = db.prepare("SELECT COUNT(*) as n FROM codes WHERE viewed = 1").get().n;
  const now              = Math.floor(Date.now() / 1000);
  const activeSubs       = db.prepare("SELECT COUNT(*) as n FROM sellers WHERE subscription_expires_at IS NOT NULL AND subscription_expires_at > ?").get(now).n;
  const applePayRevenue  = db.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM tap_payments").get().total;
  res.json({ totalSellers, activeSellers, pendingSellers, totalMailboxes, totalSlots, totalCodes, codesViewed, activeSubs, applePayRevenue });
});

// ─── Mailboxes ─────────────────────────────────────────────────────────────────
// ─── Gmail OAuth Routes ────────────────────────────────────────────────────────

// Start OAuth — requires seller Bearer auth
// Returns JSON { url } so the frontend JS can do window.location.href = url
app.get('/api/auth/gmail/start', authMiddleware, (req, res) => {
  if (!gmailEnabled()) return res.status(503).json({ error: 'Gmail OAuth not configured' });
  const mailbox_id = str(req.query.mailbox_id, 64);
  if (!mailbox_id) return res.status(400).json({ error: 'mailbox_id required' });

  const mailbox = db.prepare('SELECT id FROM mailboxes WHERE id = ? AND seller_id = ?')
    .get(mailbox_id, req.seller.id);
  if (!mailbox) return res.status(404).json({ error: 'Mailbox not found' });

  const state = makeOAuthState(mailbox_id, req.seller.id);
  res.json({ url: getAuthUrl(state) });
});

// OAuth callback — from Google, no Bearer auth
app.get('/api/auth/gmail/callback', async (req, res) => {
  if (!gmailEnabled()) return res.status(503).send('Gmail OAuth not configured');
  const code = str(req.query.code, 2048), state = str(req.query.state, 2048), error = str(req.query.error, 200);

  if (error) {
    return res.redirect(`/index.html?gmail_error=${encodeURIComponent(error)}`);
  }
  if (!code || !state) {
    return res.redirect('/index.html?gmail_error=missing_params');
  }

  const parsed = parseOAuthState(state);
  if (!parsed) {
    return res.redirect('/index.html?gmail_error=invalid_state');
  }

  const { mailboxId, sellerId } = parsed;

  // Verify mailbox still belongs to this seller
  const mailbox = db.prepare('SELECT id, email FROM mailboxes WHERE id = ? AND seller_id = ?')
    .get(mailboxId, sellerId);
  if (!mailbox) {
    return res.redirect('/?gmail_error=mailbox_not_found');
  }

  try {
    const tokens = await exchangeCode(code);
    const now = Math.floor(Date.now() / 1000);
    const expiry = now + (tokens.expires_in || 3600);

    // Get the connected Gmail address
    let gmailEmail = null;
    try { gmailEmail = await getGmailAddress(tokens.access_token); } catch {}

    db.prepare(`
      UPDATE mailboxes
      SET gmail_refresh_token = ?, gmail_access_token = ?, gmail_token_expiry = ?,
          gmail_email = ?, gmail_last_sync_ts = ?, status = 'active', last_error = NULL
      WHERE id = ?
    `).run(
      encryptPassword(tokens.refresh_token), // H-03: encrypted at rest, like Outlook
      tokens.access_token,
      expiry,
      gmailEmail || mailbox.email,
      now,
      mailboxId
    );

    // Redirect back to the seller dashboard
    res.redirect('/index.html?gmail_connected=1');
  } catch (err) {
    console.error('[Gmail OAuth] callback error:', err.message);
    res.redirect(`/index.html?gmail_error=${encodeURIComponent('فشل الاتصال بـ Gmail')}`);
  }
});

// ─── Outlook (Microsoft OAuth) ────────────────────────────────────────────────
app.get('/api/auth/outlook/start', authMiddleware, (req, res) => {
  if (!outlookEnabled()) return res.status(503).json({ error: 'outlook_not_configured' });
  const mailbox = db.prepare('SELECT id, email FROM mailboxes WHERE id = ? AND seller_id = ?').get(str(req.query.mailbox_id, 64), req.seller.id);
  if (!mailbox) return res.status(404).json({ error: 'not_found' });
  res.json({ url: getOutlookAuthUrl(makeOAuthState(mailbox.id, req.seller.id), mailbox.email) });
});

app.get('/api/auth/outlook/callback', async (req, res) => {
  const fail = (m) => res.redirect('/index.html?outlook_error=' + encodeURIComponent(m));
  if (!outlookEnabled()) return fail('الخدمة غير مفعّلة');
  const code = str(req.query.code, 2048), state = str(req.query.state, 2048), error = str(req.query.error, 200);
  if (error) return fail(error === 'access_denied' ? 'ألغيت الموافقة' : 'رفضت مايكروسوفت الطلب');
  const parsed = code && state ? parseOAuthState(String(state)) : null;
  if (!parsed) return fail('انتهت صلاحية الطلب، حاول مرة أخرى');
  const mailbox = db.prepare('SELECT id, email FROM mailboxes WHERE id = ? AND seller_id = ?').get(parsed.mailboxId, parsed.sellerId);
  if (!mailbox) return fail('الصندوق غير موجود');
  try {
    const tokens = await exchangeOutlookCode(String(code));
    if (!tokens.refresh_token) return fail('لم تمنح مايكروسوفت صلاحية الاتصال الدائم');
    let addr = null;
    try { addr = await getOutlookAddress(tokens.access_token); } catch {}
    // The seller must sign in with the same address as the mailbox they are connecting
    if (addr && addr !== String(mailbox.email).toLowerCase()) return fail('سجّلت دخول بحساب مختلف عن بريد الصندوق (' + addr + ')');
    storeOutlookTokens(db, mailbox.id, tokens, addr);
    res.redirect('/index.html?outlook_connected=1');
  } catch (err) {
    console.error('[Outlook OAuth] callback error:', String(err.message || err).slice(0, 160));
    fail('فشل الاتصال بـ Outlook');
  }
});

app.post('/api/mailboxes/:id/outlook-disconnect', authMiddleware, (req, res) => {
  const r = db.prepare(`UPDATE mailboxes SET ms_refresh_token = NULL, ms_access_token = NULL, ms_token_expiry = NULL, ms_email = NULL, last_error = NULL, status = 'active'
                        WHERE id = ? AND seller_id = ?`).run(req.params.id, req.seller.id);
  if (!r.changes) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});

// Disconnect Gmail from a mailbox
app.post('/api/mailboxes/:id/gmail-disconnect', authMiddleware, (req, res) => {
  const mailbox = db.prepare('SELECT id FROM mailboxes WHERE id = ? AND seller_id = ?')
    .get(req.params.id, req.seller.id);
  if (!mailbox) return res.status(404).json({ error: 'Mailbox not found' });

  db.prepare(`
    UPDATE mailboxes
    SET gmail_refresh_token = NULL, gmail_access_token = NULL,
        gmail_token_expiry = NULL, gmail_email = NULL, gmail_last_sync_ts = NULL,
        status = 'active'
    WHERE id = ?
  `).run(req.params.id);

  res.json({ ok: true });
});

// ─── Mailboxes ─────────────────────────────────────────────────────────────────

app.get('/api/mailboxes', authMiddleware, (req, res) => {
  const rows = db.prepare(`
    SELECT id, email, label, status, last_sync, last_error, webhook_token, provider,
           gmail_email,
           CASE WHEN gmail_refresh_token IS NOT NULL THEN 1 ELSE 0 END as gmail_connected,
           CASE WHEN password LIKE '${IMAP_MARK}%' THEN 1 ELSE 0 END as imap_connected,
           CASE WHEN ms_refresh_token IS NOT NULL THEN 1 ELSE 0 END as ms_connected,
           temp_service,
           CASE WHEN totp_secret IS NOT NULL THEN 1 ELSE 0 END as totp_connected
    FROM mailboxes WHERE seller_id = ?
  `).all(req.seller.id);
  res.json(rows);
});

// إضافة صندوق جديد — webhook فقط، لا كلمة مرور
app.post('/api/mailboxes', authMiddleware, (req, res) => {
  const label = str(req.body?.label, 100);
  const wantsOwn = req.body?.provider === 'ownmail';
  if (wantsOwn && !ownMailReady()) return res.status(503).json({ error: 'خدمة «إيميل Mr10x» غير مفعّلة حالياً.' });
  // «إيميل Mr10x»: نحن نختار العنوان — ما يُقبل عنوان من المتجر
  const email = wantsOwn ? newOwnMailAddress(db) : str(req.body?.email, 254).trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'البريد الإلكتروني مطلوب' });
  if (!wantsOwn && isOwnMailAddress(email)) return res.status(400).json({ error: 'هذا عنوان «إيميل Mr10x». اختر «إيميل Mr10x» وبنسوي لك عنوان جديد.' });
  const provider = req.body?.provider === 'outlook' ? 'outlook' : req.body?.provider === 'gmail' ? 'gmail' : req.body?.provider === 'other' ? 'other' : req.body?.provider === 'tempmail' ? 'tempmail' : req.body?.provider === 'totp' ? 'totp' : wantsOwn ? 'ownmail' : null;
  // نوع البريد لازم يطابق الإيميل: gmail.com عند قوقل (ما ينفع كـ Outlook) و outlook/hotmail/live/msn عند مايكروسوفت
  if (provider === 'outlook' && /@(gmail|googlemail)\.com$/i.test(email))
    return res.status(400).json({ error: 'هذا إيميل قوقل (Gmail). اختر «قوقل» بدل مايكروسوفت.' });
  if (provider === 'gmail' && /@(outlook|hotmail|live|msn)\.[a-z.]+$/i.test(email))
    return res.status(400).json({ error: 'هذا إيميل مايكروسوفت (Outlook). اختر «مايكروسوفت» بدل قوقل.' });
  // «إيميل آخر» (Yahoo، iCloud، دومين خاص…): إيميلات قوقل ومايكروسوفت لها خياراتها
  if (provider === 'other' && /@(gmail|googlemail)\.com$/i.test(email))
    return res.status(400).json({ error: 'هذا إيميل قوقل (Gmail). اختر «قوقل» بدل «إيميل آخر».' });
  if (provider === 'other' && /@(outlook|hotmail|live|msn)\.[a-z.]+$/i.test(email))
    return res.status(400).json({ error: 'هذا إيميل مايكروسوفت (Outlook). اختر «مايكروسوفت» بدل «إيميل آخر».' });
  if (provider === 'tempmail' && /@(gmail|googlemail|outlook|hotmail|live|msn)\.[a-z.]+$/i.test(email))
    return res.status(400).json({ error: 'هذا مو تيمب ميل. اختر قوقل أو مايكروسوفت.' });
  if (provider === 'tempmail' && !isValidTempEmail(email))
    return res.status(400).json({ error: 'إيميل التيمب ميل غير صحيح.' });
  const mailboxCount = db.prepare('SELECT COUNT(*) as cnt FROM mailboxes WHERE seller_id = ?').get(req.seller.id);
  if (mailboxCount.cnt >= 500) return res.status(400).json({ error: 'تعذّر إضافة صندوق البريد، يرجى التواصل مع الدعم.' });
  // Plan 1 (30 SAR): one mailbox only (one app, e.g. Netflix) with up to 3 links inside it
  const sellerPlanType = db.prepare('SELECT plan_type FROM sellers WHERE id = ?').get(req.seller.id)?.plan_type || 'plan2';
  if (sellerPlanType === 'plan1' && mailboxCount.cnt >= 1)
    return res.status(403).json({ error: 'باقتك الأساسية تسمح بصندوق واحد فقط (تطبيق واحد) وفيه 3 روابط. رقِّ باقتك لإضافة صناديق أكثر.', code: 'plan_limit' });
  const id = randomUUID();
  const webhookToken = randomUUID();
  db.prepare(`INSERT INTO mailboxes (id, seller_id, email, imap_host, imap_port, password, label, status, webhook_token, provider)
    VALUES (?, ?, ?, '', 993, '', ?, 'active', ?, ?)`)
    .run(id, req.seller.id, email.toLowerCase().trim(), label || '', webhookToken, provider);
  res.json({ id, email, label: label || '', status: 'active', webhook_token: webhookToken });
});

// ربط الصندوق بـ «كلمة مرور التطبيق» (IMAP) — بديل لا يحتاج موافقة Google
app.post('/api/mailboxes/:id/imap-connect', authMiddleware, async (req, res) => {
  if (!rateLimit(`imap-connect:${req.seller.id}`, 8, 15 * 60_000)) {
    return res.status(429).json({ error: 'rate_limited', message: 'محاولات كثيرة. انتظر قليلاً ثم حاول مرة أخرى.' });
  }
  const mailbox = db.prepare('SELECT * FROM mailboxes WHERE id = ? AND seller_id = ?').get(req.params.id, req.seller.id);
  if (!mailbox) return res.status(404).json({ error: 'not_found' });
  if (mailbox.gmail_refresh_token) return res.status(400).json({ error: 'gmail_connected', message: 'الصندوق مربوط بـ Gmail. اقطع الاتصال أولاً.' });
  if (mailbox.temp_service) return res.status(400).json({ error: 'already_connected', message: 'الصندوق مربوط كتيمب ميل. اقطع الاتصال أولاً.' });
  if (mailbox.totp_secret) return res.status(400).json({ error: 'already_connected', message: 'الصندوق مربوط بتطبيق مصادقة. اقطع الاتصال أولاً.' });
  // Google shows app passwords in groups of four separated by spaces — strip them.
  const pass = String(req.body?.password || '').replace(/\s+/g, '');
  if (pass.length < 8 || pass.length > 128) return res.status(400).json({ error: 'bad_password', message: 'كلمة مرور التطبيق غير صحيحة.' });
  const host = String(req.body?.host || guessHost(mailbox.email)).toLowerCase().trim();
  if (!isSafeImapHost(host)) return res.status(400).json({ error: 'bad_host', message: 'خادم البريد غير مسموح.' });
  try {
    await testImap(mailbox.email, pass, host, 993);
  } catch (err) {
    return res.status(400).json({ error: 'imap_failed', message: friendlyImapError(err) });
  }
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`UPDATE mailboxes SET password = ?, imap_host = ?, imap_port = 993, status = 'active', last_error = NULL, last_sync = ? WHERE id = ?`)
    .run(packPassword(pass), host, now, mailbox.id);
  res.json({ ok: true });
});

app.post('/api/mailboxes/:id/imap-disconnect', authMiddleware, (req, res) => {
  const r = db.prepare(`UPDATE mailboxes SET password = '', imap_host = '', status = 'active', last_error = NULL WHERE id = ? AND seller_id = ? AND password LIKE ?`)
    .run(req.params.id, req.seller.id, IMAP_MARK + '%');
  res.json({ ok: true, changed: r.changes });
});

// ربط «تيمب ميل» — نقرأ الصندوق من الموقع اللي أعطى العنوان (tempmail.js)
app.get('/api/tempmail/services', authMiddleware, (req, res) => {
  res.json(Object.entries(TEMP_SERVICES).map(([id, s]) => ({ id, label: s.label, secret: s.secret, available: tempServiceAvailable(id) })));
});

app.post('/api/mailboxes/:id/tempmail-connect', authMiddleware, async (req, res) => {
  if (!rateLimit(`temp-connect:${req.seller.id}`, 8, 15 * 60_000)) {
    return res.status(429).json({ error: 'rate_limited', message: 'محاولات كثيرة. انتظر قليلاً ثم حاول مرة أخرى.' });
  }
  const mailbox = db.prepare('SELECT * FROM mailboxes WHERE id = ? AND seller_id = ?').get(req.params.id, req.seller.id);
  if (!mailbox) return res.status(404).json({ error: 'not_found' });
  if (mailbox.gmail_refresh_token || mailbox.ms_refresh_token || mailbox.totp_secret || String(mailbox.password || '').startsWith(IMAP_MARK))
    return res.status(400).json({ error: 'already_connected', message: 'الصندوق مربوط بطريقة ثانية. اقطع الاتصال أولاً.' });
  const service = String(req.body?.service || '');
  if (!TEMP_SERVICES[service]) return res.status(400).json({ error: 'bad_service', message: 'اختر موقع التيمب ميل.' });
  if (!tempServiceAvailable(service)) return res.status(503).json({ error: 'unavailable', message: 'هذا الموقع غير متاح حالياً.' });
  const secret = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';
  if (secret.length > 128) return res.status(400).json({ error: 'bad_secret', message: 'كلمة المرور أو الرمز طويل.' });
  if (TEMP_SERVICES[service].secret === 'required' && !secret) return res.status(400).json({ error: 'secret_required', message: 'اكتب كلمة مرور حساب التيمب ميل.' });
  if (!isValidTempEmail(mailbox.email)) return res.status(400).json({ error: 'bad_email', message: 'إيميل الصندوق غير صحيح.' });
  try {
    await baselineTempInbox(db, mailbox.id, service, mailbox.email, secret);
  } catch (err) {
    return res.status(400).json({ error: 'temp_failed', message: friendlyTempError(err) });
  }
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`UPDATE mailboxes SET temp_service = ?, temp_secret = ?, status = 'active', last_error = NULL, last_sync = ? WHERE id = ?`)
    .run(service, secret && TEMP_SERVICES[service].secret !== 'none' ? packTempSecret(secret) : null, now, mailbox.id);
  res.json({ ok: true });
});

app.post('/api/mailboxes/:id/tempmail-disconnect', authMiddleware, (req, res) => {
  const r = db.prepare(`UPDATE mailboxes SET temp_service = NULL, temp_secret = NULL, status = 'active', last_error = NULL WHERE id = ? AND seller_id = ? AND temp_service IS NOT NULL`)
    .run(req.params.id, req.seller.id);
  res.json({ ok: true, changed: r.changes });
});

// ربط «تطبيق مصادقة» (Google Authenticator وغيره) — نحفظ مفتاح الإعداد مشفّراً ونحسب الكود بأنفسنا (totp.js).
// المفتاح لا يرجع أبداً في أي رد: الزبون يشوف الكود فقط.
app.post('/api/mailboxes/:id/totp-connect', authMiddleware, (req, res) => {
  if (!rateLimit(`totp-connect:${req.seller.id}`, 8, 15 * 60_000)) {
    return res.status(429).json({ error: 'rate_limited', message: 'محاولات كثيرة. انتظر قليلاً ثم حاول مرة أخرى.' });
  }
  const mailbox = db.prepare('SELECT * FROM mailboxes WHERE id = ? AND seller_id = ?').get(req.params.id, req.seller.id);
  if (!mailbox) return res.status(404).json({ error: 'not_found' });
  if (mailbox.gmail_refresh_token || mailbox.ms_refresh_token || mailbox.temp_service || String(mailbox.password || '').startsWith(IMAP_MARK))
    return res.status(400).json({ error: 'already_connected', message: 'الصندوق مربوط بطريقة ثانية. اقطع الاتصال أولاً.' });
  const cfg = parseTotpInput(typeof req.body?.secret === 'string' ? req.body.secret : '');
  if (!cfg) return res.status(400).json({ error: 'bad_secret', message: 'مفتاح الإعداد غير صحيح. انسخه كامل من صفحة تفعيل التحقق بخطوتين.' });
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`UPDATE mailboxes SET totp_secret = ?, status = 'active', last_error = NULL, last_sync = ? WHERE id = ?`)
    .run(packTotp(cfg), now, mailbox.id);
  res.json({ ok: true });
});

app.post('/api/mailboxes/:id/totp-disconnect', authMiddleware, (req, res) => {
  const r = db.prepare(`UPDATE mailboxes SET totp_secret = NULL, status = 'active', last_error = NULL WHERE id = ? AND seller_id = ? AND totp_secret IS NOT NULL`)
    .run(req.params.id, req.seller.id);
  res.json({ ok: true, changed: r.changes });
});

// «مساعد الربط» (assistant.js) — للمتجر المسجّل فقط، بحد استخدام
app.get('/api/assistant/config', authMiddleware, (req, res) => {
  res.json({ available: assistantReady(), whatsapp: WHATSAPP });
});
app.post('/api/assistant', authMiddleware, async (req, res) => {
  if (!assistantReady()) return res.status(503).json({ error: 'unavailable', whatsapp: WHATSAPP });
  if (!rateLimit(`assistant:${req.seller.id}`, 30, 60 * 60_000) || !rateLimit('assistant:all', 600, 60 * 60_000))
    return res.status(429).json({ error: 'rate_limited', message: 'سألت كثير الحين. جرّب بعد شوي أو كلمنا واتساب.', whatsapp: WHATSAPP });
  try {
    const reply = await askAssistant(req.body?.messages);
    res.json({ reply });
  } catch (e) {
    if (e.code === 'bad_input') return res.status(400).json({ error: 'bad_input' });
    console.error('[assistant]', e.message);
    res.status(502).json({ error: 'upstream', message: 'المساعد مو متاح الحين. كلمنا واتساب.', whatsapp: WHATSAPP });
  }
});

// «إيميل Mr10x»
app.get('/api/ownmail/config', authMiddleware, (req, res) => {
  res.json({ available: ownMailReady(), domain: ownMailReady() ? ownMailDomain() : '' });
});

// آخر رسايل عنوان «إيميل Mr10x» — للمتجر صاحب الصندوق فقط (مثلاً رابط تأكيد الحساب)
app.get('/api/mailboxes/:id/messages', authMiddleware, (req, res) => {
  const mb = db.prepare("SELECT id FROM mailboxes WHERE id = ? AND seller_id = ? AND provider = 'ownmail'").get(req.params.id, req.seller.id);
  if (!mb) return res.status(404).json({ error: 'not_found' });
  res.json(db.prepare('SELECT from_addr, subject, body, received_at FROM ownmail_messages WHERE mailbox_id = ? ORDER BY received_at DESC, id DESC LIMIT 10').all(mb.id));
});

// يستقبل الإيميل من Cloudflare Email Worker (سر مشترك + المستلم في X-Mail-To)
app.post('/api/ownmail/inbound', (req, res) => {
  if (!rateLimit('ownmail-inbound', 600, 60_000)) return res.status(429).json({ error: 'Too many requests' });
  if (!ownMailReady() || !inboundAuthorized(req.headers.authorization)) return res.status(401).json({ error: 'unauthorized' });
  if (typeof req.body !== 'string' || !req.body) return res.status(400).json({ error: 'empty' });
  const r = deliverOwnMail(db, str(req.headers['x-mail-to'], 254), req.body);
  res.json({ ok: true, delivered: r.delivered });
});

app.delete('/api/mailboxes/:id', authMiddleware, (req, res) => {
  const del = db.prepare('DELETE FROM mailboxes WHERE id = ? AND seller_id = ?').run(req.params.id, req.seller.id);
  if (del.changes) {
    db.prepare('DELETE FROM ownmail_messages WHERE mailbox_id = ?').run(req.params.id);
    // A Salla account that read this mailbox cannot deliver any more: drop it so orders roll over to the next account.
    db.prepare('DELETE FROM salla_accounts WHERE mailbox_id = ? AND seller_id = ?').run(req.params.id, req.seller.id);
    db.prepare('DELETE FROM salla_products WHERE mailbox_id = ? AND seller_id = ?').run(req.params.id, req.seller.id);
  }
  res.json({ ok: true });
});

// ─── Inbound Webhook ───────────────────────────────────────────────────────────
// Gmail / أي خدمة توجيه تُرسل الإيميل الوارد هنا كـ POST
// محتوى الطلب: نص الإيميل (plain-text أو HTML) في body.text / body.html / raw body
app.post('/api/inbound/:token', (req, res) => {
  // B-01: rate-limit inbound webhook to prevent flooding — 60 requests per minute per token
  if (!rateLimit(`inbound:${req.params.token}`, 60, 60_000)) {
    return res.status(429).json({ error: 'Too many requests' });
  }
  const mailbox = db.prepare('SELECT * FROM mailboxes WHERE webhook_token = ?').get(req.params.token);
  if (!mailbox) return res.status(404).json({ error: 'Invalid token' });

  // استخراج نص الإيميل من أي صيغة ترسلها خدمة التوجيه
  let subject = '';
  let body = '';

  const ct = (req.headers['content-type'] || '').toLowerCase();

  if (ct.includes('application/json')) {
    // بعض الخدمات ترسل JSON: { subject, text, html, body, plain, ... }
    const p = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : {};
    subject = str(p.subject || p.Subject, 500);
    body = str(p.text || p.plain || p.body || p.html, 60_000);
  } else {
    // plain text / form-encoded / raw
    body = str(req.body?.text || req.body?.body, 60_000);
    subject = str(req.body?.subject, 500);
  }

  // إذا body فارغ ولكن المحتوى الخام موجود (content-type: text/plain)
  if (!body && typeof req.body === 'string') {
    body = req.body.slice(0, 60_000);
  }

  const code = extractCode(subject, body);

  if (!code) {
    console.log(`[Webhook] no code found in message for mailbox ${mailbox.id}`);
    return res.json({ ok: true, extracted: false });
  }

  // M-04: shared storage — resets attempts only when the code is new for the slot
  const receivedTs = Math.floor(Date.now() / 1000);
  const stored = storeCodeForMailbox(db, mailbox.id, {
    code, subject, from: str(req.body?.from || req.body?.sender, 200), receivedAt: receivedTs, now: receivedTs,
  });
  if (stored) console.log(`[Webhook] new code stored for ${stored} slot(s) of mailbox ${mailbox.id}`);

  // تحديث last_sync
  db.prepare("UPDATE mailboxes SET last_sync = ?, status = 'active', last_error = NULL WHERE id = ?")
    .run(receivedTs, mailbox.id);

  res.json({ ok: true, extracted: true, code });
});

// ─── Lists (groups of links, e.g. "Netflix") ────────────────────────────────
app.get('/api/lists', authMiddleware, (req, res) => {
  res.json(db.prepare(`
    SELECT l.id, l.name, l.created_at,
           (SELECT COUNT(*) FROM slots s WHERE s.list_id = l.id) AS links,
           (SELECT COUNT(*) FROM slots s WHERE s.list_id = l.id AND s.used_at IS NOT NULL) AS used
    FROM lists l WHERE l.seller_id = ? ORDER BY l.created_at ASC, l.rowid ASC`).all(req.seller.id));
});

app.post('/api/lists', authMiddleware, (req, res) => {
  const name = str((req.body || {}).name, 60).trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  const n = db.prepare('SELECT COUNT(*) AS n FROM lists WHERE seller_id = ?').get(req.seller.id).n;
  if (n >= 100) return res.status(403).json({ error: 'list_limit', message: 'وصلت الحد الأقصى للقوائم (100).' });
  const id = randomUUID();
  db.prepare('INSERT INTO lists (id, seller_id, name) VALUES (?, ?, ?)').run(id, req.seller.id, name);
  res.json({ id, name, links: 0, used: 0 });
});

app.patch('/api/lists/:id', authMiddleware, (req, res) => {
  const name = str((req.body || {}).name, 60).trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  const r = db.prepare('UPDATE lists SET name = ? WHERE id = ? AND seller_id = ?').run(name, req.params.id, req.seller.id);
  if (!r.changes) return res.status(404).json({ error: 'List not found' });
  res.json({ ok: true });
});

// Deleting a list never deletes its links — they just become unlisted.
app.delete('/api/lists/:id', authMiddleware, (req, res) => {
  db.prepare('UPDATE slots SET list_id = NULL WHERE list_id = ? AND seller_id = ?').run(req.params.id, req.seller.id);
  db.prepare('DELETE FROM lists WHERE id = ? AND seller_id = ?').run(req.params.id, req.seller.id);
  res.json({ ok: true });
});

// ─── Slots ────────────────────────────────────────────────────────────────────
app.get('/api/slots', authMiddleware, (req, res) => {
  const rows = db.prepare(`
    SELECT s.id, s.label, s.token, s.mailbox_id, s.created_at,
           s.account_email, s.list_id, s.used_at,
           m.email as mailbox_email,
           (SELECT code FROM codes WHERE slot_id = s.id ORDER BY received_at DESC, rowid DESC LIMIT 1) as latest_code
    FROM slots s JOIN mailboxes m ON m.id = s.mailbox_id
    WHERE s.seller_id = ? ORDER BY s.created_at DESC`)
    .all(req.seller.id);
  res.json(rows);
});

// Shared by the dashboard and the Salla app: create up to 10 links in a mailbox the seller owns,
// within the plan / trial limits. Returns { created } or { status, body } on refusal.
function createSlotsFor(sellerRow, { mailbox_id, label, account_email = '', account_password = '', count = 1, list_id = null }) {
  const mailbox = db.prepare('SELECT id FROM mailboxes WHERE id = ? AND seller_id = ?').get(mailbox_id, sellerRow.id);
  if (!mailbox) return { status: 404, body: { error: 'Mailbox not found' } };

  // Free-trial limits: 7 days OR 50 links, whichever comes first — only when no active paid subscription
  const nowSec = Math.floor(Date.now() / 1000);
  const onPaidSub = sellerRow.subscription_expires_at && sellerRow.subscription_expires_at > nowSec;
  // M-02: `count` is clamped to 1..10 and then to whatever the plan / trial still allows
  // (N-08: max 10 per request to limit DoS potential)
  let n = Math.max(1, Math.min(Math.floor(Number(count)) || 1, 10));
  const TRIAL_LINK_LIMIT = 50;
  if (!onPaidSub) {
    const createdAt = sellerRow.created_at || nowSec;
    if (nowSec > createdAt + 7 * 86400)
      return { status: 403, body: { error: 'trial_expired', message: 'انتهت تجربتك المجانية (7 أيام). اشترك للمتابعة.' } };
    const trialUsed = sellerRow.trial_links_created || 0;
    if (trialUsed >= TRIAL_LINK_LIMIT)
      return { status: 403, body: { error: 'trial_limit', message: 'وصلت حد التجربة المجانية (50 رابط). اشترك للمتابعة.' } };
    n = Math.min(n, TRIAL_LINK_LIMIT - trialUsed);
  }

  const seller = db.prepare('SELECT plan_type FROM sellers WHERE id = ?').get(sellerRow.id);
  const planType = seller?.plan_type || 'plan2';
  // Plan 1 (30 SAR): at most PLAN1_LINKS_PER_MAILBOX links in each mailbox; deleting a link frees its place
  if (planType === 'plan1') {
    const inMailbox = db.prepare('SELECT COUNT(*) as n FROM slots WHERE seller_id = ? AND mailbox_id = ?').get(sellerRow.id, mailbox_id).n;
    const left = PLAN1_LINKS_PER_MAILBOX - inMailbox;
    if (left <= 0)
      return { status: 403, body: { error: 'plan_limit', message: `باقتك الأساسية تسمح بـ ${PLAN1_LINKS_PER_MAILBOX} روابط في الصندوق. احذف رابط أو رقِّ باقتك.` } };
    n = Math.min(n, left);
  }

  const created = [];
  // N-01: encrypt account_password before storing
  const encryptedAccountPassword = account_password ? encryptPassword(account_password) : '';
  for (let i = 0; i < n; i++) {
    const id = randomUUID();
    const token = randomBytes(16).toString('hex'); // F-02: cryptographically secure slot token
    db.prepare('INSERT INTO slots (id, seller_id, mailbox_id, label, token, account_email, account_password, account_password_encrypted, list_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, sellerRow.id, mailbox_id, label, token, account_email, encryptedAccountPassword, encryptedAccountPassword ? 1 : 0, list_id);
    created.push({ id, token, label, account_email, list_id });
  }
  if (!onPaidSub) db.prepare('UPDATE sellers SET trial_links_created = trial_links_created + ? WHERE id = ?').run(created.length, sellerRow.id);
  return { created };
}

app.post('/api/slots', authMiddleware, (req, res) => {
  const b = req.body || {};
  const mailbox_id = str(b.mailbox_id, 64), label = str(b.label, 100), account_email = str(b.account_email, 254), account_password = str(b.account_password, 256);
  const count = Number.isFinite(Number(b.count)) ? Number(b.count) : 1;
  const list_id = str(b.list_id, 64) || null;
  if (list_id && !db.prepare('SELECT id FROM lists WHERE id = ? AND seller_id = ?').get(list_id, req.seller.id))
    return res.status(404).json({ error: 'List not found' });
  if (!mailbox_id || !label) return res.status(400).json({ error: 'mailbox_id and label required' });
  const r = createSlotsFor(req.seller, { mailbox_id, label, account_email, account_password, count, list_id });
  if (r.status) return res.status(r.status).json(r.body);
  res.json(r.created);
});

// ── سلة ──────────────────────────────────────────────────────────────────────
initSallaSchema(db);
const SALLA_BASE_URL = process.env.BASE_URL || 'https://mr10x.co';

// What the Salla order handling needs from the app: link creation (with the seller's plan rules) and mail.
function sallaDeps() {
  return {
    baseUrl: SALLA_BASE_URL, sendEmail,
    createSlots: (sellerId, opts) => {
      const seller = db.prepare('SELECT * FROM sellers WHERE id = ?').get(sellerId);
      if (!seller || seller.status !== 'active') return { created: [] };
      const r2 = createSlotsFor(seller, opts);
      if (r2.created) return r2;
      const err = r2.body?.error || '';
      // Only a plan or trial limit is "renew to continue"; a missing mailbox is an account problem.
      return { created: [], blocked: ['trial_limit', 'trial_expired', 'plan_limit'].includes(err) ? err : '', missingMailbox: err === 'Mailbox not found' };
    },
  };
}

app.post('/api/salla/webhook', async (req, res) => {
  if (!rateLimit('salla-webhook', 1200, 60_000)) return res.status(429).json({ error: 'Too many requests' });
  if (!sallaReady() || !verifySallaSignature(req.body, req.headers['x-salla-signature'])) return res.status(401).json({ error: 'unauthorized' });
  let payload;
  try { payload = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).json({ error: 'bad_json' }); }
  // The order is claimed and its links made before the first call to Salla, so answering after 8 s while
  // the notes and e-mails finish in the background is safe: a retry from Salla is seen as a duplicate.
  const work = handleSallaEvent(db, payload, sallaDeps());
  const slow = new Promise(r => setTimeout(() => r({ action: 'accepted' }), SALLA_WEBHOOK_WAIT_MS).unref());
  try {
    const r = await Promise.race([work, slow]);
    res.json({ ok: true, action: r.action });
  } catch (e) {
    console.error('[salla]', e.message);
    res.status(500).json({ error: 'failed' });
  }
  work.catch(e => console.error('[salla] background', e.message));
});
const SALLA_WEBHOOK_WAIT_MS = 8000;

// الدخول من داخل سلة: نتحقق من رمز سلة القصير عند سلة نفسها (سيرفر لسيرفر)، وبعدها نفتح جلسة لحساب المتجر.
// الرمز من المتصفح ما نثق فيه لحاله، ولا ناخذ رقم المتجر من الطلب.
app.post('/api/salla/embedded-login', async (req, res) => {
  if (!rateLimit(`salla-embed:${req.ip}`, 30, 60_000)) return res.status(429).json({ error: 'Too many requests' });
  if (!sallaReady()) return res.status(503).json({ error: 'unavailable' });
  const who = await introspectEmbeddedToken(req.body?.token);
  if (!who) return res.status(401).json({ error: 'invalid_token' });
  const { sellerId } = ensureSallaSeller(db, who.merchant);
  const seller = db.prepare('SELECT name, status FROM sellers WHERE id = ?').get(sellerId);
  if (!seller || seller.status !== 'active') return res.status(403).json({ error: 'account_inactive' });
  res.json({ token: createSellerSession(sellerId), name: seller.name });
});

// منتجات المتجر من سلة، عشان التاجر يختار من قائمة بدل ما يكتب رقم المنتج
app.get('/api/salla/catalog', authMiddleware, async (req, res) => {
  if (!rateLimit(`salla-catalog:${req.seller.id}`, 20, 60_000)) return res.status(429).json({ error: 'rate_limited' });
  const store = db.prepare("SELECT * FROM salla_stores WHERE seller_id = ? AND status = 'installed' LIMIT 1").get(req.seller.id);
  res.json({ products: store ? await listSallaProducts(db, store) : [] });
});

app.get('/api/salla/status', authMiddleware, (req, res) => {
  const stores = db.prepare("SELECT merchant_id, store_name, status FROM salla_stores WHERE seller_id = ?").all(req.seller.id);
  const products = db.prepare(`SELECT id, salla_product_id, mailbox_id, label, account_email, capacity, used, position
    FROM salla_accounts WHERE seller_id = ? ORDER BY salla_product_id, position, created_at`).all(req.seller.id);
  res.json({ available: sallaReady(), stores, products });
});

app.post('/api/salla/connect-code', authMiddleware, (req, res) => {
  if (!rateLimit(`salla-code:${req.seller.id}`, 10, 60 * 60_000)) return res.status(429).json({ error: 'rate_limited' });
  res.json(newConnectCode(db, req.seller.id));
});

app.post('/api/salla/products', authMiddleware, async (req, res) => {
  const b = req.body || {};
  const salla_product_id = str(b.salla_product_id, 32).trim(), mailbox_id = str(b.mailbox_id, 64);
  if (!/^\d{1,20}$/.test(salla_product_id)) return res.status(400).json({ error: 'bad_product', message: 'رقم المنتج في سلة لازم يكون أرقام بس.' });
  if (!db.prepare('SELECT id FROM mailboxes WHERE id = ? AND seller_id = ?').get(mailbox_id, req.seller.id)) return res.status(404).json({ error: 'Mailbox not found' });
  const pass = str(b.account_password, 256);
  if (!str(b.account_email, 254).trim() || !pass.trim()) return res.status(400).json({ error: 'missing', message: 'اكتب إيميل الحساب وباسورده.' });
  const capacity = Math.max(0, Math.min(100000, Math.floor(Number(b.capacity) || 0)));
  // A new account goes after the product's existing ones: it takes over when they are full.
  const position = (db.prepare('SELECT MAX(position) p FROM salla_accounts WHERE seller_id = ? AND salla_product_id = ?').get(req.seller.id, salla_product_id).p ?? -1) + 1;
  const count = db.prepare('SELECT COUNT(*) n FROM salla_accounts WHERE seller_id = ? AND salla_product_id = ?').get(req.seller.id, salla_product_id).n;
  if (count >= 50) return res.status(400).json({ error: 'too_many', message: 'وصلت 50 حساب لهذا المنتج.' });
  db.prepare(`INSERT INTO salla_accounts (id, seller_id, salla_product_id, mailbox_id, label, account_email, account_password, capacity, position)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), req.seller.id, salla_product_id, mailbox_id, str(b.label, 100), str(b.account_email, 254).trim(), encryptPassword(pass), capacity, position);
  // Customers who paid while this product's accounts were full get their links now.
  let pending = { served: 0, still: 0 };
  try { pending = await fulfilPendingSalla(db, req.seller.id, salla_product_id, sallaDeps()); }
  catch (e) { console.error('[salla] pending', e.message); }
  res.json({ ok: true, pending_served: pending.served, pending_left: pending.still });
});

app.delete('/api/salla/products/:id', authMiddleware, (req, res) => {
  const r = db.prepare('DELETE FROM salla_accounts WHERE id = ? AND seller_id = ?').run(req.params.id, req.seller.id);
  db.prepare('DELETE FROM salla_products WHERE id = ? AND seller_id = ?').run(req.params.id, req.seller.id);
  res.json({ ok: true, changed: r.changes });
});

app.patch('/api/slots/:id', authMiddleware, (req, res) => {
  const b = req.body || {};
  const account_email = strOpt(b.account_email, 254), account_password = strOpt(b.account_password, 256), label = strOpt(b.label, 100);
  const slot = db.prepare('SELECT id FROM slots WHERE id = ? AND seller_id = ?').get(req.params.id, req.seller.id);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  if (account_email !== undefined)
    db.prepare('UPDATE slots SET account_email = ? WHERE id = ?').run(account_email, req.params.id);
  if (account_password !== undefined) {
    // N-01: encrypt before storing
    const enc = account_password ? encryptPassword(account_password) : '';
    db.prepare('UPDATE slots SET account_password = ?, account_password_encrypted = ? WHERE id = ?')
      .run(enc, enc ? 1 : 0, req.params.id);
  }
  if (label !== undefined)
    db.prepare('UPDATE slots SET label = ? WHERE id = ?').run(label, req.params.id);
  if (b.list_id !== undefined) {
    const lid = str(b.list_id, 64) || null;
    if (lid && !db.prepare('SELECT id FROM lists WHERE id = ? AND seller_id = ?').get(lid, req.seller.id))
      return res.status(404).json({ error: 'List not found' });
    db.prepare('UPDATE slots SET list_id = ? WHERE id = ?').run(lid, req.params.id);
  }
  res.json({ ok: true });
});

// Seller can mark a link used / unused by hand (e.g. the link was handed to a customer outside Mr10x)
app.patch('/api/slots/:id/used', authMiddleware, (req, res) => {
  const used = !!(req.body || {}).used;
  const r = db.prepare('UPDATE slots SET used_at = ? WHERE id = ? AND seller_id = ?')
    .run(used ? Math.floor(Date.now() / 1000) : null, req.params.id, req.seller.id);
  if (!r.changes) return res.status(404).json({ error: 'Slot not found' });
  res.json({ ok: true, used });
});

app.patch('/api/slots/:id/reset', authMiddleware, (req, res) => {
  const slot = db.prepare('SELECT id FROM slots WHERE id = ? AND seller_id = ?').get(req.params.id, req.seller.id);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  db.prepare('UPDATE slots SET code_attempts = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

app.delete('/api/slots/:id', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM slots WHERE id = ? AND seller_id = ?').run(req.params.id, req.seller.id);
  res.json({ ok: true });
});

// One code per link: the customer opens the link once at sign-in; the store renews it if needed.
const CODE_ATTEMPTS = 1;
// The store's own support number, shown on the customer page only when the store entered one.
function storeSupportPhone(sellerId) {
  return db.prepare('SELECT support_phone FROM sellers WHERE id = ?').get(sellerId)?.support_phone || '';
}

// ─── Customer endpoint (public) ───────────────────────────────────────────────
// GET /api/slot/:token — F-08: rate limited (10 req/min per IP)
app.get('/api/slot/:token', (req, res) => {
  // N-02: use req.ip (trust proxy=1 set above)
  const ip = req.ip;
  if (!rateLimit(`slot:${ip}`, 10, 60_000)) {
    return res.status(429).json({ error: 'طلبات كثيرة. انتظر قليلاً.' });
  }
  const slot = db.prepare('SELECT * FROM slots WHERE token = ?').get(req.params.token);
  if (!slot) return res.status(404).json({ error: 'Invalid link' });
  if (storeGraceExpired(db, slot.seller_id)) {
    return res.status(403).json({ status: 'store_expired', error: 'انتهى اشتراك المتجر. تواصل مع المتجر الذي أعطاك الرابط.' });
  }
  // تيمب ميل: نبدأ نقرأ صندوق هذا الرابط ما دام الزبون فاتح الصفحة (بدون أي تغيير في الرد)
  markTempHot(slot.mailbox_id);
  // N-08: account_password returned decrypted — slot token is the customer's auth credential
  const rawPass = slot.account_password
    ? (slot.account_password_encrypted ? decryptPassword(slot.account_password) : slot.account_password)
    : '';
  res.json({
    label: slot.label,
    account_email: slot.account_email || '',
    account_password: rawPass,
    attempts_left: Math.max(0, CODE_ATTEMPTS - (slot.code_attempts || 0)),
    support_phone: storeSupportPhone(slot.seller_id)
  });
});

// GET /api/code/:token — جلب آخر كود
app.get('/api/code/:token', async (req, res) => {
  // N-05: rate limit — 20 req/min per IP (prevent enumeration/scraping)
  const ip = req.ip;
  if (!rateLimit(`code:${ip}`, 20, 60_000)) {
    return res.status(429).json({ error: 'طلبات كثيرة. انتظر قليلاً.' });
  }

  const slot = db.prepare('SELECT * FROM slots WHERE token = ?').get(req.params.token);
  if (!slot) return res.status(404).json({ error: 'Invalid link' });

  // مهلة سماح: روابط الزبائن تستمر 3 أيام بعد انتهاء اشتراك المتجر، ثم تتوقف
  if (storeGraceExpired(db, slot.seller_id)) {
    return res.status(403).json({ status: 'store_expired', error: 'انتهى اشتراك المتجر. تواصل مع المتجر الذي أعطاك الرابط.' });
  }

  // N-08: decrypt account_password for the customer-facing response
  const rawPass = slot.account_password
    ? (slot.account_password_encrypted ? decryptPassword(slot.account_password) : slot.account_password)
    : '';
  const attempts = slot.code_attempts || 0;
  if (attempts < CODE_ATTEMPTS) {
    // تيمب ميل: قراءة فورية (بحد أقصى 6 ثواني) قبل ما نجيب آخر كود — لا تغيّر شكل الرد
    markTempHot(slot.mailbox_id);
    const tmb = db.prepare('SELECT * FROM mailboxes WHERE id = ? AND temp_service IS NOT NULL').get(slot.mailbox_id);
    if (tmb) await Promise.race([pollTempMailbox(db, tmb), new Promise(r => setTimeout(r, 6_000).unref())]).catch(() => {});
    // تطبيق مصادقة: نحسب الكود الحالي (بدون تصفير المحاولات) — لا يغيّر شكل الرد
    const totpBox = db.prepare('SELECT id, totp_secret FROM mailboxes WHERE id = ? AND totp_secret IS NOT NULL').get(slot.mailbox_id);
    if (totpBox) await storeCurrentTotp(db, totpBox).catch(() => {});
  }
  if (attempts >= CODE_ATTEMPTS) {
    return res.json({
      status: 'exhausted',
      label: slot.label,
      account_email: slot.account_email || '',
      account_password: rawPass
    });
  }

  const code = db.prepare(`
    SELECT code, received_at, expires_at FROM codes
    WHERE slot_id = ? AND expires_at > ?
    ORDER BY received_at DESC, rowid DESC LIMIT 1`)
    .get(slot.id, Math.floor(Date.now() / 1000));

  if (!code) return res.json({ status: 'waiting', label: slot.label, account_email: slot.account_email || '', account_password: rawPass });

  db.prepare('UPDATE slots SET code_attempts = code_attempts + 1 WHERE id = ?').run(slot.id);
  db.prepare('UPDATE codes SET viewed = 1 WHERE slot_id = ? AND code = ?').run(slot.id, code.code);
  db.prepare('UPDATE slots SET used_at = COALESCE(used_at, ?) WHERE id = ?').run(Math.floor(Date.now() / 1000), slot.id);

  res.json({
    status: 'ready',
    code: code.code,
    label: slot.label,
    expires_in: code.expires_at - Math.floor(Date.now() / 1000),
    attempts_left: Math.max(0, CODE_ATTEMPTS - (attempts + 1)),
    account_email: slot.account_email || '',
    account_password: rawPass
  });
});

// L-07: codes are only useful for 10 minutes; purge the table (keeping a week for
// the admin stats) once at boot and then every 6 hours.
try { purgeExpiredCodes(db); } catch (e) { console.error('[codes] purge failed:', e.message); }
setInterval(() => { try { purgeExpiredCodes(db); purgeOwnMail(db); } catch {} }, 6 * 60 * 60_000).unref();

// ─── Purchase journey emails (sign-up → linked → links → paid) ───────────────
initLifecycle(db);
async function lifecycleTick() {
  if (process.env.LIFECYCLE_EMAILS === '0' || process.env.MAIL_DRY_RUN === '1') return;
  const hourRiyadh = (new Date().getUTCHours() + 3) % 24;
  if (hourRiyadh < 10 || hourRiyadh >= 22) return; // no emails at night
  try {
    const n = await runLifecycleEmails(db, { send: sendEmail, base: process.env.BASE_URL || 'https://mr10x.co', secret: APP_SECRET });
    if (n) console.log(`[lifecycle] sent ${n} journey email(s)`);
  } catch (e) { console.error('[lifecycle]', e.message); }
}
setTimeout(lifecycleTick, 5 * 60_000).unref();
setInterval(lifecycleTick, 60 * 60_000).unref();

// One-click opt-out link from journey emails (signed, no login needed)
app.get('/api/unsubscribe', (req, res) => {
  const id = String(req.query.s || '').slice(0, 64), sig = String(req.query.sig || '');
  if (!verifyUnsubscribe(APP_SECRET, id, sig)) return res.status(400).send('رابط غير صالح');
  db.prepare('UPDATE sellers SET email_opt_out = 1 WHERE id = ?').run(id);
  res.type('html').send('<!doctype html><html lang="ar" dir="rtl"><body style="font-family:Tahoma,sans-serif;background:#0e0e12;color:#eee;text-align:center;padding:60px">تم ✓ ما راح توصلك رسائل التذكير من Mr10x.</body></html>');
});

// ─── Polling ──────────────────────────────────────────────────────────────────
// MR10X_NO_LISTEN=1 (tests): export the app without starting pollers or the listener.
const START_SERVER = process.env.MR10X_NO_LISTEN !== '1';
if (START_SERVER) pollAll();

if (START_SERVER) {
  // IMAP (app password) polling — كل 3 ثواني بقرار المالك (2026-12-09).
  // تنبيه L-05: فتح جلسة TLS لكل صندوق كل 3 ثواني قد يسبب حظر مؤقت من المزوّد.
  setTimeout(() => pollImapMailboxes(db), 3_000);
  setInterval(() => pollImapMailboxes(db), 3_000);

  // تيمب ميل — كل 3 ثواني، بس للصناديق اللي زبونها فاتح الرابط الحين
  setInterval(() => { pollHotTempMailboxes(db).catch(() => {}); }, 3_000);

  // Outlook (Microsoft Graph) polling — كل 10 ثواني
  if (outlookEnabled()) {
    setTimeout(() => pollOutlookMailboxes(db), 8_000);
    setInterval(() => pollOutlookMailboxes(db), 10_000);
    console.log('[Outlook] Polling enabled — every 10s');
  }

  // Gmail polling — كل 60 ثانية
  if (gmailEnabled()) {
    // Initial poll after 10 seconds (let server warm up)
    setTimeout(() => pollGmailMailboxes(db), 10_000);
    setInterval(() => pollGmailMailboxes(db), 60_000);
    console.log('[Gmail] Polling enabled — every 60s');
  } else {
    console.log('[Gmail] OAuth not configured (GOOGLE_CLIENT_ID/SECRET/REDIRECT_URI missing)');
  }
}

// ─── Tap Payments Webhook (Apple Pay auto-activation) ─────────────────────────
// C-01: the request body is treated as a *hint only*. The webhook is public, so a
// forged body could otherwise activate any seller for free. We take the charge id
// from the body and fetch the authoritative charge from Tap with our secret key;
// only a CAPTURED charge with a positive amount activates the subscription.
const TAP_API_BASE = (process.env.TAP_API_BASE || 'https://api.tap.company').replace(/\/$/, '');
const TAP_MIN_AMOUNT = Number(process.env.TAP_MIN_AMOUNT || 1);

async function fetchTapCharge(chargeId) {
  const r = await fetch(`${TAP_API_BASE}/v2/charges/${encodeURIComponent(chargeId)}`, {
    headers: { Authorization: `Bearer ${process.env.TAP_SECRET_KEY}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(`tap charge lookup failed (${r.status})`);
  return r.json();
}

app.post('/api/pay/tap-webhook', async (req, res) => {
  if (!rateLimit(`tap:${req.ip}`, 30, 60_000)) return res.status(429).json({ error: 'Too many requests' });
  if (!process.env.TAP_SECRET_KEY) {
    console.error('[TapWebhook] TAP_SECRET_KEY not set — webhook ignored');
    return res.status(503).json({ error: 'payments_not_configured' });
  }
  const event = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : {};
  // Tap sends either the charge object directly or wraps it under event.data
  const hint = event.object === 'charge' ? event : (event.data && typeof event.data === 'object' ? event.data : {});
  const chargeId = str(hint.id, 64);
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(chargeId)) return res.status(400).json({ error: 'bad_charge_id' });

  let charge;
  try {
    charge = await fetchTapCharge(chargeId);
  } catch (err) {
    console.error('[TapWebhook] verification failed:', err.message);
    // 502 so Tap retries later; nothing was activated
    return res.status(502).json({ error: 'verification_failed' });
  }

  try {
    const amount   = Number(charge?.amount) || 0;
    const currency = str(charge?.currency, 8) || 'SAR';
    const email    = str(charge?.customer?.email, 254).toLowerCase();

    if (charge?.id === chargeId && charge?.status === 'CAPTURED' && amount >= TAP_MIN_AMOUNT) {
      if (email) {
        const seller = db.prepare('SELECT id FROM sellers WHERE email = ?').get(email);
        const expiresAt = Math.floor(Date.now() / 1000) + (30 * 86400); // +30 days

        if (seller) {
          db.prepare('UPDATE sellers SET subscription_expires_at = ? WHERE id = ?')
            .run(expiresAt, seller.id);

          // Log the payment for revenue tracking (ignore duplicate charge_id)
          try {
            db.prepare('INSERT INTO tap_payments (id, charge_id, seller_id, email, amount, currency) VALUES (?, ?, ?, ?, ?, ?)')
              .run(randomUUID(), chargeId, seller.id, email, amount, currency);
          } catch (dupErr) { /* duplicate charge_id — idempotent */ }

          console.log(`[TapWebhook] Activated seller ${seller.id} (charge ${chargeId}) until ${new Date(expiresAt * 1000).toISOString()}`);
        } else {
          // Seller not found — log charge anyway for manual follow-up
          try {
            db.prepare('INSERT INTO tap_payments (id, charge_id, seller_id, email, amount, currency) VALUES (?, ?, NULL, ?, ?, ?)')
              .run(randomUUID(), chargeId, email, amount, currency);
          } catch (dupErr) { /* duplicate */ }
          console.warn(`[TapWebhook] No seller found for charge ${chargeId}`);
        }
      }
    } else {
      console.log(`[TapWebhook] charge ${chargeId} not activatable (status=${charge?.status}, amount=${amount})`);
    }
  } catch (err) {
    console.error('[TapWebhook] Error processing webhook:', err.message);
  }
  // 200 once verified (whatever the outcome) so Tap stops retrying
  res.json({ received: true });
});

// ─── C-02 / H-05: last-resort error handling ───────────────────────────────────
// Body-parser errors (malformed JSON, oversized payload) carry a 4xx status; anything
// else is an internal error. The client only ever sees a generic JSON message —
// no stack traces, no file paths.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = Number.isInteger(err?.status || err?.statusCode) ? (err.status || err.statusCode) : 500;
  if (status >= 500) console.error(`[ERROR] ${req.method} ${req.path}:`, err?.stack || err);
  if (res.headersSent) return;
  res.status(status).json({ error: status >= 500 ? 'internal' : (err?.type || 'bad_request') });
});

// Log and keep running: a single bad request must never take the service down.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason?.stack || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err?.stack || err);
});

if (START_SERVER) {
  app.listen(PORT, () => {
    console.log(`Mr10x OTP Backend running on port ${PORT}`);
  });
}

export default app;
