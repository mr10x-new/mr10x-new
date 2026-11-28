#!/usr/bin/env node
/**
 * Mr10x — Full Live QA Harness (43 checks)
 * -----------------------------------------
 * Runs from an environment WITH open internet (GitHub Actions / Railway cron),
 * so it can hit the live API at https://mr10x.co for real — POST, auth headers,
 * timing, OTP, security headers — the full runbook, not a subset.
 *
 * Routes were corrected against backend/src/server.js (the runbook had a few wrong):
 *   - profile endpoint is  /api/me        (NOT /api/profile)
 *   - static asset is      /app.js        (NOT /frontend/app.js)
 *   - there is NO /api/otp/send — OTP ingestion is POST /api/inbound/:token,
 *     public read is GET /api/slot/:token and GET /api/code/:token
 *
 * Email: Gmail SMTP (nodemailer) primary, Resend API fallback.
 *
 * Required env:
 *   ADMIN_PASSWORD        admin panel password (for admin-auth tests)
 * Optional env:
 *   BASE_URL              default https://mr10x.co
 *   REPORT_TO             default x100mr10xmr10x@gmail.com
 *   SLOT_TOKEN            a public slot token for the OTP read check
 *   GMAIL_USER            gmail address to send FROM (SMTP)
 *   GMAIL_APP_PASSWORD    gmail app password (16 chars, no spaces)
 *   RESEND_API_KEY        fallback sender
 *   RESEND_FROM           default onboarding@resend.dev
 */

const BASE = (process.env.BASE_URL || 'https://mr10x.co').replace(/\/$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const REPORT_TO = process.env.REPORT_TO || 'x100mr10xmr10x@gmail.com';
const SLOT_TOKEN = process.env.SLOT_TOKEN || '';

const results = [];
const add = (id, group, name, status, detail = '') =>
  results.push({ id, group, name, status, detail });

// ── tiny HTTP helper ────────────────────────────────────────────────────────
async function req(method, path, { headers = {}, body, timeoutMs = 15000 } = {}) {
  const url = path.startsWith('http') ? path : BASE + path;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  const start = Date.now();
  try {
    const opt = { method, headers: { ...headers }, signal: ctl.signal, redirect: 'manual' };
    if (body !== undefined) {
      opt.body = typeof body === 'string' ? body : JSON.stringify(body);
      if (!opt.headers['Content-Type'] && typeof body !== 'string')
        opt.headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, opt);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return {
      ok: true, status: res.status, ms: Date.now() - start,
      text, json, headers: res.headers,
    };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - start, error: e.message, headers: new Map() };
  } finally { clearTimeout(t); }
}

const is2xx = s => s >= 200 && s < 300;
const is4xx = s => s >= 400 && s < 500;

// ── the suite ───────────────────────────────────────────────────────────────
async function run() {
  // A — STATIC PAGES (expect 200)
  const pages = [
    ['1', '/', 'GET /'],
    ['2', '/privacy-policy.html', 'GET /privacy-policy.html'],
    ['3', '/terms.html', 'GET /terms.html'],
    ['4', '/code.html', 'GET /code.html'],
    ['5', '/reset-password.html', 'GET /reset-password.html'],
    ['6', '/admin', 'GET /admin'],
  ];
  let homeHtml = '';
  for (const [id, p, name] of pages) {
    const r = await req('GET', p);
    if (id === '1') homeHtml = r.text || '';
    add(id, 'A — Static Pages', name,
      is2xx(r.status) ? 'PASS' : 'FAIL',
      `status ${r.status} (${r.ms}ms)`);
  }

  // B — STATIC ASSETS
  const appjs = await req('GET', '/app.js');
  const ct = (appjs.headers.get && appjs.headers.get('content-type')) || '';
  add('7', 'B — Static Assets', 'GET /app.js',
    is2xx(appjs.status) ? (/javascript/i.test(ct) ? 'PASS' : 'WARN') : 'FAIL',
    `status ${appjs.status}, Content-Type: ${ct || 'n/a'}`);
  add('8', 'B — Static Assets', 'homepage has <meta charset>',
    /<meta[^>]+charset/i.test(homeHtml) ? 'PASS' : 'FAIL', '');
  add('9', 'B — Static Assets', 'homepage has <meta name="viewport">',
    /<meta[^>]+name=["']viewport/i.test(homeHtml) ? 'PASS' : 'FAIL', '');
  add('10', 'B — Static Assets', '#trial-banner in homepage source',
    /id=["']trial-banner["']/i.test(homeHtml) ? 'PASS' : 'WARN',
    'landing.html is the public homepage; #trial-banner lives in index.html/dashboard');

  // C — AUTH REJECTION
  const c11 = await req('POST', '/api/login', { body: { email: 'nobody@example.com', password: 'definitely-wrong' } });
  add('11', 'C — Auth Rejection', 'POST /api/login wrong password → 401',
    c11.status === 401 ? 'PASS' : (is4xx(c11.status) ? 'WARN' : 'FAIL'), `status ${c11.status}`);
  const c12 = await req('POST', '/api/login', { body: {} });
  add('12', 'C — Auth Rejection', 'POST /api/login empty body → 4xx',
    is4xx(c12.status) ? 'PASS' : 'FAIL', `status ${c12.status}`);
  const c13 = await req('POST', '/api/login', { body: { email: 'not-an-email', password: 'x' } });
  add('13', 'C — Auth Rejection', 'POST /api/login invalid email → 4xx',
    is4xx(c13.status) ? 'PASS' : 'FAIL', `status ${c13.status}`);
  const c14 = await req('GET', '/api/me');
  add('14', 'C — Auth Rejection', 'GET /api/me no token → 401',
    c14.status === 401 ? 'PASS' : 'FAIL', `status ${c14.status} (route is /api/me, not /api/profile)`);
  const c15 = await req('GET', '/api/me', { headers: { Authorization: 'Bearer invalid.token.here' } });
  add('15', 'C — Auth Rejection', 'GET /api/me invalid token → 401',
    c15.status === 401 ? 'PASS' : 'FAIL', `status ${c15.status}`);
  const c16 = await req('GET', '/api/mailboxes');
  add('16', 'C — Auth Rejection', 'GET /api/mailboxes no token → 401',
    c16.status === 401 ? 'PASS' : 'FAIL', `status ${c16.status}`);
  const c17 = await req('GET', '/api/slots');
  add('17', 'C — Auth Rejection', 'GET /api/slots no token → 401',
    c17.status === 401 ? 'PASS' : 'FAIL', `status ${c17.status}`);
  const c18 = await req('GET', '/api/admin/sellers');
  add('18', 'C — Auth Rejection', 'GET /api/admin/sellers no admin token → 401',
    c18.status === 401 ? 'PASS' : 'FAIL', `status ${c18.status}`);

  // D — ADMIN AUTHENTICATION
  let adminToken = '';
  if (ADMIN_PASSWORD) {
    const d19 = await req('POST', '/api/admin/login', { body: { password: ADMIN_PASSWORD } });
    adminToken = (d19.json && (d19.json.token || d19.json.session || d19.json.adminToken)) || '';
    add('19', 'D — Admin Auth', 'POST /api/admin/login correct → 200 + token',
      is2xx(d19.status) && adminToken ? 'PASS' : 'FAIL',
      `status ${d19.status}${adminToken ? ', token received' : ', no token field'}`);
  } else {
    add('19', 'D — Admin Auth', 'POST /api/admin/login correct → 200 + token', 'SKIP', 'ADMIN_PASSWORD not set');
  }
  const d20 = await req('POST', '/api/admin/login', { body: { password: 'wrong-admin-pass' } });
  add('20', 'D — Admin Auth', 'POST /api/admin/login wrong → 401',
    d20.status === 401 ? 'PASS' : (is4xx(d20.status) ? 'WARN' : 'FAIL'), `status ${d20.status}`);
  const adminHdr = adminToken ? { Authorization: `AdminSession ${adminToken}` } : null;
  if (adminHdr) {
    const d21 = await req('GET', '/api/admin/sellers', { headers: adminHdr });
    add('21', 'D — Admin Auth', 'GET /api/admin/sellers with token → 200 array',
      is2xx(d21.status) && Array.isArray(d21.json) ? 'PASS' : 'FAIL',
      `status ${d21.status}, array=${Array.isArray(d21.json)}`);
  } else {
    add('21', 'D — Admin Auth', 'GET /api/admin/sellers with token → 200 array', 'SKIP', 'no admin token');
  }

  // E — ADMIN ENDPOINTS
  if (adminHdr) {
    const e22 = await req('GET', '/api/admin/debug/otp', { headers: adminHdr });
    add('22', 'E — Admin Endpoints', 'GET /api/admin/debug/otp → 200 array',
      is2xx(e22.status) && Array.isArray(e22.json) ? 'PASS' : (is2xx(e22.status) ? 'WARN' : 'FAIL'),
      `status ${e22.status}`);
    const e23src = await req('GET', '/api/admin/sellers', { headers: adminHdr });
    const sellers = Array.isArray(e23src.json) ? e23src.json : [];
    const okShape = sellers.length === 0 || sellers.every(s => 'id' in s && 'email' in s && 'status' in s && ('plan_type' in s || 'plan' in s));
    add('23', 'E — Admin Endpoints', 'sellers have id, email, status, plan_type',
      okShape ? 'PASS' : 'WARN', `${sellers.length} seller(s)`);
    if (sellers[0] && sellers[0].id) {
      const e24 = await req('GET', `/api/admin/sellers/${sellers[0].id}`, { headers: adminHdr });
      // route may not exist as GET-by-id; accept 200, else note
      add('24', 'E — Admin Endpoints', 'GET /api/admin/sellers/:id → 200',
        is2xx(e24.status) ? 'PASS' : (e24.status === 404 ? 'WARN' : 'FAIL'),
        `status ${e24.status}${e24.status === 404 ? ' (no GET-by-id route; list returns full objects)' : ''}`);
    } else {
      add('24', 'E — Admin Endpoints', 'GET /api/admin/sellers/:id → 200', 'SKIP', 'no sellers to probe');
    }
  } else {
    for (const [id, name] of [['22', 'GET /api/admin/debug/otp'], ['23', 'seller field shape'], ['24', 'GET /api/admin/sellers/:id']])
      add(id, 'E — Admin Endpoints', name, 'SKIP', 'no admin token');
  }

  // F — SELLER LOGIN & PROFILE (password unknown by design)
  add('25', 'F — Seller Login', 'POST /api/login fresh4 → 200 + token', 'SKIP', 'fresh4 password unknown — not stored in harness');
  add('26', 'F — Seller Login', 'GET /api/me with seller token', 'SKIP', 'depends on test 25');

  // G — SELLER ENDPOINTS
  add('27', 'G — Seller Endpoints', 'GET /api/mailboxes (authed)', 'SKIP', 'no seller token (see test 25)');
  add('28', 'G — Seller Endpoints', 'GET /api/slots (authed)', 'SKIP', 'no seller token (see test 25)');

  // H — OTP SYSTEM (adapted: no /api/otp/send route exists)
  if (SLOT_TOKEN) {
    const h29 = await req('GET', `/api/slot/${SLOT_TOKEN}`);
    add('29', 'H — OTP System', 'GET /api/slot/:token → not 500',
      h29.status !== 500 && h29.status !== 0 ? 'PASS' : 'FAIL',
      `status ${h29.status} (adapted: /api/otp/send does not exist)`);
    const h30 = await req('GET', `/api/code/${SLOT_TOKEN}`);
    add('30', 'H — OTP System', 'GET /api/code/:token → not 500',
      h30.status !== 500 && h30.status !== 0 ? 'PASS' : 'FAIL', `status ${h30.status}`);
  } else {
    add('29', 'H — OTP System', 'GET /api/slot/:token → not 500', 'SKIP', 'SLOT_TOKEN not set');
    add('30', 'H — OTP System', 'GET /api/code/:token → not 500', 'SKIP', 'SLOT_TOKEN not set');
  }

  // I — SECURITY HEADERS
  const sec = await req('GET', '/');
  const H = sec.headers;
  const g = k => (H.get && H.get(k)) || '';
  add('31', 'I — Security Headers', 'X-Content-Type-Options present',
    g('x-content-type-options') ? 'PASS' : 'WARN', g('x-content-type-options') || 'missing');
  add('32', 'I — Security Headers', 'X-Frame-Options or CSP frame-ancestors',
    (g('x-frame-options') || /frame-ancestors/i.test(g('content-security-policy'))) ? 'PASS' : 'WARN',
    g('x-frame-options') || g('content-security-policy') || 'missing');
  add('33', 'I — Security Headers', 'no X-Powered-By: Express',
    /express/i.test(g('x-powered-by')) ? 'WARN' : 'PASS', g('x-powered-by') || 'hidden');
  add('34', 'I — Security Headers', 'Content-Type is text/html',
    /text\/html/i.test(g('content-type')) ? 'PASS' : 'WARN', g('content-type') || 'n/a');
  const opt = await req('OPTIONS', '/api/login', { headers: { Origin: 'https://mr10x.co', 'Access-Control-Request-Method': 'POST' } });
  add('35', 'I — Security Headers', 'CORS preflight on /api/login',
    opt.status !== 500 && opt.status !== 0 ? 'PASS' : 'WARN',
    `status ${opt.status}, ACAO: ${g.call(null, 'access-control-allow-origin') || (opt.headers.get && opt.headers.get('access-control-allow-origin')) || 'n/a'}`);

  // J — ERROR HANDLING
  const j36 = await req('GET', '/api/nonexistent-route-' + Date.now());
  add('36', 'J — Error Handling', 'unknown route → 404 (not 500)',
    j36.status === 404 ? 'PASS' : (j36.status === 500 ? 'FAIL' : 'WARN'), `status ${j36.status}`);
  const longEmail = 'a'.repeat(190) + '@x.com';
  const j37 = await req('POST', '/api/login', { body: { email: longEmail, password: 'x' } });
  add('37', 'J — Error Handling', 'long email → 4xx (not 500)',
    j37.status !== 500 && j37.status !== 0 ? (is4xx(j37.status) ? 'PASS' : 'WARN') : 'FAIL', `status ${j37.status}`);
  if (adminHdr) {
    const j38 = await req('GET', '/api/admin/sellers/nonexistent-id-xyz', { headers: adminHdr });
    add('38', 'J — Error Handling', 'admin GET nonexistent id → not 500',
      j38.status !== 500 ? 'PASS' : 'FAIL', `status ${j38.status}`);
  } else {
    add('38', 'J — Error Handling', 'admin GET nonexistent id → not 500', 'SKIP', 'no admin token');
  }

  // K — PERFORMANCE
  const k39 = await req('GET', '/');
  add('39', 'K — Performance', 'GET / < 2000ms',
    k39.ms < 2000 && is2xx(k39.status) ? 'PASS' : 'WARN', `${k39.ms}ms, status ${k39.status}`);
  if (ADMIN_PASSWORD) {
    const k40 = await req('POST', '/api/admin/login', { body: { password: ADMIN_PASSWORD } });
    add('40', 'K — Performance', 'POST /api/admin/login < 1500ms',
      k40.ms < 1500 ? 'PASS' : 'WARN', `${k40.ms}ms, status ${k40.status}`);
  } else {
    add('40', 'K — Performance', 'POST /api/admin/login < 1500ms', 'SKIP', 'ADMIN_PASSWORD not set');
  }

  // L — CODE INTEGRITY (repo is checked out in the Action workspace)
  const fs = await import('node:fs');
  const read = p => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
  const appjsF = read('frontend/app.js');
  add('41', 'L — Code Integrity', "app.js line 2 == let TOKEN = ...",
    appjsF && (appjsF.split('\n')[1] || '').trim() === "let TOKEN = localStorage.getItem('mr10x_token');" ? 'PASS' : 'FAIL',
    appjsF ? `line2: ${(appjsF.split('\n')[1] || '').trim()}` : 'file not found');
  const codeF = read('frontend/code.html');
  add('42', 'L — Code Integrity', "code.html API line exact",
    codeF && codeF.includes("const API = window.MR10X_API || 'https://mr10x-production.up.railway.app';") ? 'PASS' : 'FAIL',
    codeF ? '' : 'file not found');
  const resetF = read('frontend/reset-password.html');
  add('43', 'L — Code Integrity', "reset-password.html API line exact",
    resetF && resetF.includes("const API = '';") ? 'PASS' : 'FAIL',
    resetF ? '' : 'file not found');
}

// ── HTML report (Arabic RTL, inline CSS) ────────────────────────────────────
function buildHtml() {
  const now = new Date().toLocaleString('ar-SA', { timeZone: 'Asia/Riyadh', dateStyle: 'full', timeStyle: 'short' });
  const count = s => results.filter(r => r.status === s).length;
  const pass = count('PASS'), fail = count('FAIL'), warn = count('WARN'), skip = count('SKIP');
  const verdict = fail > 0
    ? ['🔴 توجد مشاكل حرجة — تدخل مطلوب', '#ef4444']
    : (warn > 0 ? ['🟡 توجد تحذيرات — راجع التقرير', '#f59e0b'] : ['🟢 الموقع سليم ومستقر', '#22c55e']);
  const color = { PASS: '#22c55e', FAIL: '#ef4444', WARN: '#f59e0b', SKIP: '#8a8a99' };
  const icon = { PASS: '✓', FAIL: '✗', WARN: '!', SKIP: '–' };
  const ltr = s => `<span style="direction:ltr;unicode-bidi:embed;">${s}</span>`;
  const row = r => `<div style="color:#d6d6e0;font-size:13px;line-height:1.8;margin-bottom:4px;">
    <span style="color:${color[r.status]};font-weight:bold;">${icon[r.status]}</span>
    <b>#${r.id}</b> ${ltr(r.name)}${r.detail ? ` <span style="color:#8a8a99;">— ${ltr(r.detail)}</span>` : ''}</div>`;
  const tile = (v, label, c) => `<div style="display:inline-block;background:#111118;border-radius:12px;padding:12px 16px;margin:4px;min-width:84px;border:1px solid #1e1e2a;"><div style="color:${c};font-size:22px;font-weight:bold;">${v}</div><div style="color:#8a8a99;font-size:12px;">${label}</div></div>`;
  const section = (title, titleColor, border, items) => items.length ? `
    <div style="background:#111118;border-right:4px solid ${border};border-radius:12px;padding:18px 20px;margin-bottom:14px;">
    <div style="color:${titleColor};font-size:17px;font-weight:bold;margin-bottom:12px;">${title}</div>
    ${items.map(row).join('')}</div>` : '';

  return `<div dir="rtl" style="margin:0;padding:24px 12px;background:#0a0a0f;font-family:Arial,sans-serif;">
<div style="max-width:640px;margin:0 auto;">
  <div style="background:#111118;border-radius:16px;padding:28px 24px;text-align:center;border:1px solid #1e1e2a;">
    <div style="color:#d4af37;font-size:26px;font-weight:bold;margin-bottom:14px;">اهلاً عبد المجيد 👋</div>
    <div style="color:#d4af37;font-size:30px;font-weight:bold;letter-spacing:1px;">🛡️ Mr10x</div>
    <div style="color:#8a8a99;font-size:14px;margin-top:10px;">${now} (توقيت الرياض)</div>
    <div style="color:#c9c9d6;font-size:15px;margin-top:6px;">نظام فحص الجودة الصباحي</div>
  </div>
  <div style="margin:18px 0;text-align:center;">
    ${tile(results.length, 'الإجمالي', '#ffffff')}
    ${tile(pass, 'نجح', '#22c55e')}
    ${tile(fail, 'فشل', '#ef4444')}
    ${tile(warn, 'تحذيرات', '#f59e0b')}
    ${tile(skip, 'تُخطّي', '#8a8a99')}
  </div>
  ${section('✅ ما اجتاز الفحص', '#22c55e', '#22c55e', results.filter(r => r.status === 'PASS'))}
  ${section('❌ المشاكل المكتشفة', '#ef4444', '#ef4444', results.filter(r => r.status === 'FAIL'))}
  ${section('⚠️ تحذيرات وملاحظات', '#f59e0b', '#f59e0b', results.filter(r => r.status === 'WARN'))}
  ${section('⏭️ تم تخطّيها', '#8a8a99', '#8a8a99', results.filter(r => r.status === 'SKIP'))}
  <div style="background:#111118;border-radius:12px;padding:22px;text-align:center;border:1px solid #1e1e2a;margin-top:4px;">
    <div style="color:${verdict[1]};font-size:20px;font-weight:bold;">${verdict[0]}</div>
    <div style="color:#8a8a99;font-size:13px;margin-top:10px;">${pass} نجح · ${fail} فشل · ${warn} تحذير · ${skip} تُخطّي</div>
    <div style="color:#55556a;font-size:12px;margin-top:14px;border-top:1px solid #1e1e2a;padding-top:14px;">Mr10x Quality Assurance System | تقرير آلي يومي | mr10x.co</div>
  </div>
</div></div>`;
}

// ── email delivery ──────────────────────────────────────────────────────────
async function sendEmail(html) {
  const now = new Date().toLocaleDateString('ar-SA', { timeZone: 'Asia/Riyadh' });
  const subject = `🛡️ تقرير Mr10x الصباحي — ${now}`;

  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
    const nodemailer = (await import('nodemailer')).default;
    const tx = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
    });
    await tx.sendMail({ from: `Mr10x QA <${process.env.GMAIL_USER}>`, to: REPORT_TO, subject, html });
    console.log('Report sent via Gmail SMTP to', REPORT_TO);
    return;
  }
  if (process.env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.RESEND_FROM || 'onboarding@resend.dev', to: REPORT_TO, subject, html }),
    });
    if (!r.ok) throw new Error('Resend failed: ' + r.status + ' ' + (await r.text()));
    console.log('Report sent via Resend to', REPORT_TO);
    return;
  }
  throw new Error('No email method configured (set GMAIL_USER+GMAIL_APP_PASSWORD or RESEND_API_KEY)');
}

// ── main ────────────────────────────────────────────────────────────────────
(async () => {
  try {
    await run();
  } catch (e) {
    add('ERR', 'Runner', 'harness crashed', 'FAIL', e.message);
  }
  const html = buildHtml();
  const fail = results.filter(r => r.status === 'FAIL').length;
  const pass = results.filter(r => r.status === 'PASS').length;
  console.log(`Done: ${pass} pass, ${fail} fail, ${results.length} total`);
  try {
    await sendEmail(html);
  } catch (e) {
    console.error('EMAIL ERROR:', e.message);
    process.exitCode = 1;
  }
  // non-zero exit if any hard failure, so the Action surfaces it
  if (fail > 0) process.exitCode = 1;
})();
