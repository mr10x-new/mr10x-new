const API = window.MR10X_API || '';
// داخل لوحة سلة (iframe): الجلسة تبقى في الذاكرة فقط، وما نلمس تخزين المتصفح أبداً
const EMBED = location.pathname === '/salla.html';
// Inside Salla the merchant pays for Mr10x in the Salla app store (one monthly plan).
const SALLA_APP_URL = 'https://apps.salla.sa/ar/app/706485195';
const LS = EMBED ? { getItem: () => null, setItem() {}, removeItem() {} } : localStorage;
let TOKEN = LS.getItem('mr10x_token');
let isRegister = false;
let pendingVerifyId = null;
let pendingFormData = null;
let resendCountdownTimer = null;
let isSubmitting = false;

function toast(msg, duration = 2500) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), duration);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;')
    .replace(/'/g,'&#39;');
}

function selectPlan(val) {
  document.querySelectorAll('.plan-opt').forEach(opt => {
    const radio = opt.querySelector('input[type="radio"]');
    if (radio && radio.value === val) {
      opt.classList.add('selected');
      radio.checked = true;
    } else {
      opt.classList.remove('selected');
    }
  });
}

function getSelectedPlan() {
  const r = document.querySelector('.plan-opt input[type="radio"]:checked');
  return r ? r.value : 'plan1';
}

function toggleAuthMode() {
  isRegister = !isRegister;
  document.getElementById('auth-title').textContent = isRegister ? 'إنشاء حساب جديد' : 'تسجيل الدخول';
  document.getElementById('auth-sub').textContent = isRegister
    ? 'سجّل الآن واحصل على خدمة OTP لمتجرك'
    : 'مرحباً بك مجدداً — أدخل بياناتك للمتابعة';
  document.getElementById('submit-btn').textContent = isRegister ? 'إنشاء الحساب' : 'دخول';
  document.getElementById('toggle-text').textContent = isRegister ? 'لديك حساب بالفعل؟' : 'ليس لديك حساب؟';
  document.getElementById('toggle-link').textContent = isRegister ? 'سجّل دخولك' : 'سجّل الآن';
  document.getElementById('plan-selector').style.display = isRegister ? 'block' : 'none';
  document.getElementById('name-field').style.display = isRegister ? 'block' : 'none';
  document.getElementById('confirm-field').style.display = isRegister ? 'block' : 'none';
  document.getElementById('auth-err').style.display = 'none';
}

async function submitAuth() {
  if (isSubmitting) return;
  const errEl = document.getElementById('auth-err');
  errEl.style.display = 'none';

  const email = document.getElementById('email').value.trim();
  const password = document.getElementById('password').value;

  if (!email || !password) {
    errEl.textContent = 'يرجى إدخال البريد وكلمة المرور';
    errEl.style.display = 'block';
    return;
  }

  if (isRegister) {
    const name = document.getElementById('name').value.trim();
    const confirm = document.getElementById('confirm-password').value;
    const plan = getSelectedPlan();

    if (!name) { errEl.textContent = 'يرجى إدخال الاسم'; errEl.style.display = 'block'; return; }
    if (password !== confirm) { errEl.textContent = 'كلمتا المرور غير متطابقتين'; errEl.style.display = 'block'; return; }

    isSubmitting = true;
    document.getElementById('submit-btn').disabled = true;
    try {
      const r = await fetch(API + '/api/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password, plan_type: plan })
      });
      const data = await r.json();
      if (!r.ok) { errEl.textContent = data.error || 'فشل التسجيل'; errEl.style.display = 'block'; return; }

      pendingVerifyId = data.verifyId;
      pendingFormData = { email, password };
      document.getElementById('auth-body').style.display = 'none';
      document.getElementById('verify-box').style.display = 'block';
      document.getElementById('auth-form-content').style.display = 'none';
      document.getElementById('verify-email-label').textContent = email;
      setPendingWaLink();
      startResendCountdown(60);
    } finally {
      isSubmitting = false;
      document.getElementById('submit-btn').disabled = false;
    }

  } else {
    isSubmitting = true;
    document.getElementById('submit-btn').disabled = true;
    try {
      const r = await fetch(API + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await r.json();
      if (!r.ok) {
        if (data.error === 'pending') {
          errEl.textContent = data.message || 'حسابك قيد المراجعة، سنتواصل معك على الواتساب قريباً.';
          errEl.style.display = 'block';
          setPendingWaLink();
        } else {
          errEl.textContent = data.message || data.error || 'بيانات خاطئة';
          errEl.style.display = 'block';
        }
        return;
      }
      TOKEN = data.token;
      LS.setItem('mr10x_token', TOKEN);
      LS.setItem('mr10x_name', data.name || '');
      showDashboard(data.name);
      loadAll();
    } finally {
      isSubmitting = false;
      document.getElementById('submit-btn').disabled = false;
    }
  }
}

function setPendingWaLink() {
  const container = document.getElementById('wa-link-container');
  if (!container) return;
  const phone = '966580198626';
  const msg = encodeURIComponent('مرحباً، أحتاج مساعدة في تفعيل حسابي في MR10X');
  container.innerHTML = `<a class="wa-link" href="https://wa.me/${phone}?text=${msg}" target="_blank">📞 تواصل مع الدعم عبر واتساب</a>`;
}

async function confirmVerify() {
  const code = document.getElementById('verify-code').value.trim();
  const errEl = document.getElementById('verify-err');
  errEl.style.display = 'none';
  if (!code) { errEl.textContent = 'أدخل الرمز'; errEl.style.display = 'block'; return; }

  const r = await fetch(API + '/api/verify-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ verifyId: pendingVerifyId, code })
  });
  const data = await r.json();
  if (!r.ok) { errEl.textContent = data.error || 'رمز خاطئ'; errEl.style.display = 'block'; return; }

  TOKEN = data.token;
  LS.setItem('mr10x_token', TOKEN);
  LS.setItem('mr10x_name', data.name || '');
  if (resendCountdownTimer) clearInterval(resendCountdownTimer);
  showDashboard(data.name);
  loadAll();
}

function backToRegister() {
  document.getElementById('verify-box').style.display = 'none';
  document.getElementById('auth-body').style.display = 'block';
  document.getElementById('auth-form-content').style.display = 'block';
  if (resendCountdownTimer) clearInterval(resendCountdownTimer);
}

function startResendCountdown(seconds = 60) {
  const btn = document.getElementById('resend-btn');
  if (!btn) return;
  btn.disabled = true;
  btn.style.color = 'var(--accent2)';
  btn.style.borderColor = 'rgba(245,159,11,0.4)';
  let remaining = seconds;
  btn.textContent = `إعادة الإرسال بعد ${remaining}ث`;
  resendCountdownTimer = setInterval(() => {
    remaining--;
    if (remaining <= 0) {
      clearInterval(resendCountdownTimer);
      btn.disabled = false;
      btn.textContent = 'إعادة إرسال الرمز';
      btn.style.color = '';
      btn.style.borderColor = '';
    } else {
      btn.textContent = `إعادة الإرسال بعد ${remaining}ث`;
    }
  }, 1000);
}

async function resendCode() {
  if (!pendingVerifyId) return;
  const r = await fetch(API + '/api/resend-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ verifyId: pendingVerifyId })
  });
  if (r.ok) {
    toast('تم إرسال الرمز مجدداً ✓');
    startResendCountdown(60);
  } else {
    const data = await r.json();
    toast(data.error || 'فشل الإرسال');
  }
}

function logout() {
  // داخل سلة ما فيه شاشة دخول: نطلب من سلة رمز جديد
  if (EMBED) { embedRefresh(); return; }
  // H-02: end the server-side session too (fire and forget)
  if (TOKEN) {
    fetch(API + '/api/logout', { method: 'POST', headers: { 'Authorization': 'Bearer ' + TOKEN }, keepalive: true }).catch(() => {});
  }
  LS.removeItem('mr10x_token');
  LS.removeItem('mr10x_name');
  TOKEN = null;
  document.getElementById('dashboard-screen').style.display = 'none';
  document.getElementById('auth-screen').style.display = 'flex';
  document.getElementById('auth-body').style.display = 'block';
  document.getElementById('verify-box').style.display = 'none';
  document.getElementById('auth-form-content').style.display = 'block';
  document.getElementById('email').value = '';
  document.getElementById('password').value = '';
  document.getElementById('auth-err').style.display = 'none';
  if (isRegister) toggleAuthMode();
}

function showDashboard(name) {
  document.getElementById('auth-screen').style.display = 'none';
  document.getElementById('dashboard-screen').style.display = 'block';
  document.getElementById('topbar-username').textContent = name || 'بائع';
  const initials = (name || 'ب').charAt(0);
  document.getElementById('user-avatar-initials').textContent = initials;
}

function switchTab(name, el) {
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  el.classList.add('active');
  document.getElementById('panel-' + name).classList.add('active');
}

async function apiFetch(path, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + TOKEN,
      ...(opts.headers || {})
    }
  });
  // Session no longer valid — send the seller back to the login screen
  if (r.status === 401 && TOKEN) {
    document.querySelectorAll('.modal-overlay.open').forEach(m => m.classList.remove('open'));
    logout();
    if (typeof toast === 'function') toast('انتهت الجلسة، سجّل الدخول من جديد');
  }
  return r;
}

async function loadAll() {
  await Promise.all([loadMailboxes(), loadSlots(), loadLists(), loadProfile()]);
}

const RENEWAL_WHATSAPP = '966580198626';

// رابط صفحة الدفع (Apple Pay) — سيُحدَّث لاحقاً
const PAYMENT_URL = '#payment';

async function loadProfile() {
  const r = await apiFetch('/api/me');
  if (!r.ok) return;
  const me = await r.json();

  const days = me.subscription_days_left; // null = غير محدود، 0 = منتهي
  const numEl = document.getElementById('days-num');
  const dotEl = document.getElementById('sub-dot');
  const planEl = document.getElementById('plan-badge');

  if (days === null || days === undefined) {
    // اشتراك غير محدود
    numEl.textContent = 'غير محدود';
    numEl.className = '';
    dotEl.className = 'sub-dot';
  } else if (days > 7) {
    numEl.textContent = `${days} يوم متبقٍ`;
    numEl.className = '';
    dotEl.className = 'sub-dot';
  } else if (days > 0) {
    numEl.textContent = `${days} يوم متبقٍ`;
    numEl.className = 'warning';
    dotEl.className = 'sub-dot warning';
  } else {
    numEl.textContent = 'منتهي الصلاحية';
    numEl.className = 'expired';
    dotEl.className = 'sub-dot expired';
  }

  const supEl = document.getElementById('support-phone');
  if (supEl && document.activeElement !== supEl) supEl.value = me.support_phone || '';
  const planNames = { plan1: 'أساسية', plan2: 'احترافية', plan3: 'متقدمة' };
  planEl.textContent = planNames[me.plan] || me.plan || '';
  sellerPlan = me.plan || '';
  decorateMailboxCards();

  const msg = encodeURIComponent(`مرحباً، أريد تجديد اشتراكي في MR10X - ${me.name || ''}`);
  document.getElementById('renew-wa-link').href = EMBED ? SALLA_APP_URL : `https://wa.me/${RENEWAL_WHATSAPP}?text=${msg}`;

  // ── بانر الفترة المجانية ──
  const trialBanner = document.getElementById('trial-banner');
  const trialDaysEl = document.getElementById('trial-days-num');
  const trialLinksEl = document.getElementById('trial-links-num');
  const trialLink   = document.getElementById('trial-subscribe-link');
  const trialLabel  = trialDaysEl ? trialDaysEl.closest('.trial-info') : null;

  // يظهر البانر فقط عندما لا يوجد اشتراك مدفوع (free_trial_days_left !== null)
  if (trialBanner && me.free_trial_days_left !== null && me.free_trial_days_left !== undefined) {
    trialBanner.style.display = 'flex';
    trialLink.href = EMBED ? SALLA_APP_URL : PAYMENT_URL;
    const daysLeft = me.free_trial_days_left;
    const linksLeft = (me.trial_links_left === null || me.trial_links_left === undefined) ? null : me.trial_links_left;
    // التجربة تنتهي بأول واحد: 7 أيام أو 50 رابط
    const ended = daysLeft <= 0 || (linksLeft !== null && linksLeft <= 0);

    if (!ended) {
      trialDaysEl.textContent = `${daysLeft} يوم`;
      if (trialLinksEl) trialLinksEl.textContent = linksLeft === null ? '' : ` · ${linksLeft} رابط`;
      trialLink.textContent = 'اشترك الآن';
      if (trialLabel) trialLabel.classList.remove('expired-trial');
    } else {
      trialDaysEl.textContent = 'انتهت';
      if (trialLinksEl) trialLinksEl.textContent = '';
      trialLink.textContent = 'اشترك الآن';
      if (trialLabel) trialLabel.classList.add('expired-trial');
    }
  } else if (trialBanner) {
    trialBanner.style.display = 'none';
  }
}

let mailboxCache = [];

async function loadMailboxes() {
  const r = await apiFetch('/api/mailboxes');
  if (!r.ok) return;
  const list = await r.json();
  mailboxCache = list;

  const countEl = document.getElementById('mailboxes-count');
  countEl.textContent = list.length ? `${list.length} صندوق` : '';

  const container = document.getElementById('mailboxes-list');
  if (!list.length) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📭</div>
        <div class="empty-title">لا توجد صناديق بريد</div>
        <div class="empty-sub">أضف صندوق بريد لبدء استقبال رموز OTP</div>
      </div>`;
    return;
  }

  container.innerHTML = list.map(mb => {
    const isConnected = !!mb.gmail_connected;
    const isMs = !isConnected && !!mb.ms_connected;
    const isImap = !isConnected && !isMs && !!mb.imap_connected;
    const isTemp = !isConnected && !isMs && !isImap && !!mb.temp_service;
    const isTempBox = mb.provider === 'tempmail';
    const isTotp = !!mb.totp_connected;
    const isOwn = mb.provider === 'ownmail';
    const isTotpBox = mb.provider === 'totp';
    const isMsEmail = mb.provider ? mb.provider === 'outlook' : /@(outlook|hotmail|live|msn)\.[a-z.]+$/i.test(mb.email || '');
    const badge = isOwn
      ? `<span class="badge badge-green">✓ إيميل Mr10x جاهز</span>`
      : isTotp
      ? `<span class="badge badge-green">✓ تطبيق المصادقة مربوط</span>`
      : isConnected
      ? `<span class="badge badge-green">✓ حسابك مربوط في جوجل</span>`
      : isMs
        ? (mb.status === 'error'
            ? `<span class="badge badge-red" title="${escapeHtml(mb.last_error || '')}">فشل الاتصال</span>`
            : `<span class="badge badge-green">✓ حسابك مربوط في مايكروسوفت (Outlook)</span>`)
      : isImap
        ? (mb.status === 'error'
            ? `<span class="badge badge-red" title="${escapeHtml(mb.last_error || '')}">فشل الاتصال</span>`
            : `<span class="badge badge-green">${/@(gmail|googlemail)\.com$/i.test(mb.email || '') ? '✓ حسابك مربوط في جوجل' : '✓ حسابك مربوط'}</span>`)
        : isTemp
          ? (mb.status === 'error'
              ? `<span class="badge badge-red" title="${escapeHtml(mb.last_error || '')}">فشل القراءة</span>`
              : `<span class="badge badge-green">✓ تيمب ميل مربوط</span>`)
        : `<span class="badge badge-muted">غير متصل</span>`;
    const connectBtn = isOwn
      ? `<button class="btn-sm accent" data-action="own-messages" data-id="${mb.id}">الرسايل والأكواد</button>`
      : isTotp
      ? `<button class="btn-sm danger" data-action="disconnect-totp" data-id="${mb.id}">قطع الاتصال</button>`
      : isTotpBox && !isConnected && !isMs && !isImap && !isTemp
        ? `<button class="btn-sm accent" data-action="connect-totp" data-id="${mb.id}">ربط تطبيق المصادقة</button>`
      : isTemp
      ? `${mb.status === 'error' ? `<button class="btn-sm accent" data-action="connect-temp" data-id="${mb.id}">إعادة الربط</button>` : ''}<button class="btn-sm danger" data-action="disconnect-temp" data-id="${mb.id}">قطع الاتصال</button>`
      : isTempBox && !isConnected && !isMs && !isImap
        ? `<button class="btn-sm accent" data-action="connect-temp" data-id="${mb.id}">ربط التيمب ميل</button>`
      : isConnected
      ? `<button class="btn-sm danger" data-action="disconnect-gmail" data-id="${mb.id}">قطع الاتصال</button>`
      : isMs
        ? `${mb.status === 'error' ? `<button class="btn-sm accent" data-action="connect-outlook" data-id="${mb.id}">إعادة الربط</button>` : ''}<button class="btn-sm danger" data-action="disconnect-outlook" data-id="${mb.id}">قطع الاتصال</button>`
      : isImap
        ? `${mb.status === 'error' ? `<button class="btn-sm accent" data-action="connect-imap" data-id="${mb.id}">إعادة الربط</button>` : ''}<button class="btn-sm danger" data-action="disconnect-imap" data-id="${mb.id}">قطع الاتصال</button>`
        : isMsEmail
          ? `<button class="btn-sm accent" data-action="connect-outlook" data-id="${mb.id}">ربط حسابك في مايكروسوفت (Outlook)</button>`
          : `<button class="btn-sm accent" data-action="connect-imap" data-id="${mb.id}">${(mb.provider === 'other' || !/@(gmail|googlemail)\.com$/i.test(mb.email || '')) ? 'ربط الإيميل' : 'ربط حسابك في Gmail'}</button>`;
    return `
      <div class="card">
        <div class="card-row">
          <div class="card-left">
            <div class="card-icon">📧</div>
            <div class="card-info">
              <div class="card-name">${escapeHtml(mb.label || mb.email)}</div>
              <div class="card-meta">${escapeHtml(mb.email)}</div>
            </div>
          </div>
          <div class="card-actions">
            ${badge}
            ${connectBtn}
            <button class="btn-sm danger" data-action="delete-mailbox" data-id="${mb.id}">حذف الصندوق</button>
          </div>
        </div>
        <div class="mb-links" data-mb="${mb.id}"></div>
      </div>`;
  }).join('');
  decorateMailboxCards();
}

// النسخ: داخل إطار سلة ما فيه إذن clipboard-write، فننسخ بالطريقة القديمة وقت الضغطة نفسها
function copyFallback(text) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.appendChild(ta); ta.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch {}
  ta.remove(); return ok;
}
function copyText(text, msg) {
  const done = () => toast(msg || 'تم النسخ ✓');
  const fail = () => toast('ما قدرت أنسخ تلقائي — حدّد النص وانسخه بيدك', 5000);
  if (EMBED || !navigator.clipboard) { copyFallback(text) ? done() : fail(); return; }
  navigator.clipboard.writeText(text).then(done, () => { copyFallback(text) ? done() : fail(); });
}
// داخل سلة: قوقل ومايكروسوفت ما يفتحون داخل إطار، فنفتح الموافقة في نافذة جديدة (تنفتح قبل الطلب عشان ما تنحجب)
function oauthWindow() { try { return EMBED ? window.open('about:blank', '_blank') : null; } catch { return null; } }
function oauthGo(url, w) {
  if (!EMBED) { window.location.href = url; return; }
  if (w && !w.closed) { w.location.href = url; toast('كمّل الموافقة في النافذة الجديدة، وارجع هنا ✓', 6000); return; }
  const em = window.Salla && window.Salla.embedded;
  if (em && em.page && em.page.redirect) em.page.redirect(url); else toast('اسمح بالنوافذ المنبثقة وحاول مرة ثانية');
}
async function connectOutlook(mailboxId) {
  const w = oauthWindow();
  try {
    const r = await apiFetch('/api/auth/outlook/start?mailbox_id=' + mailboxId);
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.url) {
      if (w) w.close();
      toast(r.status === 503 ? 'ربط Outlook غير مفعّل حالياً — تواصل مع الدعم' : 'فشل بدء ربط Outlook');
      return;
    }
    oauthGo(data.url, w);
  } catch { if (w) w.close(); toast('تعذّر الاتصال، حاول مرة أخرى'); }
}

async function disconnectOutlook(mailboxId) {
  const r = await apiFetch('/api/mailboxes/' + mailboxId + '/outlook-disconnect', { method: 'POST' });
  toast(r.ok ? 'تم قطع الاتصال' : 'فشل قطع الاتصال');
  if (r.ok) loadAll();
}

async function connectGmail(mailboxId) {
  const w = oauthWindow();
  try {
    const r = await apiFetch('/api/auth/gmail/start?mailbox_id=' + mailboxId);
    if (!r.ok) {
      if (w) w.close();
      if (r.status === 503) {
        toast('خدمة Gmail غير مفعّلة — تواصل مع الدعم');
      } else if (r.status === 403) {
        toast('تحقق من صلاحية اشتراكك أولاً');
      } else {
        toast('فشل بدء ربط Gmail (' + r.status + ')');
      }
      return;
    }
    const data = await r.json();
    if (data.url) oauthGo(data.url, w); else if (w) w.close();
  } catch (err) {
    toast('خطأ في الاتصال بالخادم');
  }
}

// ── ربط بكلمة مرور التطبيق (IMAP) ──
let imapMailboxId = null;
function openImapModal(mailboxId) {
  imapMailboxId = mailboxId;
  const mb = (mailboxCache || []).find(m => m.id === mailboxId);
  document.getElementById('imap-email').textContent = mb ? mb.email : '';
  // روابط الخطوات حسب مزوّد البريد
  const domain = (mb && mb.email ? mb.email.split('@')[1] || '' : '').toLowerCase();
  const isMs = /^(outlook|hotmail|live|msn)\./.test(domain);
  const isYahoo = /^(yahoo|ymail)\./.test(domain);
  const isApple = /^(icloud|me)\.com$/.test(domain);
  const isGoogle = /^(gmail|googlemail)\.com$/.test(domain);
  // أي دومين غير قوقل / مايكروسوفت / ياهو / آبل: دليل عام + خانة خادم IMAP اختيارية
  // دومين خاص اختاره التاجر «قوقل» (Google Workspace): نفس دليل قوقل، لكن الخادم imap.gmail.com
  const isWorkspace = !!mb && mb.provider === 'gmail' && !isGoogle;
  const isGeneric = !isGoogle && !isMs && !isYahoo && !isApple && !isWorkspace;
  const show = (id, on) => { const el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; };
  show('imap-other-help', isGeneric);
  show('imap-step-1', !isGeneric);
  show('imap-step-2', !isGeneric);
  show('imap-shot-3', !isGeneric);
  show('imap-host-wrap', isGeneric || isWorkspace);
  const hostIn = document.getElementById('imap-host');
  if (hostIn) { hostIn.value = ''; hostIn.placeholder = isWorkspace ? 'imap.gmail.com' : (domain ? 'imap.' + domain : 'imap.example.com'); }
  const cap3 = document.getElementById('imap-cap-3');
  if (cap3) cap3.textContent = isGeneric
    ? 'الصق كلمة مرور التطبيق (أو كلمة مرور الإيميل إذا مزوّدك ما يطلب كلمة تطبيق) في الخانة تحت، وبعدها اضغط «ربط الصندوق».'
    : 'بتطلع لك كلمة من 16 حرف داخل المربع الأحمر. انسخها كلها والصقها في الخانة تحت، وبعدها اضغط «ربط الصندوق».';
  const l2 = document.getElementById('imap-link-2sv'), la = document.getElementById('imap-link-app');
  if (isYahoo) { l2.href = 'https://login.yahoo.com/account/security'; la.href = 'https://login.yahoo.com/account/security/app-passwords'; }
  else if (isApple) { l2.href = 'https://account.apple.com/account/manage'; la.href = 'https://account.apple.com/account/manage'; }
  else { l2.href = 'https://myaccount.google.com/signinoptions/twosv'; la.href = 'https://myaccount.google.com/apppasswords'; }
  document.getElementById('imap-ms-warn').style.display = isMs ? 'block' : 'none';
  document.getElementById('imap-pass').value = '';
  const err = document.getElementById('imap-err'); err.style.display = 'none'; err.textContent = '';
  const btn = document.getElementById('imap-submit'); btn.disabled = false; btn.textContent = 'ربط الصندوق';
  openModal('imap-modal');
}

async function submitImap() {
  const pass = document.getElementById('imap-pass').value.trim();
  const err = document.getElementById('imap-err');
  const btn = document.getElementById('imap-submit');
  err.style.display = 'none';
  if (pass.replace(/\s+/g, '').length < 8) { err.textContent = 'الصق كلمة مرور التطبيق (8 أحرف على الأقل).'; err.style.display = 'block'; return; }
  const hostWrap = document.getElementById('imap-host-wrap');
  const host = hostWrap && hostWrap.style.display !== 'none'
    ? String(document.getElementById('imap-host').value || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '')
    : '';
  const payload = host ? { password: pass, host } : { password: pass };
  btn.disabled = true; btn.textContent = 'جاري اختبار الاتصال…';
  try {
    const r = await apiFetch('/api/mailboxes/' + imapMailboxId + '/imap-connect', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      err.textContent = data.message || 'تعذّر الربط. حاول مرة أخرى.'; err.style.display = 'block';
      btn.disabled = false; btn.textContent = 'ربط الصندوق';
      return;
    }
    document.getElementById('imap-pass').value = '';
    closeModal('imap-modal');
    toast('تم ربط الصندوق ✓');
    loadMailboxes();
  } catch (e) {
    err.textContent = 'خطأ في الاتصال بالخادم'; err.style.display = 'block';
    btn.disabled = false; btn.textContent = 'ربط الصندوق';
  }
}

async function disconnectImap(mailboxId) {
  const r = await apiFetch('/api/mailboxes/' + mailboxId + '/imap-disconnect', { method: 'POST' });
  if (r.ok) { toast('تم قطع الاتصال ✓'); loadMailboxes(); } else { toast('تعذّر قطع الاتصال'); }
}

// ── تيمب ميل ──
let tempMailboxId = null;
let tempServices = null;
async function openTempModal(mailboxId) {
  tempMailboxId = mailboxId;
  const mb = mailboxCache.find(m => m.id === mailboxId) || {};
  document.getElementById('temp-email').textContent = mb.email || '';
  const err = document.getElementById('temp-err'); err.style.display = 'none';
  document.getElementById('temp-secret').value = '';
  if (!tempServices) {
    const r = await apiFetch('/api/tempmail/services');
    tempServices = r.ok ? await r.json() : [];
  }
  const domain = String(mb.email || '').split('@')[1] || '';
  const guess = /^mailto\.plus$/i.test(domain) ? 'tmplus' : '';
  const sel = document.getElementById('temp-service');
  sel.innerHTML = '<option value="">اختر الموقع</option>' + tempServices.map(s =>
    `<option value="${escapeHtml(s.id)}"${s.available ? '' : ' disabled'}${s.id === guess ? ' selected' : ''}>${escapeHtml(s.label)}${s.available ? '' : ' (قريباً)'}</option>`).join('');
  tempServiceChanged();
  openModal('temp-modal');
}
function tempServiceChanged() {
  const id = document.getElementById('temp-service').value;
  const s = (tempServices || []).find(x => x.id === id);
  const wrap = document.getElementById('temp-secret-wrap');
  wrap.style.display = s && s.secret !== 'none' ? '' : 'none';
  document.getElementById('temp-secret-label').textContent = s && s.secret === 'required'
    ? 'كلمة مرور حساب mail.tm' : 'رمز PIN (بس إذا حاط حماية على الصندوق)';
}
async function submitTemp() {
  const service = document.getElementById('temp-service').value;
  const secret = document.getElementById('temp-secret').value;
  const err = document.getElementById('temp-err');
  const btn = document.getElementById('temp-submit');
  err.style.display = 'none';
  if (!service) { err.textContent = 'اختر الموقع اللي أخذت منه الإيميل.'; err.style.display = 'block'; return; }
  btn.disabled = true; btn.textContent = 'جاري فحص الصندوق…';
  try {
    const r = await apiFetch('/api/mailboxes/' + tempMailboxId + '/tempmail-connect', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ service, secret })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { err.textContent = d.message || 'تعذّر الربط.'; err.style.display = 'block'; return; }
    closeModal('temp-modal'); toast('تم ربط التيمب ميل ✓'); loadMailboxes();
  } catch { err.textContent = 'تعذّر الاتصال. حاول مرة ثانية.'; err.style.display = 'block'; }
  finally { btn.disabled = false; btn.textContent = 'ربط الصندوق'; }
}
let totpMailboxId = null;
function openTotpModal(mailboxId) {
  totpMailboxId = mailboxId;
  const mb = mailboxCache.find(m => m.id === mailboxId) || {};
  document.getElementById('totp-email').textContent = mb.email || '';
  document.getElementById('totp-err').style.display = 'none';
  document.getElementById('totp-secret').value = '';
  openModal('totp-modal');
}
async function submitTotp() {
  const secret = document.getElementById('totp-secret').value.trim();
  const err = document.getElementById('totp-err');
  const btn = document.getElementById('totp-submit');
  err.style.display = 'none';
  if (!secret) { err.textContent = 'الصق مفتاح الإعداد.'; err.style.display = 'block'; return; }
  btn.disabled = true; btn.textContent = 'جاري الربط…';
  try {
    const r = await apiFetch('/api/mailboxes/' + totpMailboxId + '/totp-connect', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { err.textContent = d.message || 'تعذّر الربط.'; err.style.display = 'block'; return; }
    document.getElementById('totp-secret').value = '';
    closeModal('totp-modal'); toast('تم ربط تطبيق المصادقة ✓'); loadMailboxes();
  } catch { err.textContent = 'تعذّر الاتصال. حاول مرة ثانية.'; err.style.display = 'block'; }
  finally { btn.disabled = false; btn.textContent = 'ربط التطبيق'; }
}
async function disconnectTotp(mailboxId) {
  const r = await apiFetch('/api/mailboxes/' + mailboxId + '/totp-disconnect', { method: 'POST' });
  if (r.ok) { toast('تم قطع الاتصال ✓'); loadMailboxes(); } else { toast('تعذّر قطع الاتصال'); }
}
async function disconnectTemp(mailboxId) {
  const r = await apiFetch('/api/mailboxes/' + mailboxId + '/tempmail-disconnect', { method: 'POST' });
  if (r.ok) { toast('تم قطع الاتصال ✓'); loadMailboxes(); } else { toast('تعذّر قطع الاتصال'); }
}

async function disconnectGmail(mailboxId) {
  const r = await apiFetch('/api/mailboxes/' + mailboxId + '/gmail-disconnect', { method: 'POST' });
  if (r.ok) { toast('تم قطع الاتصال'); loadMailboxes(); }
  else toast('فشل قطع الاتصال');
}

async function loadSlots() {
  const r = await apiFetch('/api/slots');
  if (!r.ok) return;
  const list = await r.json();
  slotsCache = list;
  renderLists();
  decorateMailboxCards();

  const countEl = document.getElementById('slots-count');
  countEl.textContent = list.length ? `${list.length} رابط` : '';

  const container = document.getElementById('slots-list');
  if (!list.length) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🔗</div>
        <div class="empty-title">لا توجد روابط</div>
        <div class="empty-sub">أضف رابطاً لزبون لبدء إرسال الرموز</div>
      </div>`;
    return;
  }

  container.innerHTML = list.map(sl => {
    const slotUrl = sl.url || (window.location.origin + '/code.html?t=' + sl.token);
    const editBtn = `<button class="btn-sm" style="border-color:rgba(245,159,11,0.3);color:var(--accent);"
      data-action="edit-slot" data-id="${sl.id}" data-email="${escapeHtml(sl.account_email||'')}">تعديل</button>`;
    return `
      <div class="card">
        <div class="card-row">
          <div class="card-left">
            <div class="card-icon">🔗</div>
            <div class="card-info">
              <div class="card-name">${escapeHtml(sl.label || 'رابط')}</div>
              <div class="card-meta">${escapeHtml(sl.account_email || '')} ${sl.used_at ? '<span class="pill used">مستعمل</span>' : ''}</div>
            </div>
          </div>
          <div class="card-actions">
            ${editBtn}
            <button class="btn-sm" data-action="copy-link" data-url="${escapeHtml(slotUrl)}">نسخ الرابط</button>
            <button class="btn-sm danger" data-action="delete-slot" data-id="${sl.id}">حذف</button>
          </div>
        </div>
        <div class="webhook-row">
          <div class="webhook-url">${escapeHtml(slotUrl)}</div>
          <button class="btn-sm" data-action="copy-webhook" data-url="${escapeHtml(slotUrl)}">نسخ</button>
        </div>
      </div>`;
  }).join('');
}

function copyLink(url) {
  copyText(url, 'تم نسخ الرابط ✓');
}

function openModal(id) { document.getElementById(id).classList.add('open'); }
function closeModal(id) { document.getElementById(id).classList.remove('open'); }

let ownMailCfg = null;
async function loadOwnMailConfig() {
  try { const r = await apiFetch('/api/ownmail/config'); ownMailCfg = r.ok ? await r.json() : null; } catch { ownMailCfg = null; }
  updateOwnAvailability();
}
function updateOwnAvailability() {
  const p = document.getElementById('mb-provider').dataset.value;
  const ready = !!(ownMailCfg && ownMailCfg.available);
  const soon = document.getElementById('mb-own-soon');
  if (soon) soon.style.display = p === 'ownmail' && !ready ? 'block' : 'none';
  const btn = document.getElementById('mb-add-btn');
  if (btn) btn.disabled = p === 'ownmail' && !ready;
}
// ربط سلة
async function loadSalla() {
  const r = await apiFetch('/api/salla/status'); if (!r.ok) return;
  const d = await r.json();
  const linked = d.stores.length > 0;
  const st = document.getElementById('salla-store-state');
  st.innerHTML = linked
    ? d.stores.map(x => `<span class="badge badge-green">✓ متجر سلة رقم ${escapeHtml(x.merchant_id)} مربوط</span>`).join(' ')
    : (d.available ? 'ثبّت تطبيق «مستر تن اكس» من متجر تطبيقات سلة، وافتحه من داخل لوحة سلة. كل الربط يتم هناك، بدون أكواد.' : 'التطبيق قيد المراجعة عند سلة — قريباً.');
  document.getElementById('salla-map').style.display = linked ? 'block' : 'none';
  if (!linked) return;
  const mb = document.getElementById('salla-mb');
  mb.innerHTML = mailboxCache.map(m => `<option value="${m.id}">${escapeHtml(m.email)}</option>`).join('');
  document.getElementById('salla-nomb').style.display = mailboxCache.length ? 'none' : 'block';
  mb.onchange = () => { const m = mailboxCache.find(x => x.id === mb.value); if (m) document.getElementById('salla-acc').value = m.email; };
  mb.onchange();
  // المنتجات مجمّعة: كل منتج وحساباته بالترتيب، مع كم مستخدم دخل كل حساب
  const groups = new Map();
  for (const p of d.products) { if (!groups.has(p.salla_product_id)) groups.set(p.salla_product_id, []); groups.get(p.salla_product_id).push(p); }
  let html = '';
  for (const [pid, accs] of groups) {
    const current = accs.find(a => !a.capacity || a.used < a.capacity);
    const title = escapeHtml(accs[0].label || 'منتج');
    html += `<div class="sp-group"><div class="sp-head"><span>${title} <span class="modal-hint" style="padding:0;background:none;border:0" dir="ltr">#${escapeHtml(pid)}</span></span>
      <button class="btn-sm accent" onclick="sallaAddAccountFor('${escapeHtml(pid)}','${escapeHtml(accs[0].label || '').replace(/'/g, '')}')">+ حساب ثاني</button></div>`;
    for (const a of accs) {
      const full = a.capacity && a.used >= a.capacity;
      const badge = full ? '<span class="sp-badge full">ممتلئ</span>' : (a === current ? '<span class="sp-badge now">الحالي</span>' : '<span class="sp-badge">ينتظر</span>');
      html += `<div class="sp-acc"><div><div class="em">${escapeHtml(a.account_email)}</div>
        <div class="modal-hint" style="padding:0;background:none;border:0;margin:2px 0 0">${a.used} ${a.capacity ? 'من ' + a.capacity : '(بدون حد)'} مستخدم</div></div>
        <div style="display:flex;gap:6px;align-items:center">${badge}<button class="btn-sm danger" onclick="sallaDelProduct('${a.id}')">حذف</button></div></div>`;
    }
    if (!current) html += '<div class="modal-hint" style="margin-top:8px;color:#f87171">كل الحسابات امتلأت. أضف حساب ثاني، والعملاء اللي ينتظرون يوصلهم رابطهم تلقائي.</div>';
    else if (accs.every(a => a.capacity)) {
      const left = accs.reduce((n, a) => n + Math.max(0, a.capacity - a.used), 0);
      if (left <= 5) html += `<div class="modal-hint" style="margin-top:8px;color:#fbbf24">⚠️ باقي ${left} ${left === 1 ? 'مكان' : 'أماكن'} بس في حسابات هذا المنتج. أضف حساب ثاني قبل ما تمتلئ.</div>`;
    }
    html += '</div>';
  }
  document.getElementById('salla-products').innerHTML = html;
  loadSallaCatalog();
}
// قائمة منتجات المتجر من سلة؛ لو ما جات (صلاحية ناقصة مثلاً) تبقى خانة رقم المنتج
async function loadSallaCatalog() {
  const sel = document.getElementById('salla-pick'), manual = document.getElementById('salla-pid-wrap');
  const r = await apiFetch('/api/salla/catalog').catch(() => null);
  const list = r && r.ok ? ((await r.json().catch(() => ({}))).products || []) : [];
  if (!list.length) { sel.parentElement.style.display = 'none'; manual.style.display = 'block'; return; }
  sel.innerHTML = '<option value="">اختر المنتج…</option>' +
    list.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name || 'منتج')} — #${escapeHtml(p.id)}</option>`).join('');
  sel.parentElement.style.display = 'block'; manual.style.display = 'none';
  sel.onchange = () => {
    const p = list.find(x => x.id === sel.value);
    document.getElementById('salla-pid').value = sel.value;
    if (p) document.getElementById('salla-label').value = p.name;
  };
}
async function openSalla() { openModal('salla-modal'); if (!mailboxCache.length) await loadMailboxes(); loadSalla(); }
async function sallaAddProduct() {
  const v = id => document.getElementById(id).value;
  const err = document.getElementById('salla-err'); err.style.display = 'none';
  const m = mailboxCache.find(x => x.id === v('salla-mb'));
  if (m) document.getElementById('salla-acc').value = m.email;
  if (!v('salla-pid').trim()) { err.textContent = 'اختر المنتج'; err.style.display = 'block'; return; }
  if (!v('salla-pass')) { err.textContent = 'باسورد الحساب مطلوب'; err.style.display = 'block'; return; }
  const r = await apiFetch('/api/salla/products', { method: 'POST', body: JSON.stringify({
    salla_product_id: v('salla-pid').trim(), mailbox_id: v('salla-mb'), label: v('salla-label').trim(), capacity: Number(v('salla-cap')) || 0,
    account_email: v('salla-acc').trim(), account_password: v('salla-pass') }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { err.textContent = d.message || 'تعذّر الربط. تأكد من البيانات.'; err.style.display = 'block'; return; }
  document.getElementById('salla-pid').value = ''; document.getElementById('salla-pass').value = '';
  document.getElementById('salla-pick').value = ''; document.getElementById('salla-label').value = ''; document.getElementById('salla-cap').value = '';
  toast(d.pending_served ? `تم ربط المنتج ✓ — وصلت روابط ${d.pending_served} زبون كانوا ينتظرون` : 'تم ربط المنتج ✓'); loadSalla();
}
// يضيف حساب جديد لنفس المنتج: يعبّي المنتج ويوديه للنموذج
function sallaAddAccountFor(pid, label) {
  const sel = document.getElementById('salla-pick');
  document.getElementById('salla-pid').value = pid;
  document.getElementById('salla-label').value = label;
  if (sel && [...sel.options].some(o => o.value === pid)) sel.value = pid;
  else { document.getElementById('salla-pid-wrap').style.display = 'block'; }
  document.getElementById('salla-pass').value = '';
  document.getElementById('salla-mb').focus();
  toast('اختر الإيميل الجديد وحط باسورده ✓', 3500);
}
async function sallaDelProduct(id) {
  if (!confirm('حذف هالحساب من المنتج؟ الروابط اللي انعطت للزباين تبقى شغالة.')) return;
  await apiFetch('/api/salla/products/' + id, { method: 'DELETE' }); loadSalla();
}

let ownTimer = null;
// مربع واحد: آخر كود وصل للإيميل (رسايلنا نحن للزبون ما نعرضها)
async function renderOwnMessages(mailboxId) {
  const box = document.getElementById('own-messages');
  const r = await apiFetch('/api/mailboxes/' + mailboxId + '/messages').catch(() => null);
  if (!r || !r.ok) return;
  const list = await r.json();
  const codeOf = m => ((`${m.subject || ''} ${m.body || ''}`).match(/(?<![\d#])\d{4,8}(?!\d)/) || [])[0];
  const hit = list.filter(m => !/@mr10x\.co\b/i.test(m.from_addr || ''))
    .sort((x, y) => (y.received_at || 0) - (x.received_at || 0)).find(codeOf);
  if (!hit) { box.innerHTML = '<div class="own-codebox empty">ما وصل كود للحين… أول ما يوصل يطلع هنا</div>'; return; }
  const code = codeOf(hit);
  box.innerHTML = `<div class="own-codebox"><div class="own-code">${escapeHtml(code)}</div>
    <div class="modal-hint">${new Date(hit.received_at * 1000).toLocaleString('ar-SA')}</div>
    <button type="button" class="btn-sm accent" id="own-code-copy">نسخ الكود</button></div>`;
  document.getElementById('own-code-copy').onclick = () => copyText(code, 'تم نسخ الكود ✓');
}
async function openOwnMessages(mailboxId, justCreated, emailHint) {
  if (!mailboxCache.find(m => m.id === mailboxId)) await loadMailboxes();
  const mb = mailboxCache.find(m => m.id === mailboxId) || {};
  const email = mb.email || emailHint || '';
  document.getElementById('own-email').textContent = email;
  document.getElementById('own-gen-email').value = email;
  document.getElementById('own-title').textContent = justCreated ? 'إيميلك الجديد جاهز ✓' : 'إيميل Mr10x';
  document.getElementById('own-copy').onclick = () => copyText(email, 'تم نسخ الإيميل ✓');
  const gen = document.getElementById('own-gen');
  gen.querySelector('.mb-gen-err').style.display = 'none';
  const btn = document.getElementById('own-gen-btn');
  btn.onclick = async () => { await generateLinks(btn, mailboxId); if (gen.querySelector('.mb-gen-err').style.display !== 'block') { closeModal('own-modal'); } };
  document.getElementById('own-messages').innerHTML = '<div class="modal-hint">جاري التحميل…</div>';
  openModal('own-modal');
  await renderOwnMessages(mailboxId);
  clearInterval(ownTimer);
  ownTimer = setInterval(() => {
    if (!document.getElementById('own-modal').classList.contains('open')) { clearInterval(ownTimer); return; }
    renderOwnMessages(mailboxId);
  }, 5000);
}

// «مساعد الربط» — Claude يعلّم المتجر يربط إيميله خطوة بخطوة، وإذا ما انحلت يوجهه للواتساب
let assistHistory = [];
let assistAvailable = null;
const WA_LINK = 'https://wa.me/966580198626';
function assistRender() {
  const log = document.getElementById('assist-log');
  const linkify = t => escapeHtml(t).replace(/https?:\/\/[^\s<>"']+/g, u => `<a href="${u}" target="_blank" rel="noopener noreferrer nofollow" style="color:var(--accent);word-break:break-all">${u}</a>`);
  const fmt = t => linkify(t).replace(/\*\*([^*\n]{1,200})\*\*/g, '<b>$1</b>');
  log.innerHTML = assistHistory.map(m => `<div class="assist-msg ${m.role === 'user' ? 'me' : 'bot'}">${fmt(m.content)}</div>`).join('');
  log.scrollTop = log.scrollHeight;
}
async function openAssistant() {
  openModal('assist-modal');
  if (assistAvailable === null) {
    try { const r = await apiFetch('/api/assistant/config'); assistAvailable = r.ok && (await r.json()).available; } catch { assistAvailable = false; }
  }
  if (!assistHistory.length) {
    assistHistory = [{ role: 'assistant', content: assistAvailable
      ? 'هلا! 👋 قل لي وش نوع إيميلك (Gmail، Outlook، Yahoo، تيمب ميل…) ووين وقفت، وأعلمك خطوة بخطوة.'
      : 'المساعد مو متاح الحين. كلمنا واتساب ونربطه معك: ' + WA_LINK }];
  }
  document.getElementById('assist-input').disabled = !assistAvailable;
  document.getElementById('assist-send').disabled = !assistAvailable;
  assistRender();
  if (assistAvailable) document.getElementById('assist-input').focus();
}
async function sendAssistant() {
  const input = document.getElementById('assist-input');
  const btn = document.getElementById('assist-send');
  const text = input.value.trim();
  if (!text || btn.disabled) return;
  input.value = '';
  assistHistory.push({ role: 'user', content: text });
  assistRender();
  btn.disabled = true; btn.textContent = '…';
  try {
    const r = await apiFetch('/api/assistant', { method: 'POST', body: JSON.stringify({ messages: assistHistory.slice(-12) }) });
    const d = await r.json().catch(() => ({}));
    assistHistory.push({ role: 'assistant', content: r.ok ? d.reply : (d.message || 'صار خطأ. كلمنا واتساب: ' + WA_LINK) });
  } catch {
    assistHistory.push({ role: 'assistant', content: 'ما قدرت أوصل للمساعد. كلمنا واتساب: ' + WA_LINK });
  } finally {
    btn.disabled = false; btn.textContent = 'إرسال';
    assistRender();
  }
}

function pickProvider(p) {
  const row = document.getElementById('mb-provider');
  row.dataset.value = p;
  row.querySelectorAll('.prov-btn').forEach(b => b.classList.toggle('active', b.dataset.prov === p));
  document.getElementById('mb-email').placeholder = p === 'outlook' ? 'shop@outlook.com' : p === 'other' ? 'shop@yourdomain.com' : p === 'tempmail' ? 'shop@mailto.plus' : p === 'totp' ? 'account@example.com' : 'shop@gmail.com';
  const hint = document.getElementById('mb-other-hint');
  if (hint) hint.style.display = p === 'other' ? 'block' : 'none';
  const thint = document.getElementById('mb-temp-hint');
  if (thint) thint.style.display = p === 'tempmail' ? 'block' : 'none';
  const ohint = document.getElementById('mb-own-hint');
  if (ohint) ohint.style.display = p === 'ownmail' ? 'block' : 'none';
  const ef = document.getElementById('mb-email-field');
  if (ef) ef.style.display = p === 'ownmail' ? 'none' : '';
  for (const id of ['mb-warn', 'mb-general-hint']) { const el = document.getElementById(id); if (el) el.style.display = p === 'ownmail' || p === 'totp' ? 'none' : ''; }
  const addBtn = document.getElementById('mb-add-btn');
  if (addBtn) addBtn.textContent = p === 'ownmail' ? 'توليد الإيميل ✨' : 'إضافة الصندوق';
  updateOwnAvailability();
  const ahint = document.getElementById('mb-totp-hint');
  if (ahint) ahint.style.display = p === 'totp' ? 'block' : 'none';
}

function openAddMailbox() {
  document.getElementById('mb-email').value = '';
  document.getElementById('mb-label').value = '';
  document.getElementById('mb-err').style.display = 'none';
  document.getElementById('mb-ok').style.display = 'none';
  pickProvider('gmail');
  openModal('add-mailbox-modal');
  loadOwnMailConfig();
}

// Handle URL params on load
document.addEventListener('DOMContentLoaded', () => {
  const params = new URLSearchParams(window.location.search);
  if (params.get('register') === '1') {
    if (!isRegister) toggleAuthMode();
  }
  const oauthOk = params.get('gmail_connected') === '1' || params.get('outlook_connected') === '1';
  const oauthErr = params.get('gmail_error') || params.get('outlook_error');
  if (!TOKEN && !EMBED && (oauthOk || oauthErr)) {
    const box = document.getElementById('oauth-done');
    document.getElementById('oauth-done-title').textContent = oauthOk ? 'تم ربط الإيميل ✓' : 'ما تم الربط';
    document.getElementById('oauth-done-text').textContent = oauthOk
      ? 'تقدر تقفل هالصفحة وترجع للوحتك.' : ('السبب: ' + oauthErr + ' — اقفل الصفحة وحاول مرة ثانية من لوحتك.');
    box.style.display = 'flex';
    history.replaceState({}, '', location.pathname);
  } else if (params.get('gmail_connected') === '1') {
    toast('تم ربط Gmail بنجاح ✓');
    window.history.replaceState({}, '', window.location.pathname);
  }
  if (params.get('outlook_connected') === '1') {
    toast('تم ربط Outlook بنجاح ✓');
    history.replaceState({}, '', location.pathname);
  }
  if (params.get('outlook_error')) {
    toast('فشل ربط Outlook: ' + params.get('outlook_error'));
    history.replaceState({}, '', location.pathname);
  }
  if (params.get('gmail_error')) {
    toast('فشل ربط Gmail: ' + params.get('gmail_error'));
    window.history.replaceState({}, '', window.location.pathname);
  }

  // ── Event delegation for mailbox buttons ──
  const mailboxList = document.getElementById('mailboxes-list');
  if (mailboxList) {
    mailboxList.addEventListener('click', e => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === 'connect-gmail')    connectGmail(id);
      if (action === 'disconnect-gmail') disconnectGmail(id);
      if (action === 'connect-imap')     openImapModal(id);
      if (action === 'connect-outlook')    connectOutlook(id);
      if (action === 'disconnect-outlook') disconnectOutlook(id);
      if (action === 'disconnect-imap')  disconnectImap(id);
      if (action === 'connect-temp')     openTempModal(id);
      if (action === 'disconnect-temp')  disconnectTemp(id);
      if (action === 'connect-totp')     openTotpModal(id);
      if (action === 'own-messages')     openOwnMessages(id);
      if (action === 'disconnect-totp')  disconnectTotp(id);
      if (action === 'delete-mailbox')   deleteMailbox(id);
    });
  }

  // ── Event delegation for slot buttons ──
  const slotsList = document.getElementById('slots-list');
  if (slotsList) {
    slotsList.addEventListener('click', e => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const { action, id, url, email } = btn.dataset;
      if (action === 'edit-slot')    openEditSlot(id, email || '', '');
      if (action === 'copy-link')    copyLink(url);
      if (action === 'copy-webhook') copyWebhook(url);
      if (action === 'delete-slot')  deleteSlot(id);
    });
  }
});

async function addMailbox() {
  const email = document.getElementById('mb-email').value.trim();
  const label = document.getElementById('mb-label').value.trim();
  const errEl = document.getElementById('mb-err');
  const okEl = document.getElementById('mb-ok');
  errEl.style.display = 'none';
  okEl.style.display = 'none';

  const provider = document.getElementById('mb-provider').dataset.value;
  if (!email && provider !== 'ownmail') { errEl.textContent = 'البريد مطلوب'; errEl.style.display = 'block'; return; }

  try {
    const r = await apiFetch('/api/mailboxes', {
      method: 'POST',
      body: JSON.stringify({ email, label, provider })
    });
    const data = await r.json();
    if (!r.ok) { errEl.textContent = data.error || 'فشل الإضافة'; errEl.style.display = 'block'; return; }
    if (provider === 'ownmail') {
      closeModal('add-mailbox-modal');
      await loadMailboxes();
      openOwnMessages(data.id, true, data.email);
      return;
    }
    okEl.style.display = 'block';
    setTimeout(() => { closeModal('add-mailbox-modal'); loadMailboxes(); }, 1200);
  } catch(e) {
    errEl.textContent = 'تعذر الاتصال بالسيرفر';
    errEl.style.display = 'block';
  }
}

async function deleteMailbox(id) {
  if (!confirm('حذف الصندوق وكل روابطه؟ بعدها تقدر تضيف صندوق ثاني (تطبيق ثاني).')) return;
  const r = await apiFetch('/api/mailboxes/' + id, { method: 'DELETE' });
  if (r.ok) {
    toast('تم حذف الصندوق ✓');
  } else {
    toast('فشل الحذف — حاول مرة أخرى');
  }
  loadAll();
}

function copyWebhook(url) {
  copyText(url, 'تم نسخ رابط الـ Webhook ✓');
}

function autoFillSlotEmail() {
  const sel = document.getElementById('slot-mailbox');
  const emailInput = document.getElementById('slot-account-email');
  if (!sel || !emailInput) return;
  const chosen = mailboxCache.find(m => m.id === sel.value);
  if (chosen) emailInput.value = String(chosen.email || '');
}

function openAddSlot(listId) {
  if (!mailboxCache.length) { toast('أضف صندوق إيميل أولاً'); return; }
  const sel = document.getElementById('slot-mailbox');
  const mbType = m => (m.ms_connected || m.provider === 'outlook' || (!m.provider && /@(outlook|hotmail|live|msn)\.[a-z.]+$/i.test(m.email || ''))) ? 'Outlook' : (m.provider === 'other' ? 'إيميل آخر' : m.provider === 'tempmail' ? 'تيمب ميل' : m.provider === 'totp' ? 'تطبيق مصادقة' : m.provider === 'ownmail' ? 'إيميل Mr10x' : 'Gmail');
  sel.innerHTML = mailboxCache.map(m => `<option value="${m.id}">${escapeHtml(m.email)} (${mbType(m)})</option>`).join('');
  const ls = document.getElementById('slot-list');
  ls.innerHTML = '<option value="">بدون قائمة</option>' + listsCache.map(l => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join('');
  ls.value = (typeof listId === 'string' && listsCache.some(l => l.id === listId)) ? listId : '';
  document.getElementById('slot-label').value = '';
  document.getElementById('slot-account-pass').value = '';
  document.getElementById('slot-count').value = '1';
  document.getElementById('slot-err').style.display = 'none';
  autoFillSlotEmail();
  openModal('add-slot-modal');
}

async function addSlot() {
  const mailbox_id = document.getElementById('slot-mailbox').value;
  const label = document.getElementById('slot-label').value.trim();
  const account_email = document.getElementById('slot-account-email').value.trim();
  const account_password = document.getElementById('slot-account-pass').value;
  const count = document.getElementById('slot-count').value;
  const errEl = document.getElementById('slot-err');
  errEl.style.display = 'none';

  if (!label) { errEl.textContent = 'اسم الزبون مطلوب'; errEl.style.display = 'block'; return; }
  if (!account_email || !account_password.trim()) { errEl.textContent = 'إيميل الحساب وكلمة مرور الحساب مطلوبة.'; errEl.style.display = 'block'; return; }

  const r = await apiFetch('/api/slots', {
    method: 'POST',
    body: JSON.stringify({ mailbox_id, label, count: Number(count), account_email, account_password, list_id: document.getElementById('slot-list').value || undefined })
  });
  const data = await r.json();
  if (!r.ok) {
    errEl.textContent = data.message || data.error;
    errEl.style.display = 'block';
    // عند انتهاء التجربة المجانية، وجّه لصفحة الاشتراك/الدفع
    if (data.error === 'trial_limit' || data.error === 'trial_expired') {
      const sub = document.getElementById('trial-subscribe-link');
      if (sub) { sub.textContent = 'اشترك الآن'; }
    }
    return;
  }
  closeModal('add-slot-modal');
  const madeInList = !!document.getElementById('slot-list').value;
  mbOpen.add(mailbox_id); mbTab[mailbox_id] = 'new';
  loadLists();
  loadSlots();
  toast(`تم إنشاء ${data.length} رابط ✓`);
}

function openEditSlot(id, email, pass) {
  document.getElementById('edit-slot-id').value = id;
  document.getElementById('edit-account-email').value = email || '';
  document.getElementById('edit-account-pass').value = pass || '';
  document.getElementById('edit-slot-err').style.display = 'none';
  openModal('edit-slot-modal');
}

async function saveSlotEdit() {
  const id = document.getElementById('edit-slot-id').value;
  const account_email = document.getElementById('edit-account-email').value.trim();
  const account_password = document.getElementById('edit-account-pass').value;
  const errEl = document.getElementById('edit-slot-err');
  errEl.style.display = 'none';

  const r = await apiFetch('/api/slots/' + id, {
    method: 'PATCH',
    body: JSON.stringify({ account_email, account_password })
  });
  if (!r.ok) { errEl.textContent = 'فشل الحفظ'; errEl.style.display = 'block'; return; }
  closeModal('edit-slot-modal');
  loadSlots();
  toast('تم حفظ البيانات ✓');
}

async function deleteSlot(id) {
  await apiFetch('/api/slots/' + id, { method: 'DELETE' });
  loadSlots();
}

// ── داخل لوحة سلة ──
function embedFail(msg) {
  const el = document.getElementById('embed-wait');
  if (el) el.innerHTML = '<div style="font-size:17px;font-weight:800;margin-bottom:8px">' + escapeHtml(msg) + '</div>' +
    '<div>حدّث الصفحة، وإذا تكررت <a href="https://wa.me/966580198626" target="_blank" rel="noopener" style="color:#25D366;font-weight:700">كلمنا واتساب 💬</a></div>';
}
// ما نعيد التحميل تلقائي (ممكن يدور بدون توقف): نعرض زر، والتاجر يضغطه فتعطينا سلة رمز جديد
function embedRefresh() {
  TOKEN = null;
  document.getElementById('dashboard-screen').style.display = 'none';
  const el = document.getElementById('embed-wait');
  el.style.display = 'flex';
  el.innerHTML = '<div style="font-size:17px;font-weight:800;margin-bottom:12px">انتهت الجلسة</div>' +
    '<button class="btn-sm accent" id="embed-retry">افتح من جديد</button>';
  document.getElementById('embed-retry').onclick = () => {
    const em = window.Salla && window.Salla.embedded;
    try { em.auth.refresh(); } catch { location.reload(); }
  };
}
async function bootEmbedded() {
  document.body.classList.add('embed');
  document.getElementById('auth-screen').style.display = 'none';
  document.getElementById('embed-wait').style.display = 'flex';
  let em = null;
  try {
    // مكتبة سلة تقرأ process.env في المتصفح؛ نعرّفها عشان فحص مصدر الرسائل يشتغل
    if (!window.process) window.process = { env: { NODE_ENV: 'production' } };
    await new Promise((ok, bad) => {
      const sc = document.createElement('script');
      sc.src = 'vendor/salla-embedded-sdk.js'; sc.onload = ok; sc.onerror = bad;
      document.head.appendChild(sc);
    });
    em = window.Salla && window.Salla.embedded;
    await em.init();
    const r = await fetch(API + '/api/salla/embedded-login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: em.auth.getToken() || '' })
    });
    if (r.status === 401) { try { em.ready(); } catch {} embedRefresh(); return; }
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.token) throw new Error('login');
    TOKEN = d.token;
    em.ready();
    try { em.page.setTitle('Mr10x'); } catch {}
    document.getElementById('embed-wait').style.display = 'none';
    showDashboard(d.name);
    loadAll();
    // بعد ما يرجع من نافذة قوقل/مايكروسوفت نحدّث الصناديق
    let last = 0;
    window.addEventListener('focus', () => { if (TOKEN && Date.now() - last > 3000) { last = Date.now(); loadAll(); } });
  } catch {
    try { if (em) em.ready(); } catch {}
    embedFail('تعذّر فتح Mr10x من داخل سلة');
  }
}

// ── Init ──
if (EMBED) {
  bootEmbedded();
} else if (TOKEN) {
  apiFetch('/api/me').then(async r => {
    if (r.ok) {
      const me = await r.json();
      LS.setItem('mr10x_name', me.name || '');
      showDashboard(me.name);
      loadAll();
    } else {
      LS.removeItem('mr10x_token');
      LS.removeItem('mr10x_name');
      TOKEN = null;
    }
  }).catch(() => {});
}

document.addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    const _vb = document.getElementById('verify-box'); const verifyBoxVisible = _vb && _vb.style.display !== 'none';
    if (verifyBoxVisible) return;
    if (document.getElementById('auth-screen').style.display !== 'none') submitAuth();
  }
  if (e.key === 'Escape') {
    document.querySelectorAll('.modal-overlay.open').forEach(m => m.classList.remove('open'));
  }
});

// ── Lists ──────────────────────────────────────────────────────────────────
let listsCache = [];
let slotsCache = [];

async function loadLists() {
  const r = await apiFetch('/api/lists');
  if (!r.ok) return;
  listsCache = await r.json();
  renderLists();
}

function slotUrlOf(sl) { return sl.url || (window.location.origin + '/code.html?t=' + sl.token); }

function renderListGroups(slots) {
  if (!slots.length) return '<div class="grp-empty">لا توجد روابط في هذه القائمة بعد</div>';
  // group by mailbox email, keep a stable order (oldest link first inside each email)
  const groups = new Map();
  [...slots].sort((a, b) => (a.created_at || 0) - (b.created_at || 0)).forEach(sl => {
    const key = sl.mailbox_email || '—';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(sl);
  });
  return [...groups.entries()].map(([email, items]) => {
    const fresh = items.filter(x => !x.used_at).length;
    return `
      <div class="grp">
        <div class="grp-hd">
          <div class="grp-email">${escapeHtml(email)}</div>
          <button class="btn-sm" data-action="copy-fresh" data-email="${escapeHtml(email)}">نسخ الجديدة (${fresh})</button>
        </div>
        ${items.map(sl => `
          <div class="lk ${sl.used_at ? 'used' : ''}">
            <span class="pill ${sl.used_at ? 'used' : 'new'}">${sl.used_at ? 'مستعمل' : 'جديد'}</span>
            <div class="lk-url" title="${escapeHtml(sl.label || '')}">${escapeHtml(slotUrlOf(sl))}</div>
            <button class="btn-sm" data-action="copy-link" data-url="${escapeHtml(slotUrlOf(sl))}">نسخ</button>
            <button class="btn-sm" data-action="toggle-used" data-id="${sl.id}" data-used="${sl.used_at ? '1' : '0'}">${sl.used_at ? 'رجّعه جديد' : 'علّمه مستعمل'}</button>
          </div>`).join('')}
      </div>`;
  }).join('');
}

function renderLists() {
  const wrap = document.getElementById('lists-wrap');
  if (!wrap) return;
  const countEl = document.getElementById('lists-count');
  if (countEl) countEl.textContent = listsCache.length ? `${listsCache.length} قائمة` : '';
  const unlisted = slotsCache.filter(sl => !sl.list_id || !listsCache.some(l => l.id === sl.list_id));
  if (!listsCache.length && !unlisted.length) return; // keep the empty state from the HTML

  const card = (id, name, slots, own) => {
    const used = slots.filter(x => x.used_at).length;
    const pct = slots.length ? Math.round(used / slots.length * 100) : 0;
    return `
      <details class="list-card" open data-list="${id}">
        <summary>
          <div>
            <div class="list-name">${escapeHtml(name)}</div>
            <div class="list-prog">${used} مستعمل من ${slots.length} رابط</div>
            <div class="list-bar"><i style="width:${pct}%"></i></div>
          </div>
          ${own ? `<div class="list-actions">
            <button class="btn-sm" data-action="list-add" data-id="${id}">+ رابط</button>
            <button class="btn-sm" data-action="list-rename" data-id="${id}" data-name="${escapeHtml(name)}">تسمية</button>
            <button class="btn-sm danger" data-action="list-delete" data-id="${id}" data-name="${escapeHtml(name)}">حذف</button>
          </div>` : ''}
        </summary>
        <div class="list-body">${renderListGroups(slots)}</div>
      </details>`;
  };

  wrap.innerHTML =
    listsCache.map(l => card(l.id, l.name, slotsCache.filter(sl => sl.list_id === l.id), true)).join('') +
    (unlisted.length ? card('', 'روابط بدون قائمة', unlisted, false) : '');
}

function openListModal(id, name) {
  document.getElementById('list-edit-id').value = id || '';
  document.getElementById('list-name').value = name || '';
  document.getElementById('list-modal-title').textContent = id ? 'تسمية القائمة' : 'قائمة جديدة';
  document.getElementById('list-err').style.display = 'none';
  openModal('list-modal');
  setTimeout(() => document.getElementById('list-name').focus(), 50);
}

async function saveList() {
  const id = document.getElementById('list-edit-id').value;
  const name = document.getElementById('list-name').value.trim();
  const errEl = document.getElementById('list-err');
  errEl.style.display = 'none';
  if (!name) { errEl.textContent = 'اكتب اسم القائمة'; errEl.style.display = 'block'; return; }
  const r = await apiFetch(id ? '/api/lists/' + id : '/api/lists', { method: id ? 'PATCH' : 'POST', body: JSON.stringify({ name }) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { errEl.textContent = data.message || data.error || 'تعذّر الحفظ'; errEl.style.display = 'block'; return; }
  closeModal('list-modal');
  await loadLists();
  toast(id ? 'تم تغيير الاسم ✓' : 'تم إنشاء القائمة ✓');
}

async function toggleUsed(id, makeUsed) {
  const r = await apiFetch('/api/slots/' + id + '/used', { method: 'PATCH', body: JSON.stringify({ used: makeUsed }) });
  if (r.ok) loadSlots(); else toast('تعذّر التحديث');
}

document.addEventListener('DOMContentLoaded', () => {
  const wrap = document.getElementById('lists-wrap');
  if (!wrap) return;
  wrap.addEventListener('click', async e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    e.preventDefault(); // buttons live inside <summary>
    const { action, id, url, name, email } = btn.dataset;
    if (action === 'copy-link') copyLink(url);
    else if (action === 'toggle-used') toggleUsed(id, btn.dataset.used !== '1');
    else if (action === 'list-add') openAddSlot(id);
    else if (action === 'list-rename') openListModal(id, name);
    else if (action === 'list-delete') {
      if (!confirm(`حذف القائمة «${name}»؟ الروابط ما تنحذف، بس تصير بدون قائمة.`)) return;
      const r = await apiFetch('/api/lists/' + id, { method: 'DELETE' });
      if (r.ok) { await loadLists(); await loadSlots(); toast('تم حذف القائمة'); }
    } else if (action === 'copy-fresh') {
      const card = btn.closest('.list-card');
      const lid = card ? card.dataset.list : '';
      const urls = slotsCache.filter(sl => (lid ? sl.list_id === lid : (!sl.list_id || !listsCache.some(l => l.id === sl.list_id))) && (sl.mailbox_email || '—') === email && !sl.used_at).map(slotUrlOf);
      if (!urls.length) { toast('ما فيه روابط جديدة'); return; }
      copyText(urls.join('\n'), `تم نسخ ${urls.length} رابط ✓`);
    }
  });
});


// ── Mailbox cards: click an email to see its new / used links ───────────────
let sellerPlan = '';
const mbOpen = new Set();
const mbTab = {};

function decorateMailboxCards() {
  document.querySelectorAll('#mailboxes-list .mb-links').forEach(box => {
    const id = box.dataset.mb;
    const mine = slotsCache.filter(sl => sl.mailbox_id === id);
    const fresh = mine.filter(x => !x.used_at), used = mine.filter(x => x.used_at);
    const open = mbOpen.has(id), tab = mbTab[id] || 'new';
    const shown = tab === 'used' ? used : fresh;
    box.innerHTML = `
      <div class="mb-sum" data-action="mb-toggle" data-id="${id}">
        <span class="pill new">${fresh.length} جديد</span>
        <span class="pill used">${used.length} مستعمل</span>
        <span class="mb-hint">${open ? 'إخفاء الروابط' : 'اضغط لعرض الروابط'}</span>
        <i class="mb-chev ${open ? 'open' : ''}">⌄</i>
      </div>
      <div class="mb-body ${open ? 'open' : ''}">
        <div class="mb-gen">
          <div class="mb-gen-t">+ إضافة روابط لهذا الإيميل${sellerPlan === 'plan1' ? ` <span class="mb-left">باقي لك ${Math.max(0, 3 - mine.length)} من 3 روابط</span>` : ''}</div>
          <div class="mb-gen-row">
            <div><label>كم رابط؟</label><input type="number" min="1" max="${sellerPlan === 'plan1' ? Math.max(1, 3 - mine.length) : 50}" value="${sellerPlan === 'plan1' ? Math.max(1, 3 - mine.length) : 5}" dir="ltr" data-f="count"></div>
            <div><label>إيميل الحساب (اللي يدخل فيه الزبون)</label><input type="email" dir="ltr" data-f="email" value="${escapeHtml(mbEmailOf(id))}"></div>
            <div><label>باسورد الحساب <span style="color:#f87171">*</span></label><input type="text" dir="ltr" autocomplete="off" data-f="pass" placeholder="مطلوب" required></div>
            <div><label>اسم (اختياري)</label><input type="text" data-f="label" placeholder="مثلاً: نتفليكس"></div>
          </div>
          <button class="mb-gen-go" data-action="mb-gen" data-id="${id}">ولّد الروابط</button>
          <div class="mb-gen-err"></div>
        </div>
        <div class="mb-tabs">
          <button class="mb-tab ${tab === 'new' ? 'on' : ''}" data-action="mb-tab" data-id="${id}" data-tab="new">جديدة (${fresh.length})</button>
          <button class="mb-tab ${tab === 'used' ? 'on' : ''}" data-action="mb-tab" data-id="${id}" data-tab="used">مستعملة (${used.length})</button>
          <span style="flex:1"></span>
          ${tab === 'new' && fresh.length ? `<button class="btn-sm" data-action="mb-copy-fresh" data-id="${id}">نسخ الجديدة</button>` : ''}
        </div>
        ${shown.length ? shown.map(sl => `
          <div class="lk ${sl.used_at ? 'used' : ''}">
            <span class="pill ${sl.used_at ? 'used' : 'new'}">${sl.used_at ? 'مستعمل' : 'جديد'}</span>
            <div class="lk-url" title="${escapeHtml(sl.label || '')}">${escapeHtml(slotUrlOf(sl))}</div>
            <button class="btn-sm" data-action="mb-copy" data-url="${escapeHtml(slotUrlOf(sl))}">نسخ</button>
            <button class="btn-sm" data-action="mb-edit" data-id="${sl.id}" data-email="${escapeHtml(sl.account_email || '')}">تعديل</button>
            <button class="btn-sm danger" data-action="mb-del" data-id="${sl.id}">حذف</button>
          </div>`).join('') : `<div class="grp-empty">${tab === 'used' ? 'ما فيه روابط مستعملة' : 'ما فيه روابط جديدة — أضف رابط'}</div>`}
      </div>`;
  });
}

document.addEventListener('DOMContentLoaded', () => {
  const wrap = document.getElementById('mailboxes-list');
  if (!wrap) return;
  wrap.addEventListener('click', e => {
    const el = e.target.closest('[data-action^="mb-"]');
    if (!el) return;
    const { action, id, tab, url } = el.dataset;
    if (action === 'mb-toggle') { mbOpen.has(id) ? mbOpen.delete(id) : mbOpen.add(id); }
    else if (action === 'mb-tab') { mbTab[id] = tab; mbOpen.add(id); }
    else if (action === 'mb-copy') { copyLink(url); return; }
    else if (action === 'mb-edit') { openEditSlot(id, el.dataset.email || '', ''); return; }
    else if (action === 'mb-del') { if (confirm('حذف هذا الرابط؟ الزبون ما يقدر يستخدمه بعدها.')) deleteSlot(id); return; }
    else if (action === 'mb-gen') { generateLinks(el, id); return; }
    else if (action === 'mb-copy-fresh') {
      const urls = slotsCache.filter(sl => sl.mailbox_id === id && !sl.used_at).map(slotUrlOf);
      if (!urls.length) { toast('ما فيه روابط جديدة'); return; }
      copyText(urls.join('\n'), `تم نسخ ${urls.length} رابط ✓`);
      return;
    }
    decorateMailboxCards();
  });
});


function mbEmailOf(id) { const m = mailboxCache.find(x => x.id === id); return m ? String(m.email || '') : ''; }

// Generate many links for one mailbox straight from its card (server caps 10 per request → batch)
async function generateLinks(btn, mailboxId) {
  const gen = btn.closest('.mb-gen');
  const v = f => gen.querySelector(`[data-f="${f}"]`).value;
  const errEl = gen.querySelector('.mb-gen-err');
  errEl.style.display = 'none';
  let want = Math.max(1, Math.min(50, Math.floor(Number(v('count'))) || 1));
  if (!v('email').trim() || !v('pass').trim()) { errEl.textContent = 'اكتب إيميل الحساب وباسورد الحساب.'; errEl.style.display = 'block'; return; }
  const body = { mailbox_id: mailboxId, label: v('label').trim() || 'رابط', account_email: v('email').trim(), account_password: v('pass') };
  btn.disabled = true; btn.textContent = 'جاري التوليد…';
  let made = 0, err = '';
  while (want > 0) {
    const n = Math.min(10, want);
    const r = await apiFetch('/api/slots', { method: 'POST', body: JSON.stringify({ ...body, count: n }) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { err = data.message || data.error || 'تعذّر التوليد'; break; }
    made += data.length; want -= n;
    if (data.length < n) break; // plan / trial limit reached
  }
  btn.disabled = false; btn.textContent = 'ولّد الروابط';
  if (err) { errEl.textContent = err; errEl.style.display = 'block'; }
  if (made) {
    mbOpen.add(mailboxId); mbTab[mailboxId] = 'new';
    await loadSlots();
    toast(`تم توليد ${made} رابط ✓`);
  }
}

// رقم دعم المتجر: يظهر للزبون في صفحة الكود
async function saveSupportPhone() {
  const el = document.getElementById('support-phone');
  const r = await apiFetch('/api/me/support-phone', { method: 'PUT', body: JSON.stringify({ support_phone: el.value }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { toast(d.message || 'الرقم غير صحيح'); return; }
  el.value = d.support_phone || '';
  toast(d.support_phone ? 'تم حفظ رقم الدعم ✓' : 'تم حذف رقم الدعم');
}
