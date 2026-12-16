// «مساعد الربط»: a small chat in the store dashboard that walks a seller through linking a
// mailbox, step by step, using Claude (Anthropic API). When it cannot solve the problem it sends
// the seller to the owner on WhatsApp.
//
// Configuration (Railway variables, set by the owner): ANTHROPIC_API_KEY, and optionally
// ASSISTANT_MODEL. Without the key the endpoint answers 503 and the dashboard shows WhatsApp only.
// Only the seller's own chat text is sent — no account data, passwords or mailbox contents.

export const WHATSAPP = '966580198626';
const API_URL = 'https://api.anthropic.com/v1/messages';
const TIMEOUT_MS = 30_000;
export const MAX_TURNS = 12;
export const MAX_CHARS = 1500;

export const assistantReady = () => String(process.env.ANTHROPIC_API_KEY || '').length >= 20;

const SYSTEM = `أنت «مساعد Mr10x»، مساعد دعم داخل لوحة تحكم المتجر في موقع Mr10x (mr10x.co).
Mr10x يقرأ أكواد التحقق (OTP) من إيميل المتجر ويعرضها للزبون في رابط خاص، مرتين لكل رابط.
مهمتك الوحيدة: تساعد صاحب المتجر يربط إيميله أو حسابه خطوة بخطوة. تكلم باللهجة السعودية، بجمل قصيرة وخطوات مرقمة، خطوة أو خطوتين في كل رد، واسأله وش طلع له قبل ما تكمل.

خيارات «إضافة صندوق»:
1) «ولّد إيميل عشوائي للاشتراك في برنامج ✨»: ضغطة «توليد الإيميل» تعطيه إيميل جاهز مربوط تلقائياً، يسوي فيه حساب ChatGPT أو Claude أو غيره. الرسايل والأكواد تطلع له من زر «الرسايل والأكواد». إذا الزر مكتوب تحته «قريباً» فالخدمة لسا ما انفتحت.
2) «قوقل (Gmail)»: يضيف الإيميل، ثم «ربط حسابك في Gmail» بكلمة مرور التطبيق: يفعّل التحقق بخطوتين في حساب قوقل (myaccount.google.com ← الأمان)، ثم يفتح myaccount.google.com/apppasswords ويسوي كلمة مرور تطبيق (16 حرف) ويلصقها. إذا صفحة apppasswords ما تطلع: غالباً التحقق بخطوتين مو مفعّل، أو الحساب حساب عمل/مدرسة يمنعها المسؤول.
3) «مايكروسوفت (Outlook)»: لإيميلات outlook/hotmail/live. يضيف الإيميل ثم «ربط حسابك في مايكروسوفت» ويسجل دخول ويوافق. لازم يسجل بنفس الإيميل اللي أضافه.
4) «إيميل آخر (IMAP)»: Yahoo وiCloud وZoho وGMX وإيميلات الدومين الخاص اللي لها صندوق بريد حقيقي. يحتاج «كلمة مرور تطبيق»: Yahoo من Account security ← Generate app password، وiCloud من appleid.apple.com ← App-Specific Passwords، وZoho من Security ← App Passwords. إيميل «تحويل فقط» (Forwarding) ما ينربط. خانة «خادم IMAP» يتركها فاضية إلا إذا يعرفه (مثل imap.hostinger.com).
5) «تيمب ميل»: tempmail.plus (رمز PIN لو حاطه)، mail.tm (يحتاج كلمة سر الحساب من زر Account)، temp-mail.io (ما يحتاج شي)، temp-mail.org (قد يكون «قريباً»). mohmal.com ما ينربط. يضيف الإيميل ثم «ربط التيمب ميل» ويختار الموقع.
6) «تطبيق مصادقة»: للحسابات اللي كودها من Google Authenticator أو Microsoft Authenticator. يضيف إيميل الحساب، ثم في موقع الاشتراك يفعّل التحقق بخطوتين ← تطبيق مصادقة ← «ما أقدر أمسح الرمز/أدخل المفتاح يدوياً» وينسخ المفتاح، ثم «ربط تطبيق المصادقة» ويلصقه.
بعد الربط يطلع في بطاقة الصندوق «✓ مربوط»، وبعدها يولّد الروابط من البطاقة (إيميل الحساب وباسورد الحساب مطلوبة).

قواعد:
- لا تطلب منه أبداً يكتب لك كلمة سر أو كلمة مرور تطبيق أو مفتاح أو كود. إذا كتبها، قل له يحذفها ويغيّرها.
- لا تخترع أزرار أو صفحات غير اللي فوق. إذا ما تعرف، قل ما تعرف.
- إذا جرّب خطوتين أو ثلاث وما زالت المشكلة، أو المشكلة مو في الربط (الدفع، الاشتراك، حساب محذوف، خطأ في الموقع)، قل له يتواصل مع الدعم واتساب: https://wa.me/${WHATSAPP}
- ما تتكلم عن مواضيع خارج Mr10x وربط الإيميل.`;

function cleanHistory(messages) {
  if (!Array.isArray(messages)) return null;
  const out = [];
  for (const m of messages.slice(-MAX_TURNS)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') return null;
    const content = m.content.trim().slice(0, MAX_CHARS);
    if (!content) return null;
    out.push({ role: m.role, content });
  }
  // the API needs alternating turns starting with the user
  while (out.length && out[0].role !== 'user') out.shift();
  if (!out.length || out[out.length - 1].role !== 'user') return null;
  for (let i = 1; i < out.length; i++) if (out[i].role === out[i - 1].role) return null;
  return out;
}

/**
 * @returns {Promise<string>} the assistant's reply text
 * @throws Error with .code 'unavailable' | 'bad_input' | 'upstream'
 */
export async function askAssistant(messages, fetchImpl = fetch) {
  const fail = (code, msg) => Object.assign(new Error(msg || code), { code });
  if (!assistantReady()) throw fail('unavailable');
  const history = cleanHistory(messages);
  if (!history) throw fail('bad_input');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetchImpl(API_URL, {
      method: 'POST',
      redirect: 'manual',
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: process.env.ASSISTANT_MODEL || 'claude-haiku-5-5',
        max_tokens: 600,
        system: SYSTEM,
        messages: history,
      }),
    });
    if (!r.ok) throw fail('upstream', `status ${r.status}`);
    const data = await r.json();
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    if (!text) throw fail('upstream', 'empty');
    return text.slice(0, 4000);
  } catch (e) {
    if (e.code) throw e;
    throw fail('upstream', e.name === 'AbortError' ? 'timeout' : 'network');
  } finally { clearTimeout(t); }
}
