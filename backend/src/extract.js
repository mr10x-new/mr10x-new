// ── استخراج كود OTP من عنوان + نص الإيميل ────────────────────────────────
// يغطّي: Google, Apple, Microsoft, Netflix, WhatsApp, Snapchat, Instagram,
//         Facebook, Twitter/X, Amazon, Spotify, Steam, OSN, Shahid, STC Play,
//         وغيرها — عربي وإنجليزي
//
// M-01: الترتيب مهم. أنماط «كلمة مفتاحية → كود» تُجرَّب أولاً، ثم الأنماط
// العامة. كل مرشّح يمرّ على فحص سياق يرفض أرقام الهواتف وأرقام الطلبات
// والمبالغ والسنوات والأرقام التي هي جزء من رقم أطول.

// ── كلمات مفتاحية ─────────────────────────────────────────────────────────
const KW_EN = [
  'verification', 'verify', 'confirm', 'confirmation', 'activate', 'activation',
  'otp', 'one.?time', 'passcode', 'access', 'login', 'log.?in', 'sign.?in', 'sign.?up',
  'security', 'auth(?:entication)?', 'password', 'reset', 'temporary', 'temp',
  'single.?use', 'entry', 'unlock', 'code', 'pin',
].join('|');

const KW_AR = [
  'رمز', 'كود', 'كلمة المرور', 'تحقق', 'تفعيل', 'تأكيد',
  'دخول', 'مؤقت', 'سري', 'أمان', 'الاشتراك', 'التحقق', 'التفعيل', 'رقم التحقق', 'رقم التفعيل',
].join('|');

// مرشّح: 4–8 أحرف/أرقام يحوي رقماً واحداً على الأقل (يمنع التقاط كلمات مثل ATTEMPT)
const CAND = '(?=[A-Z0-9]*\\d)([A-Z0-9]{4,8})';

// أنماط مرتّبة حسب الأولوية. كلها global ليُفحَص كل تطابق وليس الأول فقط.
const PATTERNS = [
  // 1. كلمة مفتاحية إنجليزية … كود (حتى 40 حرفاً غير رقمية بينهما)
  new RegExp(`(?:${KW_EN})\\b[^\\d\\n]{0,40}?\\b${CAND}\\b`, 'gi'),
  // 2. كود … your <keyword>  ("583921 is your verification code")
  new RegExp(`\\b${CAND}\\b[^\\d\\n]{0,20}?your\\s*(?:${KW_EN})`, 'gi'),
  // 3. كلمة مفتاحية عربية … كود رقمي
  new RegExp(`(?:${KW_AR})[^\\d\\n]{0,40}?(\\d{4,8})(?!\\d)`, 'g'),
  // 4. كود رقمي … كلمة مفتاحية عربية ("583921 هو رمز التحقق")
  new RegExp(`(?<!\\d)(\\d{4,8})(?!\\d)[^\\d\\n]{0,20}?(?:${KW_AR})`, 'g'),
  // 5. WhatsApp / Telegram: XXX-XXX (ليس جزءاً من رقم أطول)
  /(?<![\d-])\b(\d{3})[-\s](\d{3})\b(?![\s-]?\d)/g,
  // 6. بعد نقطتين مباشرةً: "code: 847291"
  new RegExp(`:\\s*${CAND}\\b`, 'gi'),
  // 7. سطر منفصل — كود وحده
  new RegExp(`^\\s*${CAND}\\s*$`, 'gim'),
  // 8. "is XXXXX" / "= XXXXX" (Apple, Microsoft, Steam)
  new RegExp(`(?:\\bis|=)\\s+${CAND}\\b`, 'gi'),
  // 9. بين علامتي تنصيص أو أقواس
  new RegExp(`["'«»【】[\\]()]\\s*${CAND}\\s*["'«»【】[\\]()]`, 'gi'),
  // 10. fallback: أي 6–8 أرقام متتالية منفصلة
  /(?<!\d)(\d{6,8})(?!\d)/g,
];

// ── فحص صحة الكود ─────────────────────────────────────────────────────────
function isValidCode(code) {
  if (!code) return false;
  const c = code.replace(/[-\s]/g, '');
  return /^\d{4,8}$/.test(c) || (/^[A-Z0-9]{6,8}$/i.test(c) && /\d/.test(c));
}

function normalizeCode(code) {
  return code.replace(/[-\s]/g, '').trim().toUpperCase();
}

const BLACKLIST = new Set([
  'HTTP', 'HTTPS', 'HTML', 'FROM', 'REPLY', 'EMAIL', 'USER', 'NAME',
  'DATE', 'MIME', 'PART', 'TEXT', 'TYPE', 'BODY', 'HELP', 'INFO',
  'CLICK', 'LINK', 'VIEW', 'READ', 'OPEN', 'MORE', 'NEXT', 'BACK',
  'SAFE', 'SECURE', 'SIGN', 'TRUE', 'NULL', 'NONE', 'FREE', 'BEST',
]);

// ── فحص السياق (M-01) ─────────────────────────────────────────────────────
// ما قبل المرشّح: هاتف / طلب / فاتورة / مبلغ / رمز عملة / علامة #
const BEFORE_REJECT = new RegExp(
  '(?:\\+|\\btel:?|\\bcall(?:\\s+us)?(?:\\s+at)?|\\bphone|\\bfax|\\bdial|\\bwhatsapp\\s+us|' +
  '\\border\\s*(?:#|no\\.?|number|id)?|\\binvoice|\\breceipt|\\bref(?:erence)?\\s*(?:#|no\\.?)?|\\btracking|\\bzip|\\bpostal|' +
  '[#$€£¥]|\\bsar|\\busd|\\baed|\\bkwd|ر\\.?س|ريال|درهم|دينار|' +
  'اتصل(?:\\s+(?:على|بنا|بـ|ب))?|هاتف|جوال|تلفون|رقم\\s+الهاتف|رقم\\s+الجوال|فاتورة|رقم\\s+الطلب|طلبك?\\s*(?:رقم|#)?|الطلب\\s*(?:رقم|#)?|تتبع|الشحنة|' +
  'www\\.|https?://)' +
  '\\s*[:#]?\\s*$', 'i');
// ما بعد المرشّح: وحدات زمنية / نِسَب / عملة / امتداد نطاق
const AFTER_REJECT = /^\s*(?:%|st\b|nd\b|rd\b|th\b|(?:minutes?|mins?|seconds?|secs?|hours?|hrs?|days?|دقيقة|دقائق|ثانية|ثوان|ساعة|ساعات|يوم|أيام)\b|(?:sar|usd|aed|ر\.?س|ريال|درهم)\b|\.(?:com|net|org|co|sa)\b)/i;

function rejectedByContext(text, start, end, code) {
  const before = text.slice(Math.max(0, start - 28), start);
  const after  = text.slice(end, end + 14);
  if (BEFORE_REJECT.test(before)) return true;
  // جزء من رقم أطول: 1-866-579-7172 / 800 850 1234 / 192.168.1.1
  if (/\d[\s\-().]{0,2}$/.test(before)) return true;
  if (/^[\s\-().]{0,2}\d/.test(after)) return true;
  if (AFTER_REJECT.test(after)) return true;
  // سنوات ونِسَب: © 2026 / 1999
  if (/^(?:19|20)\d{2}$/.test(code)) return true;
  return false;
}

// ── الدالة الرئيسية ────────────────────────────────────────────────────────
export function extractCode(subject = '', body = '') {
  const subjectClean = String(subject || '').trim();
  // strip HTML tags + script/style blocks so inline CSS numbers aren't mistaken for codes
  const bodyText = String(body || '')
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/[\u200e\u200f\u202a-\u202e]/g, ''); // bidi marks around numbers
  const fullText = `${subjectClean}\n${bodyText}`;

  // محاولة 1: Google G-XXXXXX
  {
    const m = fullText.match(/\bG-(\d{6})\b/);
    if (m) return m[1];
  }

  // محاولة 2: الأنماط بالترتيب، أول مرشّح صالح غير مرفوض بالسياق
  for (const pattern of PATTERNS) {
    pattern.lastIndex = 0;
    for (const m of fullText.matchAll(pattern)) {
      const raw = m[2] !== undefined ? m[1] + m[2] : m[1];
      if (!raw) continue;
      const code = normalizeCode(raw);
      if (!isValidCode(code) || BLACKLIST.has(code)) continue;
      // موقع المرشّح داخل النص (المجموعة الأولى)
      const idx = m.index + m[0].indexOf(m[1]);
      const end = m[2] !== undefined ? idx + m[0].length - m[0].indexOf(m[1]) : idx + m[1].length;
      if (rejectedByContext(fullText, idx, end, code)) continue;
      return code;
    }
  }

  // محاولة 3: subject عبارة عن رقم وحده (بدون سياق هاتف/طلب)
  {
    const m = subjectClean.match(/^[^\d]*(\d{4,8})[^\d]*$/);
    if (m && isValidCode(m[1])) {
      const idx = subjectClean.indexOf(m[1]);
      if (!rejectedByContext(subjectClean, idx, idx + m[1].length, m[1])) return m[1];
    }
  }

  return null;
}
