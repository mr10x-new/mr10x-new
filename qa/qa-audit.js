#!/usr/bin/env node
/**
 * Mr10x — COMPREHENSIVE Live QA Harness
 * -------------------------------------
 * Every endpoint & page, exercised SAFELY (non-destructive to real data,
 * no flooding, no payment side-effects, self-cleaning). Runs from a networked
 * environment (GitHub Actions / Railway cron) so it reaches https://mr10x.co.
 *
 * Contracts verified against backend/src/server.js (not the runbook).
 *
 * The full OTP pipeline (inbound -> extract -> deliver) is tested using a
 * DEDICATED pre-approved test seller you create once. The harness only creates
 * and then deletes ITS OWN mailbox + slot under that seller — it never touches
 * real sellers, never sends email, never triggers a real payment.
 *
 * Required secrets:
 *   ADMIN_PASSWORD                  admin panel password
 * Strongly recommended (enables the full OTP lifecycle, no emails sent):
 *   QA_SELLER_EMAIL                 email of a pre-approved (status=active) test seller
 *   QA_SELLER_PASSWORD             its password
 * Email delivery of the report (pick one):
 *   GMAIL_USER + GMAIL_APP_PASSWORD   (Gmail SMTP)   — or —   RESEND_API_KEY
 * Optional:
 *   BASE_URL  (default https://mr10x.co)
 * Required for any email (report or alert):
 *   REPORT_TO                       recipient address
 */

import fs from 'node:fs';
const BASE = (process.env.BASE_URL || 'https://mr10x.co').replace(/\/$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const QA_SELLER_EMAIL = process.env.QA_SELLER_EMAIL || '';
const QA_SELLER_PASSWORD = process.env.QA_SELLER_PASSWORD || '';
// M-11: no hard-coded recipient — REPORT_TO must be set in the job's environment.
const REPORT_TO = (process.env.REPORT_TO || '').trim();

const results = [];
const add = (id, group, name, status, detail = '') => results.push({ id, group, name, status, detail });
const rand = () => Math.random().toString(36).slice(2, 10);

async function req(method, path, { headers = {}, body, timeoutMs = 15000 } = {}) {
  const url = path.startsWith('http') ? path : BASE + path;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  const start = Date.now();
  try {
    const opt = { method, headers: { ...headers }, signal: ctl.signal, redirect: 'manual' };
    if (body !== undefined) {
      opt.body = typeof body === 'string' ? body : JSON.stringify(body);
      if (!opt.headers['Content-Type']) opt.headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, opt);
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { ok: true, status: res.status, ms: Date.now() - start, text, json, headers: res.headers };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - start, error: e.message, text: '', json: null, headers: new Map() };
  } finally { clearTimeout(t); }
}
const is2xx = s => s >= 200 && s < 300;
const is4xx = s => s >= 400 && s < 500;
const hget = (r, k) => (r.headers && r.headers.get && r.headers.get(k)) || '';

async function phase(fn) { try { await fn(); } catch (e) { add('ERR', 'Runner', fn.name || 'phase', 'FAIL', e.message); } }

// ── PHASE 1 — static pages & assets ─────────────────────────────────────────
let homeHtml = '';
async function staticPages() {
  const pages = [
    ['1', '/', 'GET / (landing)'], ['2', '/privacy-policy.html', 'privacy-policy'],
    ['3', '/terms.html', 'terms'], ['4', '/code.html', 'code'],
    ['5', '/reset-password.html', 'reset-password'], ['6', '/admin', 'admin'],
    ['6b', '/index.html', 'index (dashboard shell)'], ['6c', '/dashboard.html', 'dashboard'],
    ['6d', '/refund-policy.html', 'refund-policy'], ['6e', '/thank-you.html', 'thank-you'],
  ];
  for (const [id, p, name] of pages) {
    const r = await req('GET', p);
    if (id === '1') homeHtml = r.text || '';
    add(id, 'A — Pages', 'GET ' + p, is2xx(r.status) ? 'PASS' : 'FAIL', `status ${r.status} (${r.ms}ms)`);
  }
  const appjs = await req('GET', '/app.js');
  const ct = hget(appjs, 'content-type');
  add('7', 'B — Assets', 'GET /app.js', is2xx(appjs.status) ? (/javascript/i.test(ct) ? 'PASS' : 'WARN') : 'FAIL', `status ${appjs.status}, ct ${ct}`);
  add('8', 'B — Assets', 'homepage <meta charset>', /<meta[^>]+charset/i.test(homeHtml) ? 'PASS' : 'FAIL', '');
  const ol = await req('GET', '/api/auth/outlook/start?mailbox_id=x');
  add('OUTLOOK-1', 'N — App Password', 'Outlook connect requires seller login', ol.status === 401 ? 'PASS' : 'FAIL', `status ${ol.status}`);
  // SEO basics — keep the site discoverable
  add('SEO-1', 'O — SEO', 'homepage meta description', /<meta[^>]+name=["']description["'][^>]+content=["'][^"']{50,}/i.test(homeHtml) ? 'PASS' : 'FAIL', '');
  add('SEO-2', 'O — SEO', 'homepage canonical + JSON-LD', /rel=["']canonical["']/i.test(homeHtml) && /application\/ld\+json/i.test(homeHtml) ? 'PASS' : 'FAIL', '');
  for (const [id, p2, re] of [['SEO-3', '/robots.txt', /Sitemap:/i], ['SEO-4', '/sitemap.xml', /<urlset/i], ['SEO-5', '/otp-netflix.html', /<h1/i]]) {
    const r2 = await req('GET', p2);
    add(id, 'O — SEO', 'GET ' + p2, is2xx(r2.status) && re.test(r2.text || '') ? 'PASS' : 'FAIL', `status ${r2.status}`);
  }
  const fav = await req('GET', '/favicon.ico');
  add('SEO-6', 'O — SEO', 'GET /favicon.ico', is2xx(fav.status) ? 'PASS' : 'FAIL', `status ${fav.status}`);
  const lr = await req('GET', '/landing.html');
  add('SEO-7', 'O — SEO', '/landing.html redirects to /', lr.status === 301 ? 'PASS' : 'FAIL', `status ${lr.status}`);
  add('9', 'B — Assets', 'homepage <meta viewport>', /<meta[^>]+name=["']viewport/i.test(homeHtml) ? 'PASS' : 'FAIL', '');
  add('10', 'B — Assets', '#trial-banner on public landing', /id=["']trial-banner/i.test(homeHtml) ? 'PASS' : 'WARN', 'lives in index.html/dashboard, not landing');
  const env = await req('GET', '/.env');
  add('10b', 'B — Assets', 'GET /.env blocked (not 200)', env.status !== 200 ? 'PASS' : 'FAIL', `status ${env.status}`);
}

// ── PHASE 2 — auth rejection ─────────────────────────────────────────────────
async function authRejection() {
  const checks = [
    ['11', 'POST /api/login wrong pass', 'POST', '/api/login', { email: `no${rand()}@ex.com`, password: 'wrong' }, s => s === 401],
    ['12', 'POST /api/login empty', 'POST', '/api/login', {}, is4xx],
    ['13', 'POST /api/login invalid email', 'POST', '/api/login', { email: 'bad', password: 'x' }, is4xx],
    ['14', 'GET /api/me no token', 'GET', '/api/me', null, s => s === 401],
    ['16', 'GET /api/mailboxes no token', 'GET', '/api/mailboxes', null, s => s === 401],
    ['17', 'GET /api/slots no token', 'GET', '/api/slots', null, s => s === 401],
    ['18', 'GET /api/admin/sellers no token', 'GET', '/api/admin/sellers', null, s => s === 401],
    ['18b', 'GET /api/admin/stats no token', 'GET', '/api/admin/stats', null, s => s === 401],
    ['18d', 'PATCH /api/admin/sellers/x/add-days no token', 'PATCH', '/api/admin/sellers/x/add-days', { days: 1 }, s => s === 401],
    ['18c', 'GET /api/auth/gmail/start no token', 'GET', '/api/auth/gmail/start', null, s => s === 401],
  ];
  for (const [id, name, m, p, b, pred] of checks) {
    const r = await req(m, p, b ? { body: b } : {});
    add(id, 'C — Auth Rejection', name, pred(r.status) ? 'PASS' : (is4xx(r.status) ? 'WARN' : 'FAIL'), `status ${r.status}`);
  }
  const bad = await req('GET', '/api/me', { headers: { Authorization: 'Bearer invalid.token' } });
  add('15', 'C — Auth Rejection', 'GET /api/me invalid token', bad.status === 401 ? 'PASS' : 'FAIL', `status ${bad.status}`);
}

// ── PHASE 3 — admin auth + endpoints ────────────────────────────────────────
let adminHdr = null;
async function adminSuite() {
  if (!ADMIN_PASSWORD) { add('19', 'D — Admin', 'admin login', 'SKIP', 'ADMIN_PASSWORD not set'); return; }
  const login = await req('POST', '/api/admin/login', { body: { password: ADMIN_PASSWORD } });
  const token = login.json && login.json.token;
  add('19', 'D — Admin', 'POST /api/admin/login correct → token', is2xx(login.status) && token ? 'PASS' : 'FAIL', `status ${login.status}`);
  const wrong = await req('POST', '/api/admin/login', { body: { password: 'nope' + rand() } });
  add('20', 'D — Admin', 'POST /api/admin/login wrong → 401', wrong.status === 401 ? 'PASS' : 'FAIL', `status ${wrong.status}`);
  if (!token) return;
  adminHdr = { Authorization: `AdminSession ${token}` };

  const sellers = await req('GET', '/api/admin/sellers', { headers: adminHdr });
  add('21', 'D — Admin', 'GET /api/admin/sellers → array', is2xx(sellers.status) && Array.isArray(sellers.json) ? 'PASS' : 'FAIL', `status ${sellers.status}`);
  const arr = Array.isArray(sellers.json) ? sellers.json : [];
  const shapeOk = arr.length === 0 || arr.every(s => 'id' in s && 'email' in s && 'status' in s && 'plan_type' in s);
  add('23', 'E — Admin Endpoints', 'seller objects have id/email/status/plan_type', shapeOk ? 'PASS' : 'WARN', `${arr.length} sellers`);

  const dbg = await req('GET', '/api/admin/debug/otp', { headers: adminHdr });
  add('22', 'E — Admin Endpoints', 'GET /api/admin/debug/otp → array', is2xx(dbg.status) && Array.isArray(dbg.json) ? 'PASS' : 'FAIL', `status ${dbg.status}`);
  const stats = await req('GET', '/api/admin/stats', { headers: adminHdr });
  const sj = stats.json || {};
  add('22b', 'E — Admin Endpoints', 'GET /api/admin/stats → counts', is2xx(stats.status) && 'totalSellers' in sj ? 'PASS' : 'FAIL',
    is2xx(stats.status) ? `sellers=${sj.totalSellers} slots=${sj.totalSlots} codes=${sj.totalCodes}` : `status ${stats.status}`);

  // Safe no-op mutations on a FAKE id (matches no row → affects nothing)
  const fake = 'qa-fake-' + rand();
  const appr = await req('PATCH', `/api/admin/sellers/${fake}/approve`, { headers: adminHdr });
  add('24', 'E — Admin Endpoints', 'PATCH approve (fake id) → ok, no effect', is2xx(appr.status) ? 'PASS' : 'FAIL', `status ${appr.status}`);
  const plan = await req('PATCH', `/api/admin/sellers/${fake}/plan`, { headers: adminHdr, body: { plan_type: 'plan2' } });
  add('24b', 'E — Admin Endpoints', 'PATCH plan (fake id) → ok', is2xx(plan.status) ? 'PASS' : 'FAIL', `status ${plan.status}`);
  const planBad = await req('PATCH', `/api/admin/sellers/${fake}/plan`, { headers: adminHdr, body: { plan_type: 'bogus' } });
  add('24c', 'E — Admin Endpoints', 'PATCH plan invalid value → 400', planBad.status === 400 ? 'PASS' : 'WARN', `status ${planBad.status}`);
  const subBad = await req('PATCH', `/api/admin/sellers/${fake}/subscription`, { headers: adminHdr, body: { expires_at: 'not-a-date' } });
  add('24d', 'E — Admin Endpoints', 'PATCH subscription invalid date → 400', subBad.status === 400 ? 'PASS' : 'WARN', `status ${subBad.status}`);
  const getById = await req('GET', `/api/admin/sellers/${fake}`, { headers: adminHdr });
  add('24e', 'E — Admin Endpoints', 'GET /api/admin/sellers/:id (no route) → 404', getById.status === 404 ? 'PASS' : 'WARN', `status ${getById.status}`);
}

// ── PHASE 4 — register / forgot validation (NO real email sent) ─────────────
async function signupValidation() {
  const r1 = await req('POST', '/api/register', { body: { email: 'x@y.com' } });
  add('25', 'F — Signup Validation', 'register missing fields → 400', r1.status === 400 ? 'PASS' : 'WARN', `status ${r1.status}`);
  const r2 = await req('POST', '/api/register', { body: { name: 'QA', email: 'bademail', password: 'dummy-not-real' } });
  add('25b', 'F — Signup Validation', 'register bad email → 400', r2.status === 400 ? 'PASS' : 'WARN', `status ${r2.status}`);
  const r3 = await req('POST', '/api/register', { body: { name: 'QA', email: 'x@y.com', password: '123' } });
  add('25c', 'F — Signup Validation', 'register short password → 400', r3.status === 400 ? 'PASS' : 'WARN', `status ${r3.status}`);
  const r4 = await req('POST', '/api/verify-email', { body: {} });
  add('26', 'F — Signup Validation', 'verify-email missing fields → 400', r4.status === 400 ? 'PASS' : 'WARN', `status ${r4.status}`);
  const r5 = await req('POST', '/api/verify-email', { body: { verifyId: 'nope', code: '000000' } });
  add('26b', 'F — Signup Validation', 'verify-email bad id → 404', r5.status === 404 ? 'PASS' : 'WARN', `status ${r5.status}`);
  // forgot-password with a NON-existent email → returns {ok:true}, sends NOTHING
  const r6 = await req('POST', '/api/forgot-password', { body: { email: `nobody-${rand()}@example.com` } });
  add('26c', 'F — Signup Validation', 'forgot-password unknown email → 200 (no leak, no send)', is2xx(r6.status) ? 'PASS' : 'WARN', `status ${r6.status}`);
  const r7 = await req('POST', '/api/reset-password', { body: { token: 'bad', password: 'dummy-not-real' } });
  add('26d', 'F — Signup Validation', 'reset-password bad token → 400', r7.status === 400 ? 'PASS' : 'WARN', `status ${r7.status}`);
  // regression guard: resend-verify route must exist (empty body → 400, NOT 404)
  const r8 = await req('POST', '/api/resend-verify', { body: {} });
  add('26e', 'F — Signup Validation', 'resend-verify route exists (empty → 400 not 404)',
    r8.status === 400 ? 'PASS' : (r8.status === 404 ? 'FAIL' : 'WARN'), `status ${r8.status}`);
}

// ── PHASE 5 — FULL OTP LIFECYCLE (self-cleaning, no emails) ──────────────────
async function otpLifecycle() {
  if (!QA_SELLER_EMAIL || !QA_SELLER_PASSWORD) {
    for (const [id, n] of [['L1', 'seller login'], ['L2', '/api/me'], ['L3', 'create mailbox'], ['L4', 'create slot'],
      ['L5', 'inbound OTP inject'], ['L6', 'code delivery'], ['L7', 'slot read'], ['L8', 'slot update'], ['L9', 'slot reset'], ['L10', 'cleanup']])
      add(id, 'G — OTP Lifecycle', n, 'SKIP', 'set QA_SELLER_EMAIL + QA_SELLER_PASSWORD (one pre-approved test seller) to enable');
    return;
  }
  let bearer = null, mailboxId = null, webhookToken = null, slotId = null, slotToken = null;
  try {
    const login = await req('POST', '/api/login', { body: { email: QA_SELLER_EMAIL, password: QA_SELLER_PASSWORD } });
    bearer = login.json && login.json.token;
    add('L1', 'G — OTP Lifecycle', 'seller login → token', is2xx(login.status) && bearer ? 'PASS' : 'FAIL',
      `status ${login.status}${login.json && login.json.error ? ' (' + login.json.error + ')' : ''}`);
    if (!bearer) return;
    const H = { Authorization: `Bearer ${bearer}` };

    const me = await req('GET', '/api/me', { headers: H });
    const mok = me.json && 'email' in me.json && 'plan' in me.json;
    add('L2', 'G — OTP Lifecycle', 'GET /api/me fields', is2xx(me.status) && mok ? 'PASS' : 'FAIL', `status ${me.status}`);

    const mb = await req('POST', '/api/mailboxes', { headers: H, body: { email: `qa-${rand()}@mr10x-qa.test`, label: 'QA-AUTO' } });
    mailboxId = mb.json && mb.json.id; webhookToken = mb.json && mb.json.webhook_token;
    add('L3', 'G — OTP Lifecycle', 'POST /api/mailboxes → id+webhook_token', is2xx(mb.status) && mailboxId && webhookToken ? 'PASS' : 'FAIL', `status ${mb.status}`);

    const wrongA = await req('POST', '/api/mailboxes', { headers: H, body: { email: `qa-${rand()}@gmail.com`, provider: 'outlook', label: 'QA-AUTO' } });
    add('L3c', 'G — OTP Lifecycle', 'Gmail address rejected as Microsoft mailbox', wrongA.status === 400 ? 'PASS' : 'FAIL', `status ${wrongA.status}`);
    const wrongB = await req('POST', '/api/mailboxes', { headers: H, body: { email: `qa-${rand()}@outlook.com`, provider: 'gmail', label: 'QA-AUTO' } });
    add('L3d', 'G — OTP Lifecycle', 'Outlook address rejected as Gmail mailbox', wrongB.status === 400 ? 'PASS' : 'FAIL', `status ${wrongB.status}`);
    const mbList = await req('GET', '/api/mailboxes', { headers: H });
    add('L3b', 'G — OTP Lifecycle', 'GET /api/mailboxes contains new box',
      Array.isArray(mbList.json) && mbList.json.some(m => m.id === mailboxId) ? 'PASS' : 'WARN', `status ${mbList.status}`);

    // ── App-password (IMAP) connection: safety guards. None of these opens a real IMAP connection.
    {
      const G = 'N — App Password';
      const box = Array.isArray(mbList.json) ? mbList.json.find(m => m.id === mailboxId) : null;
      add('IMAP-1', G, 'mailbox list never exposes a password; reports imap_connected',
        box && !('password' in box) && 'imap_connected' in box && !box.imap_connected ? 'PASS' : 'FAIL',
        box ? `fields: ${Object.keys(box).join(',')}` : 'box not found');
      const noAuth = await req('POST', `/api/mailboxes/${mailboxId}/imap-connect`, { body: { password: 'dummy-not-real-0000' } });
      add('IMAP-2', G, 'imap-connect without login → 401', noAuth.status === 401 ? 'PASS' : 'FAIL', `status ${noAuth.status}`);
      const internal = await req('POST', `/api/mailboxes/${mailboxId}/imap-connect`, { headers: H, body: { password: 'dummy-not-real-0000', host: 'localhost' } });
      add('IMAP-3', G, 'imap-connect refuses internal host (no server-side request)',
        internal.status === 400 && internal.json && internal.json.error === 'bad_host' ? 'PASS' : 'FAIL',
        `status ${internal.status}${internal.json && internal.json.error ? ' (' + internal.json.error + ')' : ''}`);
      const ipHost = await req('POST', `/api/mailboxes/${mailboxId}/imap-connect`, { headers: H, body: { password: 'dummy-not-real-0000', host: '169.254.169.254' } });
      add('IMAP-4', G, 'imap-connect refuses IP address host',
        ipHost.status === 400 && ipHost.json && ipHost.json.error === 'bad_host' ? 'PASS' : 'FAIL', `status ${ipHost.status}`);
      const shortPw = await req('POST', `/api/mailboxes/${mailboxId}/imap-connect`, { headers: H, body: { password: 'x' } });
      add('IMAP-5', G, 'imap-connect rejects an empty/short password → 400',
        shortPw.status === 400 ? 'PASS' : 'FAIL', `status ${shortPw.status}`);
    }

    // ── Bug guard: "Sign in with Google" must actually work end-to-end. Guards two real
    // failures: (1) client_id missing/malformed/whitespaced or redirect_uri pointing at the
    // wrong path, and (2) Google not recognising the client at all — a deleted/wrong OAuth
    // client that is still perfectly well-formed (Error 401 invalid_client).
    if (mailboxId) {
      const st = await req('GET', `/api/auth/gmail/start?mailbox_id=${encodeURIComponent(mailboxId)}`, { headers: H });
      const NAME = 'Google sign-in works (client accepted by Google)';
      if (st.status === 503) {
        add('BUG-OAUTH', 'M — Bug Guards', NAME, 'WARN', 'Gmail OAuth not configured (503)');
      } else if (!is2xx(st.status) || !(st.json && st.json.url)) {
        add('BUG-OAUTH', 'M — Bug Guards', NAME, 'FAIL', `start status ${st.status}`);
      } else {
        let cid = '', redir = '', why = '';
        try {
          const u = new URL(st.json.url);
          cid = u.searchParams.get('client_id') || '';
          redir = u.searchParams.get('redirect_uri') || '';
        } catch { why = 'unparseable auth url'; }
        if (!why) {
          if (!cid) why = 'client_id is empty';
          else if (cid !== cid.trim() || redir !== redir.trim()) why = 'client_id/redirect_uri has whitespace';
          else if (!cid.endsWith('.apps.googleusercontent.com')) why = 'client_id is not a Google OAuth client (…apps.googleusercontent.com)';
          else if (!/\/api\/auth\/gmail\/callback$/.test(redir)) why = `redirect_uri must end in /api/auth/gmail/callback (got ${redir})`;
        }
        // Ask Google directly whether it recognises this client. A deleted/wrong client is
        // still well-formed, so only a live probe catches it. No sign-in is completed.
        if (!why) {
          try {
            const gr = await fetch(st.json.url, { redirect: 'manual', signal: AbortSignal.timeout(12000) });
            const loc = gr.headers.get('location') || '';
            let body = '';
            if (gr.status === 200) { try { body = (await gr.text()).slice(0, 4000); } catch {} }
            if (/\/signin\/oauth\/error|authError=|invalid_client|OAuth client was not found/i.test(loc + ' ' + body)) {
              why = 'Google rejects this client_id: invalid_client (OAuth client missing/deleted in Google Cloud)';
            }
          } catch { /* network/timeout — keep the shape-only verdict, never fail the run on a probe error */ }
        }
        add('BUG-OAUTH', 'M — Bug Guards', NAME, why ? 'FAIL' : 'PASS', why || `ok (client …${cid.slice(-20)})`);
      }
    }

    if (mailboxId) {
      const slot = await req('POST', '/api/slots', { headers: H, body: { mailbox_id: mailboxId, label: 'QA-SLOT', count: 1 } });
      const first = Array.isArray(slot.json) && slot.json[0];
      slotId = first && first.id; slotToken = first && first.token;
      add('L4', 'G — OTP Lifecycle', 'POST /api/slots → id+token', is2xx(slot.status) && slotId && slotToken ? 'PASS' : 'FAIL', `status ${slot.status}`);
    }

    if (webhookToken && slotToken) {
      const code = String(100000 + Math.floor(Math.random() * 899999));
      const inj = await req('POST', `/api/inbound/${webhookToken}`, {
        body: { subject: 'Your verification code', text: `Your Mr10x verification code is ${code}. رمز التحقق ${code}` },
      });
      const extracted = inj.json && inj.json.extracted;
      add('L5', 'G — OTP Lifecycle', 'POST /api/inbound → extracts code', is2xx(inj.status) && extracted ? 'PASS' : 'FAIL',
        `status ${inj.status}, extracted=${!!extracted}${inj.json && inj.json.code ? ' code=' + inj.json.code : ''}`);

      const read = await req('GET', `/api/code/${slotToken}`);
      const delivered = read.json && read.json.status === 'ready' && String(read.json.code) === code;
      add('L6', 'G — OTP Lifecycle', 'GET /api/code → delivers injected code (END-TO-END)',
        is2xx(read.status) && delivered ? 'PASS' : 'FAIL',
        `status ${read.status}, delivered=${read.json ? read.json.status : '?'}${read.json && read.json.code ? ' code=' + read.json.code : ''}`);

      const slotInfo = await req('GET', `/api/slot/${slotToken}`);
      add('L7', 'G — OTP Lifecycle', 'GET /api/slot → slot info', is2xx(slotInfo.status) ? 'PASS' : 'FAIL', `status ${slotInfo.status}`);
    }

    // ── Bug guard B: a fresh OTP must still be delivered after earlier views (slot should not lock out)
    if (mailboxId && webhookToken) {
      const sc = await req('POST', '/api/slots', { headers: H, body: { mailbox_id: mailboxId, label: 'QA-C', count: 1 } });
      const c = Array.isArray(sc.json) && sc.json[0];
      if (c && c.token) {
        const c1 = String(100000 + Math.floor(Math.random() * 899999));
        await req('POST', `/api/inbound/${webhookToken}`, { body: { text: `code ${c1}` } });
        await req('GET', `/api/code/${c.token}`); // view 1
        await req('GET', `/api/code/${c.token}`); // view 2
        const c2 = String(100000 + Math.floor(Math.random() * 899999));
        await req('POST', `/api/inbound/${webhookToken}`, { body: { text: `code ${c2}` } });
        const r3 = await req('GET', `/api/code/${c.token}`); // should deliver the NEW code c2
        const locked = r3.json && r3.json.status === 'exhausted';
        add('BUG-B', 'M — Bug Guards', 'new OTP still delivered after earlier views',
          locked ? 'WARN' : 'PASS', locked ? 'LOCKOUT: slot blocks new codes after 2 views until manual reset' : '');
        if (c.id) await req('DELETE', `/api/slots/${c.id}`, { headers: H });
      }
    }

    // ── Bug guard: an ordinary word must never be returned as the code ("login attempt" → "ATTEMPT")
    if (webhookToken) {
      const tr = await req('POST', `/api/inbound/${webhookToken}`, {
        body: { subject: 'Security alert', text: 'New login attempt from a new device. Use 583921 to continue.' },
      });
      const got = tr.json && tr.json.code;
      add('BUG-EXTRACT', 'M — Bug Guards', 'OTP extraction ignores plain words, returns the digits',
        String(got) === '583921' ? 'PASS' : 'FAIL', `extracted=${got}`);
    }

    if (slotId) {
      const upd = await req('PATCH', `/api/slots/${slotId}`, { headers: H, body: { label: 'QA-SLOT-2' } });
      add('L8', 'G — OTP Lifecycle', 'PATCH /api/slots/:id', is2xx(upd.status) ? 'PASS' : 'FAIL', `status ${upd.status}`);
      const rst = await req('PATCH', `/api/slots/${slotId}/reset`, { headers: H });
      add('L9', 'G — OTP Lifecycle', 'PATCH /api/slots/:id/reset', is2xx(rst.status) ? 'PASS' : 'FAIL', `status ${rst.status}`);
    }
  } finally {
    // CLEANUP — delete only what this run created (keep the QA seller itself)
    let cleaned = [];
    if (bearer) {
      const H = { Authorization: `Bearer ${bearer}` };
      if (slotId) { const d = await req('DELETE', `/api/slots/${slotId}`, { headers: H }); cleaned.push('slot:' + d.status); }
      if (mailboxId) { const d = await req('DELETE', `/api/mailboxes/${mailboxId}`, { headers: H }); cleaned.push('mailbox:' + d.status); }
    }
    add('L10', 'G — OTP Lifecycle', 'cleanup (delete harness slot+mailbox)', cleaned.length ? 'PASS' : 'SKIP', cleaned.join(' '));
  }
}

// ── PHASE 6 — error handling ────────────────────────────────────────────────
async function errorHandling() {
  const r36 = await req('GET', '/api/nonexistent-' + rand());
  add('36', 'J — Error Handling', 'unknown route → 404 (not 500)', r36.status === 404 ? 'PASS' : (r36.status === 500 ? 'FAIL' : 'WARN'), `status ${r36.status}`);
  const r37 = await req('POST', '/api/login', { body: { email: 'a'.repeat(190) + '@x.com', password: 'x' } });
  add('37', 'J — Error Handling', 'long email → not 500', r37.status !== 500 && r37.status !== 0 ? 'PASS' : 'FAIL', `status ${r37.status}`);
  const r38 = await req('GET', `/api/inbound/${rand()}`); // GET on POST route → 404
  add('38', 'J — Error Handling', 'inbound bad/wrong-method token → not 500', r38.status !== 500 ? 'PASS' : 'FAIL', `status ${r38.status}`);
  const r39 = await req('GET', `/api/slot/invalid-${rand()}`);
  add('38b', 'J — Error Handling', 'GET /api/slot/:bad → 404', r39.status === 404 ? 'PASS' : 'WARN', `status ${r39.status}`);
  const r40 = await req('GET', `/api/code/invalid-${rand()}`);
  add('38c', 'J — Error Handling', 'GET /api/code/:bad → 404', r40.status === 404 ? 'PASS' : 'WARN', `status ${r40.status}`);
  // Tap webhook with a non-CAPTURED payload → always 200, no side effects
  const tap = await req('POST', '/api/pay/tap-webhook', { body: { object: 'event', data: { status: 'INITIATED' } } });
  add('38d', 'J — Error Handling', 'tap-webhook non-captured → 200, no effect', is2xx(tap.status) ? 'PASS' : 'WARN', `status ${tap.status}`);
}

// ── PHASE 7 — security headers ──────────────────────────────────────────────
async function securityHeaders() {
  const r = await req('GET', '/');
  add('31', 'I — Security', 'X-Content-Type-Options', hget(r, 'x-content-type-options') ? 'PASS' : 'WARN', hget(r, 'x-content-type-options') || 'missing');
  add('32', 'I — Security', 'X-Frame-Options or CSP frame-ancestors',
    (hget(r, 'x-frame-options') || /frame-ancestors/i.test(hget(r, 'content-security-policy'))) ? 'PASS' : 'WARN',
    hget(r, 'x-frame-options') || hget(r, 'content-security-policy') || 'missing');
  add('33', 'I — Security', 'no X-Powered-By: Express', /express/i.test(hget(r, 'x-powered-by')) ? 'WARN' : 'PASS', hget(r, 'x-powered-by') || 'hidden');
  add('34', 'I — Security', 'Content-Type text/html', /text\/html/i.test(hget(r, 'content-type')) ? 'PASS' : 'WARN', hget(r, 'content-type'));
  const opt = await req('OPTIONS', '/api/login', { headers: { Origin: BASE, 'Access-Control-Request-Method': 'POST' } });
  add('35', 'I — Security', 'CORS preflight /api/login handled', opt.status !== 500 && opt.status !== 0 ? 'PASS' : 'WARN', `status ${opt.status}, ACAO ${hget(opt, 'access-control-allow-origin') || 'n/a'}`);
}

// ── PHASE 8 — performance ───────────────────────────────────────────────────
async function performance() {
  const h = await req('GET', '/');
  add('39', 'K — Performance', 'GET / < 2000ms', h.ms < 2000 && is2xx(h.status) ? 'PASS' : 'WARN', `${h.ms}ms`);
  if (ADMIN_PASSWORD) {
    const a = await req('POST', '/api/admin/login', { body: { password: ADMIN_PASSWORD } });
    add('40', 'K — Performance', 'POST /api/admin/login < 1500ms', a.ms < 1500 ? 'PASS' : 'WARN', `${a.ms}ms`);
  } else add('40', 'K — Performance', 'POST /api/admin/login < 1500ms', 'SKIP', 'no ADMIN_PASSWORD');
}

// ── PHASE 9 — code integrity (repo checked out by the Action) ───────────────
async function codeIntegrity() {
  const fs = await import('node:fs');
  // Source lookup: local checkout if present; otherwise the deployed site (frontend files)
  // or the repo at the deployed commit (backend files). null = not reachable → SKIP, never FAIL.
  const REF = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.RAILWAY_GIT_BRANCH || 'main';
  const grab = async url => { try { const r = await fetch(url, { signal: AbortSignal.timeout(12000) }); return r.ok ? await r.text() : null; } catch { return null; } };
  const read = async p => {
    for (const b of ['', '../', '../../']) { try { return fs.readFileSync(b + p, 'utf8'); } catch {} }
    if (p.startsWith('frontend/')) { const t = await grab(BASE + '/' + p.slice(9)); if (t) return t; }
    return grab(`https://raw.githubusercontent.com/mr10x-new/mr10x-new/${REF}/${p}`);
  };
  const verdict = (src, ok) => src == null ? 'SKIP' : ok ? 'PASS' : 'FAIL';
  const a = await read('frontend/app.js');
  add('41', 'L — Code Integrity', "app.js line 2 == let TOKEN = ...",
    verdict(a, a && (a.split('\n')[1] || '').trim() === "let TOKEN = localStorage.getItem('mr10x_token');"),
    a ? `line2: ${(a.split('\n')[1] || '').trim()}` : 'not found');
  const c = await read('frontend/code.html');
  add('42', 'L — Code Integrity', 'code.html API line exact',
    verdict(c, c && c.includes("const API = window.MR10X_API || 'https://mr10x-production.up.railway.app';")), c ? '' : 'not found');
  const rp = await read('frontend/reset-password.html');
  add('43', 'L — Code Integrity', "reset-password.html const API = ''",
    verdict(rp, rp && rp.includes("const API = '';")), rp ? '' : 'not found');
  // Regression guards for fixes shipped 2026-11-29
  const idx = await read('frontend/index.html');
  add('44', 'L — Code Integrity', 'verify-code input sanitizes paste (OTP 6-digit fix)',
    verdict(idx, idx && /replace\(\/\[\^0-9\]\/g/.test(idx)), idx ? '' : 'not found');
  const srv = await read('backend/src/server.js');
  add('45', 'L — Code Integrity', 'verification email code has no letter-spacing (clean copy)',
    verdict(srv, srv && !/letter-spacing:\s*8px;">\$\{safeCode\}/.test(srv)), srv ? '' : 'not found');
  const gm = await read('backend/src/gmail.js');
  add('47', 'L — Code Integrity', 'Gmail poller reads Spam (includeSpamTrash)',
    gm == null ? 'SKIP' : gm.includes('includeSpamTrash=true') ? 'PASS' : 'FAIL', gm == null ? 'file not readable here' : '');
  add('48', 'L — Code Integrity', 'Gmail poller re-scans overlap + de-dupes (no missed emails)',
    gm == null ? 'SKIP' : (gm.includes('gmail_seen') && gm.includes('OVERLAP')) ? 'PASS' : 'FAIL', gm == null ? 'file not readable here' : '');
  const dbsrc = await read('backend/src/db.js');
  add('46', 'L — Code Integrity', 'DB uses RAILWAY_VOLUME_MOUNT_PATH (persistence)',
    verdict(dbsrc, dbsrc && dbsrc.includes('RAILWAY_VOLUME_MOUNT_PATH')), dbsrc ? '' : 'not found');
}

// ── HTML report ─────────────────────────────────────────────────────────────
// ── Day history: every run is recorded so the single end-of-day email can report
// what went wrong during the WHOLE day and what got fixed — not just the last run.
const HIST_FILE = (process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.QA_STATE_DIR || '/tmp') + '/qa-history.json';
function loadHistory() { try { const h = JSON.parse(fs.readFileSync(HIST_FILE, 'utf8')); return Array.isArray(h) ? h : []; } catch { return []; } }
function recordRun() {
  const hist = loadHistory();
  hist.push({
    ts: Date.now(),
    total: results.length,
    fails: results.filter(r => r.status === 'FAIL').map(r => ({ id: r.id, name: r.name, detail: r.detail })),
    healed: results.filter(r => r.id === 'HEAL' && r.name.startsWith('detected')).map(r => ({ ok: r.status === 'PASS', detail: r.detail })),
  });
  const keep = hist.filter(h => h.ts > Date.now() - 7 * 86400e3);
  let persisted = true;
  try { fs.writeFileSync(HIST_FILE, JSON.stringify(keep)); } catch (e) { persisted = false; console.error('HISTORY WRITE ERROR:', e.message); }
  return { hist: keep, persisted };
}
function buildDigest(hist, persisted) {
  const hhmm = ts => new Date(ts).toLocaleTimeString('en-GB', { timeZone: 'Asia/Riyadh', hour: '2-digit', minute: '2-digit' });
  const day = hist.filter(h => h.ts > Date.now() - 24 * 3600e3);
  const last = day[day.length - 1] || { fails: [] };
  const nowFailing = new Set(last.fails.map(f => f.id));
  const seen = new Map();
  for (const run of day) for (const f of run.fails) {
    const e = seen.get(f.id) || { id: f.id, name: f.name, detail: f.detail, times: [] };
    e.times.push(hhmm(run.ts)); e.detail = f.detail; seen.set(f.id, e);
  }
  const all = [...seen.values()];
  const resolved = all.filter(e => !nowFailing.has(e.id));
  const open = all.filter(e => nowFailing.has(e.id));
  const heals = day.flatMap(run => run.healed.map(h => ({ ...h, at: hhmm(run.ts) })));
  const ltr = s => `<span style="direction:ltr;unicode-bidi:embed;">${s}</span>`;
  const line = (color, icon, e) => `<div style="color:#d6d6e0;font-size:13px;line-height:1.8;margin-bottom:3px;"><span style="color:${color};font-weight:bold;">${icon}</span> <b>#${e.id}</b> ${ltr(e.name)} <span style="color:#8a8a99;">— ظهرت ${ltr(e.times.join(', '))}${e.detail ? ' · ' + ltr(e.detail) : ''}</span></div>`;
  const healLine = h => `<div style="color:#d6d6e0;font-size:13px;line-height:1.8;margin-bottom:3px;"><span style="color:${h.ok ? '#22c55e' : '#ef4444'};font-weight:bold;">${h.ok ? '🔧' : '✗'}</span> ${ltr(h.at)} — حساب الفحص كان معطّل ${h.ok ? 'وتم إصلاحه والتأكد منه' : 'وما قدر النظام يصلحه'} <span style="color:#8a8a99;">${ltr(h.detail || '')}</span></div>`;
  const block = (title, color, inner) => inner ? `<div style="color:${color};font-size:15px;font-weight:bold;margin:12px 0 6px;">${title}</div>${inner}` : '';
  const calm = !all.length && !heals.length;
  return `<div style="background:#111118;border-right:4px solid #d4af37;border-radius:12px;padding:18px 20px;margin-bottom:14px;">
    <div style="color:#d4af37;font-size:17px;font-weight:bold;margin-bottom:6px;">📅 ملخص آخر 24 ساعة — ${day.length} تشغيلة</div>
    ${calm ? '<div style="color:#22c55e;font-size:14px;">ما ظهرت أي مشكلة في أي تشغيلة اليوم.</div>' : ''}
    ${block('🔧 إصلاحات تلقائية', '#22c55e', heals.map(healLine).join(''))}
    ${block('✅ مشاكل ظهرت وانحلّت', '#22c55e', resolved.map(e => line('#22c55e', '✓', e)).join(''))}
    ${block('❌ مشاكل ما زالت موجودة', '#ef4444', open.map(e => line('#ef4444', '✗', e)).join(''))}
    ${persisted ? '' : '<div style="color:#f59e0b;font-size:12px;margin-top:10px;">تنبيه: سجل اليوم ما انحفظ، فهذا الملخص يغطي التشغيلة الأخيرة فقط.</div>'}
  </div>`;
}

// Google OAuth verification status, written daily into this job's env by the
// "Mr10x Google verification check" scheduled task. Display only.
function googleVerifBlock() {
  const reply = (process.env.GOOGLE_VERIF_REPLY || '').trim().toLowerCase();
  const at = Date.parse(process.env.GOOGLE_VERIF_CHECKED_AT || '');
  if (!reply || !at) return '';
  const esc = t => String(t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const status = esc((process.env.GOOGLE_VERIF_STATUS || '').slice(0, 200));
  const ageH = (Date.now() - at) / 36e5;
  const when = new Date(at).toLocaleString('ar-SA', { timeZone: 'Asia/Riyadh', dateStyle: 'medium', timeStyle: 'short' });
  const got = reply === 'yes';
  const head = got ? '📬 وصل رد من قوقل على التوثيق' : '📭 ما وصل إيميل من قوقل للحين';
  const color = got ? '#22c55e' : '#8a8a99';
  const stale = ageH > 30 ? `<div style="color:#f59e0b;font-size:12px;margin-top:8px;">تنبيه: آخر فحص قديم (الكمبيوتر كان مقفل وقت الفحص).</div>` : '';
  return `<div style="background:#111118;border-right:4px solid ${color};border-radius:12px;padding:16px 20px;margin-top:14px;">
    <div style="color:${color};font-size:16px;font-weight:bold;">${head}</div>
    ${status ? `<div style="color:#d6d6e0;font-size:13px;margin-top:8px;">حالة التوثيق: ${status}</div>` : ''}
    <div style="color:#8a8a99;font-size:12px;margin-top:6px;">آخر فحص: ${when}</div>${stale}
  </div>`;
}

function buildHtml(digest = '') {
  const now = new Date().toLocaleString('ar-SA', { timeZone: 'Asia/Riyadh', dateStyle: 'full', timeStyle: 'short' });
  const c = s => results.filter(r => r.status === s).length;
  const pass = c('PASS'), fail = c('FAIL'), warn = c('WARN'), skip = c('SKIP');
  const verdict = fail > 0 ? ['🔴 توجد مشاكل حرجة — تدخل مطلوب', '#ef4444']
    : (warn > 0 ? ['🟡 توجد تحذيرات — راجع التقرير', '#f59e0b'] : ['🟢 الموقع سليم ومستقر', '#22c55e']);
  const col = { PASS: '#22c55e', FAIL: '#ef4444', WARN: '#f59e0b', SKIP: '#8a8a99' };
  const ic = { PASS: '✓', FAIL: '✗', WARN: '!', SKIP: '–' };
  const ltr = s => `<span style="direction:ltr;unicode-bidi:embed;">${s}</span>`;
  const row = r => `<div style="color:#d6d6e0;font-size:13px;line-height:1.8;margin-bottom:3px;"><span style="color:${col[r.status]};font-weight:bold;">${ic[r.status]}</span> <b>#${r.id}</b> ${ltr(r.name)}${r.detail ? ` <span style="color:#8a8a99;">— ${ltr(r.detail)}</span>` : ''}</div>`;
  const tile = (v, l, cc) => `<div style="display:inline-block;background:#111118;border-radius:12px;padding:12px 16px;margin:4px;min-width:82px;border:1px solid #1e1e2a;"><div style="color:${cc};font-size:22px;font-weight:bold;">${v}</div><div style="color:#8a8a99;font-size:12px;">${l}</div></div>`;
  const sec = (title, tc, items) => items.length ? `<div style="background:#111118;border-right:4px solid ${tc};border-radius:12px;padding:18px 20px;margin-bottom:14px;"><div style="color:${tc};font-size:17px;font-weight:bold;margin-bottom:12px;">${title}</div>${items.map(row).join('')}</div>` : '';
  return `<div dir="rtl" style="margin:0;padding:24px 12px;background:#0a0a0f;font-family:Arial,sans-serif;"><div style="max-width:640px;margin:0 auto;">
  <div style="background:#111118;border-radius:16px;padding:28px 24px;text-align:center;border:1px solid #1e1e2a;">
    <div style="color:#d4af37;font-size:26px;font-weight:bold;margin-bottom:14px;">اهلاً عبد المجيد 👋</div>
    <div style="color:#d4af37;font-size:30px;font-weight:bold;">🛡️ Mr10x</div>
    <div style="color:#8a8a99;font-size:14px;margin-top:10px;">${now} (توقيت الرياض)</div>
    <div style="color:#c9c9d6;font-size:15px;margin-top:6px;">نظام فحص الجودة الشامل</div>
  </div>
  <div style="margin:18px 0;text-align:center;">${tile(results.length, 'الإجمالي', '#fff')}${tile(pass, 'نجح', '#22c55e')}${tile(fail, 'فشل', '#ef4444')}${tile(warn, 'تحذيرات', '#f59e0b')}${tile(skip, 'تُخطّي', '#8a8a99')}</div>
  ${digest}
  <div style="color:#8a8a99;font-size:13px;margin:6px 4px 10px;">تفاصيل آخر تشغيلة:</div>
  ${sec('❌ المشاكل المكتشفة', '#ef4444', results.filter(r => r.status === 'FAIL'))}
  ${sec('⚠️ تحذيرات وملاحظات', '#f59e0b', results.filter(r => r.status === 'WARN'))}
  ${sec('✅ ما اجتاز الفحص', '#22c55e', results.filter(r => r.status === 'PASS'))}
  ${sec('⏭️ تم تخطّيها', '#8a8a99', results.filter(r => r.status === 'SKIP'))}
  <div style="background:#111118;border-radius:12px;padding:22px;text-align:center;border:1px solid #1e1e2a;">
    <div style="color:${verdict[1]};font-size:20px;font-weight:bold;">${verdict[0]}</div>
    <div style="color:#8a8a99;font-size:13px;margin-top:10px;">${pass} نجح · ${fail} فشل · ${warn} تحذير · ${skip} تُخطّي</div>
    <div style="color:#55556a;font-size:12px;margin-top:14px;border-top:1px solid #1e1e2a;padding-top:14px;">Mr10x Quality Assurance System | تقرير آلي يومي | mr10x.co</div>
  </div>${googleVerifBlock()}</div></div>`;
}

async function sendEmail(html, subjectOverride) {
  if (!REPORT_TO) throw new Error('REPORT_TO is not set — no recipient for the QA report');
  const subject = subjectOverride || `🛡️ تقرير Mr10x اليومي — ${new Date().toLocaleDateString('ar-SA', { timeZone: 'Asia/Riyadh' })}`;
  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
    const nodemailer = (await import('nodemailer')).default;
    const tx = nodemailer.createTransport({ service: 'gmail', auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD } });
    await tx.sendMail({ from: `Mr10x QA <${process.env.GMAIL_USER}>`, to: REPORT_TO, subject, html });
    console.log('Report sent via Gmail SMTP'); return;
  }
  if (process.env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.RESEND_FROM || 'onboarding@resend.dev', to: REPORT_TO, subject, html }) });
    if (!r.ok) throw new Error('Resend ' + r.status + ' ' + (await r.text())); console.log('Report sent via Resend'); return;
  }
  throw new Error('No email method configured');
}

// Self-heal: keep the QA test seller healthy (re-approve / re-create if needed) and report fixed→verified.
async function selfHeal() {
  if (!QA_SELLER_EMAIL || !QA_SELLER_PASSWORD || !ADMIN_PASSWORD) {
    add('HEAL', 'N — Self-Heal', 'QA account self-heal', 'SKIP', 'missing QA_SELLER_* or ADMIN_PASSWORD');
    return;
  }
  const login = await req('POST', '/api/login', { body: { email: QA_SELLER_EMAIL, password: QA_SELLER_PASSWORD } });
  if (is2xx(login.status) && login.json && login.json.token) {
    add('HEAL', 'N — Self-Heal', 'QA account already healthy', 'PASS', 'login ok');
    return;
  }
  const al = await req('POST', '/api/admin/login', { body: { password: ADMIN_PASSWORD } });
  const at = al.json && al.json.token;
  if (!at) { add('HEAL', 'N — Self-Heal', 'QA account heal', 'WARN', `seller login ${login.status}; admin login failed`); return; }
  const H = { Authorization: `AdminSession ${at}` };
  const far = '2035-01-01T00:00:00Z';
  let sellers = await req('GET', '/api/admin/sellers', { headers: H });
  let found = Array.isArray(sellers.json) && sellers.json.find(s => s.email === QA_SELLER_EMAIL);
  if (!found) {
    const reg = await req('POST', '/api/register', { body: { name: 'QA Tester', email: QA_SELLER_EMAIL, password: QA_SELLER_PASSWORD, plan_type: 'plan2' } });
    const vid = reg.json && reg.json.verifyId;
    const otp = await req('GET', '/api/admin/debug/otp', { headers: H });
    const rec = Array.isArray(otp.json) && otp.json.find(o => o.email === QA_SELLER_EMAIL);
    if (vid && rec) await req('POST', '/api/verify-email', { body: { verifyId: vid, code: rec.code } });
    sellers = await req('GET', '/api/admin/sellers', { headers: H });
    found = Array.isArray(sellers.json) && sellers.json.find(s => s.email === QA_SELLER_EMAIL);
  }
  if (found) {
    await req('PATCH', `/api/admin/sellers/${found.id}/approve`, { headers: H });
    await req('PATCH', `/api/admin/sellers/${found.id}/subscription`, { headers: H, body: { expires_at: far } });
  }
  const relogin = await req('POST', '/api/login', { body: { email: QA_SELLER_EMAIL, password: QA_SELLER_PASSWORD } });
  const ok = is2xx(relogin.status) && relogin.json && relogin.json.token;
  add('HEAL', 'N — Self-Heal', 'detected broken QA account → fixed → verified', ok ? 'PASS' : 'FAIL',
    ok ? 're-activated (approved + unlimited sub), login verified' : `could not restore (login ${relogin.status})`);
}

// A push redeploys the site and this job at the same time. Testing while the site is still
// swapping versions gives results for the wrong build (and drops the admin session mid-run),
// so wait until the site reports the same commit this job was built from.
async function waitForMatchingDeploy() {
  const mine = (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7);
  if (!mine) return;
  let seen = '';
  for (let i = 0; i < 30; i++) {
    const v = await req('GET', '/api/version');
    seen = (v.json && v.json.commit) || '';
    if (seen === mine) { if (i) await new Promise(r => setTimeout(r, 5000)); console.log(`Site is on ${mine} — starting.`); return; }
    await new Promise(r => setTimeout(r, 10000));
  }
  add('DEPLOY', 'A — Deploy', 'site runs the same commit as this QA job', 'WARN', `site=${seen || 'unknown'} qa=${mine} after 5 min`);
}

// ── Urgent alert: a customer-facing breakage is reported immediately, not at the end of the day.
// Critical = the site doesn't load, nobody can log in, or OTP codes don't reach the customer page.
const CRITICAL = { '1': 'الموقع ما يفتح', '6b': 'لوحة التحكم ما تفتح', '4': 'صفحة العميل ما تفتح', '19': 'دخول الأدمن معطّل',
  'L1': 'دخول البائعين معطّل', 'L5': 'استخراج الكود معطّل', 'L6': 'الكود ما يوصل لصفحة العميل' };
async function urgentAlert(streak) {
  if (process.env.QA_NO_EMAIL === '1') return;                       // production cron job only
  let hits = results.filter(r => r.status === 'FAIL' && CRITICAL[r.id]);
  if (!hits.length) return;
  if (!hits.some(r => streak(r.id) === 1)) { console.log('Critical failure ongoing — already alerted for this incident.'); return; }
  // Confirm before waking anyone: re-probe after a minute so a momentary blip doesn't trigger an alert.
  await new Promise(r => setTimeout(r, 60000));
  const probe = { '1': () => req('GET', '/'), '6b': () => req('GET', '/index.html'), '4': () => req('GET', '/code.html'),
    '19': () => req('POST', '/api/admin/login', { body: { password: ADMIN_PASSWORD } }),
    'L1': () => req('POST', '/api/login', { body: { email: QA_SELLER_EMAIL, password: QA_SELLER_PASSWORD } }) };
  const still = [];
  for (const h of hits) { if (!probe[h.id]) { still.push(h); continue; } const r = await probe[h.id](); if (!is2xx(r.status)) still.push(h); }
  if (!still.length) { console.log('Critical failure cleared on re-probe — no alert.'); return; }
  const lines = still.map(h => `${CRITICAL[h.id]} (${h.detail || h.name})`);
  console.log('URGENT ALERT:', lines.join(' | '));
  const html = `<div dir="rtl" style="font-family:Arial,sans-serif;background:#0a0a0f;padding:24px;"><div style="max-width:560px;margin:0 auto;background:#111118;border-right:5px solid #ef4444;border-radius:12px;padding:22px;">
    <div style="color:#ef4444;font-size:22px;font-weight:bold;margin-bottom:10px;">🚨 مشكلة كبيرة في Mr10x</div>
    <div style="color:#d6d6e0;font-size:15px;line-height:1.9;">${lines.map(l => '• ' + l).join('<br>')}</div>
    <div style="color:#8a8a99;font-size:13px;margin-top:14px;">تم التأكد منها مرتين بفاصل دقيقة. افتح Claude وأرسل هذا الإيميل عشان نصلحها.</div></div></div>`;
  try { await sendEmail(html, '🚨 Mr10x: مشكلة كبيرة — ' + CRITICAL[still[0].id]); } catch (e) { console.error('ALERT EMAIL ERROR:', e.message); }
  // Optional phone call (only when a Twilio account is configured on this service).
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: tok, TWILIO_FROM: from, ALERT_PHONE: to } = process.env;
  if (sid && tok && from && to) {
    try {
      const twiml = `<Response><Pause length="1"/><Say language="arb" voice="Polly.Zeina">تنبيه من موقع مستر تن اكس. في مشكلة كبيرة: ${CRITICAL[still[0].id]}. افتح كلود عشان نصلحها.</Say><Pause length="1"/><Say language="arb" voice="Polly.Zeina">أكرر. ${CRITICAL[still[0].id]}.</Say></Response>`;
      const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, { method: 'POST',
        headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: to, From: from, Twiml: twiml }) });
      console.log('Alert call:', r.status);
    } catch (e) { console.error('ALERT CALL ERROR:', e.message); }
  }
}

(async () => {
  await waitForMatchingDeploy();
  await phase(staticPages);
  await phase(authRejection);
  await phase(adminSuite);
  await phase(signupValidation);
  await phase(selfHeal);
  await phase(otpLifecycle);
  await phase(errorHandling);
  await phase(securityHeaders);
  await phase(performance);
  await phase(codeIntegrity);

  const fail = results.filter(r => r.status === 'FAIL').length;
  const pass = results.filter(r => r.status === 'PASS').length;
  console.log(`Done: ${pass} pass / ${fail} fail / ${results.length} total`);
  // Publish this run so it can be read remotely (GET /api/qa/status/<key>).
  const { hist, persisted } = recordRun();
  console.log(`History: ${hist.length} runs on record (${persisted ? HIST_FILE : 'NOT persisted'})`);
  // How many runs in a row (including this one) each check has been failing — lets a reader
  // tell a persistent problem from a one-off blip. Only meaningful when history is persisted.
  const streak = id => { let n = 0; for (let i = hist.length - 1; i >= 0 && hist[i].fails.some(f => f.id === id); i--) n++; return n; };
  await urgentAlert(streak);
  if (ADMIN_PASSWORD) {   // fresh admin session: the one from the admin suite may be gone if the site restarted
    const relog = await req('POST', '/api/admin/login', { body: { password: ADMIN_PASSWORD } });
    if (relog.json && relog.json.token) adminHdr = { Authorization: `AdminSession ${relog.json.token}` };
  }
  if (adminHdr) {
    const slim = st => results.filter(r => r.status === st).map(r => ({ id: r.id, group: r.group, name: r.name, detail: String(r.detail || '').slice(0, 200), ...(st === 'FAIL' ? { consecutive_failing_runs: streak(r.id) } : {}) }));
    const pub = await req('POST', '/api/admin/qa-report', { headers: adminHdr, body: {
      job: process.env.RAILWAY_SERVICE_NAME || '', history_persisted: persisted, runs_on_record: hist.length,
      base: BASE, qa_commit: (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7), finished_at: new Date().toISOString(), total: results.length, pass, fail,
      warn: results.filter(r => r.status === 'WARN').length, failures: slim('FAIL'), warnings: slim('WARN'),
    } });
    console.log(`Status publish: ${pub.status}`);
  }
  // One email per day: only the last of the 5 daily runs (18:23 UTC) sends it; the others just run (monitor + self-heal).
  const isLastRun = new Date().getUTCHours() === 18;
  if (process.env.QA_NO_EMAIL === '1') {
    console.log('Email disabled for this job (QA_NO_EMAIL=1).');
  } else if (isLastRun || process.env.FORCE_EMAIL === '1') {
    try { await sendEmail(buildHtml(buildDigest(hist, persisted))); } catch (e) { console.error('EMAIL ERROR:', e.message); process.exitCode = 1; }
  } else {
    console.log('Email skipped — not the end-of-day run.');
  }
})();
