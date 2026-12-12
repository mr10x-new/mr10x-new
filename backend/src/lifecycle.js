// Purchase journey ("رحلة الشراء"): automatic emails that nudge a store from sign-up to a paid plan.
// Each stage is sent at most once per seller (lifecycle_emails table), only inside a short time window,
// so old accounts are never mass-mailed when this ships. Stores can opt out with a signed link.
import { createHmac, timingSafeEqual } from 'node:crypto';

const DAY = 86400;
const TRIAL_DAYS = 7;

export function initLifecycle(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS lifecycle_emails (
    seller_id TEXT NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
    stage     TEXT NOT NULL,
    sent_at   INTEGER NOT NULL,
    PRIMARY KEY (seller_id, stage)
  )`);
  try { db.exec('ALTER TABLE sellers ADD COLUMN email_opt_out INTEGER DEFAULT 0'); } catch { /* exists */ }
}

export function unsubscribeSig(secret, sellerId) {
  return createHmac('sha256', `lifecycle:${secret}`).update(String(sellerId)).digest('hex').slice(0, 32);
}

export function verifyUnsubscribe(secret, sellerId, sig) {
  if (!secret || typeof sig !== 'string' || !/^[a-f0-9]{32}$/.test(sig)) return false;
  const want = Buffer.from(unsubscribeSig(secret, sellerId));
  return timingSafeEqual(want, Buffer.from(sig));
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function layout({ name, title, lines, cta, ctaUrl, unsubUrl }) {
  return `<!doctype html><html lang="ar" dir="rtl"><body style="margin:0;background:#0e0e12;font-family:Tahoma,Arial,sans-serif;color:#f4f3ef">
<div style="max-width:520px;margin:0 auto;padding:28px 20px">
  <div style="font-size:22px;font-weight:bold;margin-bottom:18px">M<span style="color:#f59f0b">10x</span></div>
  <div style="background:#17171d;border:1px solid #2a2a33;border-radius:14px;padding:22px">
    <div style="font-size:15px;color:#b9b7c4;margin-bottom:6px">هلا ${esc(name)} 👋</div>
    <div style="font-size:19px;font-weight:bold;margin-bottom:14px;line-height:1.6">${title}</div>
    ${lines.map(l => `<p style="font-size:14px;line-height:1.9;color:#d8d6e0;margin:0 0 10px">${l}</p>`).join('')}
    <a href="${esc(ctaUrl)}" style="display:inline-block;margin-top:10px;background:#f59f0b;color:#1a1200;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px">${cta}</a>
  </div>
  <div style="font-size:11px;color:#77758a;margin-top:16px;line-height:1.8">
    وصلك هذا الإيميل لأنك سجلت متجرك في Mr10x.
    ${unsubUrl ? `<a href="${esc(unsubUrl)}" style="color:#77758a">إيقاف هذه الرسائل</a>` : ''}
  </div>
</div></body></html>`;
}

// Which stages are due for one seller right now. Returns [{ stage, subject, html }].
export function dueStages(s, stats, now, base, unsubUrl) {
  const out = [];
  const paidActive = s.subscription_expires_at && s.subscription_expires_at > now;
  const everPaid = !!s.subscription_expires_at;
  const trialEnd = s.created_at + TRIAL_DAYS * DAY;
  const dash = `${base}/index.html`;
  const add = (stage, subject, title, lines, cta, ctaUrl = dash) =>
    out.push({ stage, subject, html: layout({ name: s.name, title, lines, cta, ctaUrl, unsubUrl }) });
  const age = now - s.created_at;

  if (!everPaid) {
    if (stats.mailboxes === 0 && age >= DAY && age < 3 * DAY)
      add('no_mailbox', 'باقي خطوة وحدة ويشتغل متجرك تلقائياً',
        'باقي لك خطوة وحدة: اربط إيميلك',
        ['سجلت في Mr10x بس ما ربطت إيميل الحسابات للحين.',
         'اربطه بدقيقة (Gmail أو Outlook)، وبعدها كل كود تحقق يوصل لزبونك لحاله بدون ما ترد على أحد.'],
        'اربط إيميلك الحين');
    else if (stats.mailboxes > 0 && stats.slots === 0 && age >= 2 * DAY && age < 5 * DAY)
      add('no_link', 'ولّد أول رابط لزبونك — ياخذ ثواني',
        'إيميلك جاهز، ولّد أول رابط',
        ['اضغط على الإيميل في لوحتك، اكتب كم رابط تبي، واضغط «ولّد الروابط».',
         'أرسل الرابط مع طلب الزبون، والكود يظهر له أول ما يوصل.'],
        'ولّد أول رابط');

    if (now >= trialEnd - 2 * DAY && now < trialEnd)
      add('trial_ending', 'تجربتك المجانية تخلص قريب',
        'تجربتك المجانية تخلص خلال يومين',
        [stats.slots > 0
          ? `سويت ${stats.slots} رابط في Mr10x. اشترك الحين عشان ما يوقف التسليم التلقائي لزبائنك.`
          : 'باقي يومين في تجربتك. جرّب الحين: اربط إيميل وولّد رابط وشوف الكود يوصل لحاله.',
         'الباقات تبدأ من 30 ر.س بالشهر.'],
        'اشترك الحين', `${base}/#pricing`);
    else if (now >= trialEnd && now < trialEnd + 2 * DAY)
      add('trial_ended', 'انتهت تجربتك المجانية في Mr10x',
        'انتهت تجربتك المجانية',
        ['خلصت أيام التجربة، وما تقدر تولّد روابط جديدة لزبائنك الحين.',
         'اشترك وكمّل من مكانك، بكل إيميلاتك وروابطك.'],
        'اشترك وارجع', `${base}/#pricing`);
    else if (now >= trialEnd + 3 * DAY && now < trialEnd + 5 * DAY)
      add('winback', 'زبائنك ينتظرون أكوادهم؟',
        'لسه تسلّم الأكواد يدوي؟',
        ['كل مرة زبون يطلب كود وأنت مشغول، يتأخر ويزعل.',
         'Mr10x يوصل الكود لحاله خلال ثواني، 24 ساعة. ارجع واشترك وتبدأ فوراً.'],
        'شوف الباقات', `${base}/#pricing`);
  } else if (paidActive) {
    const left = s.subscription_expires_at - now;
    if (left <= 3 * DAY)
      add(`sub_ending:${s.subscription_expires_at}`, 'اشتراكك في Mr10x يخلص قريب',
        'اشتراكك يخلص خلال 3 أيام',
        ['جدّد عشان ما تتوقف لوحتك وتقدر تكمل توليد الروابط لزبائنك.'],
        'جدّد اشتراكك');
  } else if (now - s.subscription_expires_at < 2 * DAY) {
    add(`sub_expired:${s.subscription_expires_at}`, 'انتهى اشتراكك — روابط زبائنك شغالة 3 أيام',
      'انتهى اشتراكك',
      ['روابط زبائنك الحالية تبقى شغالة 3 أيام بس، بعدها توقف.',
       'جدّد الحين عشان ما ينقطع التسليم عن زبائنك.'],
      'جدّد اشتراكك');
  }
  return out;
}

// One pass over all active stores. `send` is the app's sendEmail; returns how many emails went out.
export async function runLifecycleEmails(db, { send, now = Math.floor(Date.now() / 1000), base, secret, max = 200 } = {}) {
  const sellers = db.prepare(`
    SELECT s.id, s.name, s.email, s.created_at, s.subscription_expires_at,
           (SELECT COUNT(*) FROM mailboxes m WHERE m.seller_id = s.id) AS mailboxes,
           (SELECT COUNT(*) FROM slots sl WHERE sl.seller_id = s.id) AS slots
    FROM sellers s
    WHERE s.status = 'active' AND COALESCE(s.email_opt_out, 0) = 0
      AND (s.created_at >= ? OR s.subscription_expires_at >= ?)`).all(now - 30 * DAY, now - 3 * DAY);
  const claim = db.prepare('INSERT OR IGNORE INTO lifecycle_emails (seller_id, stage, sent_at) VALUES (?, ?, ?)');
  const unclaim = db.prepare('DELETE FROM lifecycle_emails WHERE seller_id = ? AND stage = ?');
  let sent = 0;
  for (const s of sellers) {
    if (sent >= max) break;
    const unsubUrl = secret ? `${base}/api/unsubscribe?s=${encodeURIComponent(s.id)}&sig=${unsubscribeSig(secret, s.id)}` : '';
    for (const m of dueStages(s, s, now, base, unsubUrl)) {
      if (!claim.run(s.id, m.stage, now).changes) continue; // already sent
      try { await send({ to: s.email, subject: m.subject, html: m.html }); sent++; }
      catch (e) { unclaim.run(s.id, m.stage); console.error(`[lifecycle] ${m.stage} → ${s.id}: ${e.message}`); }
      break; // at most one journey email per store per pass
    }
  }
  return sent;
}
