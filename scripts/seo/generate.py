#!/usr/bin/env python3
"""Generate the SEO landing pages, blog and sitemap for Mr10x from pages.json.

Run:  python3 scripts/seo/generate.py
Writes frontend/otp-*.html, frontend/<usecase>.html, frontend/blog/*.html and frontend/sitemap.xml.
Hand-written pages (landing, netflix, shahid, spotify, disney, policies) are untouched.
"""
import json, html, os, re, datetime
ROOT = os.path.join(os.path.dirname(__file__), '..', '..')
FE = os.path.join(ROOT, 'frontend')
DATA = json.load(open(os.path.join(os.path.dirname(__file__), 'pages.json'), encoding='utf-8'))
BASE = 'https://mr10x.co'
e = lambda s: html.escape(s, quote=True)

STYLE = """*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Tajawal',sans-serif;background:#0e0e12;color:#f4f3ef;line-height:1.8}
a{color:#f59f0b}
header{display:flex;justify-content:space-between;align-items:center;padding:18px 20px;max-width:860px;margin:0 auto}
.logo{font-weight:900;font-size:24px;text-decoration:none;color:#f4f3ef} .logo b{color:#f59f0b}
.btn{display:inline-block;background:#f59f0b;color:#0e0e12;font-weight:800;padding:12px 22px;border-radius:12px;text-decoration:none}
.btn.sm{padding:8px 16px;font-size:14px}
main{max-width:860px;margin:0 auto;padding:24px 20px 60px}
h1{font-size:clamp(26px,6vw,40px);font-weight:900;line-height:1.35;margin:18px 0 14px}
h2{font-size:22px;font-weight:800;margin:36px 0 12px}
p{color:#b9b7c4;font-size:17px;margin-bottom:12px}
ol,ul{padding-inline-start:22px;color:#b9b7c4;font-size:17px} li{margin-bottom:8px}
.card{background:#17171d;border:1px solid rgba(255,255,255,.07);border-radius:14px;padding:18px 20px;margin-bottom:12px}
.card h3{font-size:17px;margin-bottom:4px} .card p{font-size:15px;margin:0}
.cta{text-align:center;margin-top:40px}
.more{display:flex;flex-wrap:wrap;gap:10px;margin-top:10px} .more a{border:1px solid rgba(255,255,255,.12);border-radius:30px;padding:6px 14px;text-decoration:none;color:#b9b7c4;font-size:14px}
.meta{color:#8a8898;font-size:14px;margin-bottom:10px}
table{width:100%;border-collapse:collapse;margin:12px 0;color:#b9b7c4;font-size:15px} td,th{border:1px solid rgba(255,255,255,.1);padding:10px;text-align:right} th{color:#f4f3ef;background:#17171d}
footer{text-align:center;color:#8a8898;font-size:13px;padding:24px}"""

def head(title, desc, path, kw, extra_ld=None, og_type='website'):
    url = BASE + path
    ld = [{"@context": "https://schema.org", "@type": "BreadcrumbList", "itemListElement": [
        {"@type": "ListItem", "position": 1, "name": "Mr10x", "item": BASE + "/"},
        {"@type": "ListItem", "position": 2, "name": title, "item": url}]}]
    if extra_ld: ld += extra_ld
    return f"""<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{e(title)}</title>
<meta name="description" content="{e(desc)}">
<meta name="keywords" content="{e(', '.join(kw))}">
<link rel="canonical" href="{url}">
<link rel="icon" href="/favicon.ico" sizes="any">
<meta property="og:type" content="{og_type}">
<meta property="og:url" content="{url}">
<meta property="og:title" content="{e(title)}">
<meta property="og:description" content="{e(desc)}">
<meta property="og:image" content="{BASE}/img/og.png">
<meta name="twitter:card" content="summary_large_image">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Tajawal:wght@400;500;700;800;900&display=swap" rel="stylesheet">
<script type="application/ld+json">{json.dumps(ld, ensure_ascii=False)}</script>
<style>{STYLE}</style>
</head>
<body>
<header><a class="logo" href="/"><b>Mr</b>10<b>x</b></a><a class="btn sm" href="/index.html?register=1">جرّب مجاناً</a></header>
<main>
"""

FOOT = """</main>
<footer>© Mr10x — <a href="/">الرئيسية</a> · <a href="/blog/">المدونة</a> · <a href="/privacy-policy.html">الخصوصية</a> · <a href="/terms.html">الشروط</a> · <a href="https://www.instagram.com/mr10x.co/" target="_blank" rel="noopener">انستقرام</a><br>Mr10x خدمة مستقلة وليست تابعة لأي من المنصات المذكورة.</footer>
</body>
</html>
"""

def faq_ld(qa):
    return {"@context": "https://schema.org", "@type": "FAQPage", "mainEntity": [
        {"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": a}} for q, a in qa]}

def faq_html(qa):
    return ''.join(f'<div class="card"><h3>{e(q)}</h3><p>{a}</p></div>' for q, a in qa)

ALL_PLATFORMS = [('otp-netflix', 'نتفلكس'), ('otp-shahid', 'شاهد'), ('otp-spotify', 'سبوتيفاي'), ('otp-disney', 'ديزني بلس')] + \
                [(p['slug'], p['ar']) for p in DATA['platforms']]

def more_platforms(exclude):
    return '<div class="more">' + ''.join(f'<a href="/{s}.html">توصيل كود {n}</a>' for s, n in ALL_PLATFORMS if s != exclude) + '</div>'

USECASE_LINKS = '<div class="more">' + ''.join(f'<a href="/{u["slug"]}.html">{e(u["h1"][:40])}…</a>' for u in DATA['usecases']) + '</div>'

written = []
def write(path, content):
    full = os.path.join(FE, path.lstrip('/'))
    os.makedirs(os.path.dirname(full), exist_ok=True)
    open(full, 'w', encoding='utf-8').write(content); written.append(path)

# ── platform pages ──────────────────────────────────────────────────
for p in DATA['platforms']:
    title = f"توصيل كود {p['ar']} للعملاء تلقائياً — Mr10x"
    desc = f"تبيع اشتراكات {p['ar']} ({p['name']}) المشتركة؟ Mr10x يوصّل كود التحقق اللي ترسله {p['name']} على الإيميل لعميلك تلقائياً عبر رابط خاص، بدون رد يدوي. تجربة مجانية 7 أيام."
    qa = [("هل يحتاج العميل حساب في Mr10x؟", "لا. يفتح الرابط من أي متصفح ويضغط استلام الكود."),
          (f"هل يشوف العميل إيميل حساب {p['ar']}؟", "لا. يشوف الكود فقط داخل رابطه، وما يقدر يدخل الإيميل."),
          ("كم السعر؟", "الباقات تبدأ من 30 ر.س شهرياً، وفيه تجربة مجانية 7 أيام. <a href=\"/#pricing\">شوف الباقات</a>")]
    body = f"""<h1>توصيل كود {e(p['ar'])} لعملائك تلقائياً</h1>
<p>تبيع اشتراكات {e(p['ar'])} ({e(p['name'])}) المشتركة وكل شوي عميل يطلب منك كود التحقق؟ Mr10x يقرأ الكود اللي ترسله {e(p['name'])} على الإيميل ويعرضه للعميل في رابط خاص فيه، فالكود يوصل للزبون تلقائياً بدون ما ترد عليه يدوياً.</p>
<p>عميلك يسجّل دخول في {e(p['name'])}، والمنصة ترسل رمز التحقق على إيميل الحساب المشترك. بدل ما يراسلك على الواتساب وينتظرك، يفتح رابطه ويشوف الكود خلال ثواني.</p>
<div class="cta"><a class="btn" href="/index.html?register=1">ابدأ تجربتك المجانية — 7 أيام</a></div>
<h2>كيف يشتغل توصيل كود {e(p['ar'])}؟</h2>
<ol><li>سجّل متجرك في Mr10x.</li><li>اربط الإيميل اللي عليه حساب {e(p['ar'])} (Gmail أو Outlook).</li><li>أنشئ رابط لكل عميل وحطه في منتجك بسلة أو زد، أو أرسله له مرة وحدة.</li><li>كل ما تطلب {e(p['name'])} كود، العميل يفتح رابطه ويأخذه بنفسه.</li></ol>
<h2>ليش Mr10x لاشتراكات {e(p['ar'])}؟</h2>
<div class="card"><h3>الكود يوصل تلقائياً</h3><p>العميل يأخذ كود {e(p['ar'])} بنفسه في أي وقت، حتى وأنت نايم.</p></div>
<div class="card"><h3>العميل ما يدخل إيميلك</h3><p>يشوف الكود فقط في رابطه، وما يحتاج تطبيق ولا تسجيل.</p></div>
<div class="card"><h3>رابط لكل عميل</h3><p>تتحكم في كل رابط لحاله وتقدر توقفه متى ما تبي.</p></div>
<h2>أسئلة سريعة</h2>{faq_html(qa)}
<h2>منصات ثانية</h2>{more_platforms(p['slug'])}
<div class="cta"><a class="btn" href="/index.html?register=1">سجّل متجرك الآن</a></div>
"""
    write(f"/{p['slug']}.html", head(title, desc, f"/{p['slug']}.html", p['kw'], [faq_ld([(q, re.sub('<[^>]+>', '', a)) for q, a in qa])]) + body + FOOT)

# ── use-case pages ──────────────────────────────────────────────────
for u in DATA['usecases']:
    qa = [("هل أحتاج تطبيق أو برمجة؟", "لا. كله من المتصفح: تربط الإيميل وتنشئ الرابط خلال دقائق."),
          ("هل يشتغل مع Gmail وOutlook؟", "نعم. Gmail بكلمة مرور تطبيق، وOutlook وHotmail بتسجيل دخول مايكروسوفت."),
          ("كم يستغرق وصول الكود؟", "ثواني من لحظة وصوله على الإيميل. وينتهي بعد 10 دقائق."),
          ("فيه تجربة مجانية؟", "نعم، 7 أيام، بدون بطاقة.")]
    extra = ''
    if u['slug'] == 'whatsapp-vs-auto':
        extra = """<h2>المقارنة</h2><table><tr><th>البند</th><th>الواتساب يدوياً</th><th>توصيل تلقائي (Mr10x)</th></tr>
<tr><td>وقت وصول الكود</td><td>حسب متى تشوف الرسالة</td><td>ثواني</td></tr>
<tr><td>بالليل والدوام</td><td>يتوقف</td><td>يشتغل 24 ساعة</td></tr>
<tr><td>الأخطاء</td><td>ترسل كود لزبون غلط أحياناً</td><td>كل زبون رابط خاص</td></tr>
<tr><td>الاسترجاع بسبب الكود</td><td>كثير</td><td>شبه معدوم</td></tr>
<tr><td>أمان الإيميل</td><td>أحياناً تعطي الزبون الإيميل كله</td><td>الزبون يشوف الكود فقط</td></tr></table>"""
    if u['slug'] == 'sell-online':
        extra = """<h2>خطوات تخلي متجرك يبيع لحاله</h2>
<ol><li><b>اعرض المنتج أونلاين</b> على سلة أو زد مع الدفع الإلكتروني.</li>
<li><b>سلّم بيانات الحساب تلقائياً</b> مع الطلب (منتج رقمي).</li>
<li><b>خلّ كود التحقق يوصل تلقائياً</b> عبر رابط Mr10x في المنتج، فالزبون ما يراسلك.</li>
<li><b>راقب من لوحة وحدة</b>: كل الزبائن والروابط وحالة الإيميلات.</li></ol>"""
    if u['slug'] == 'auto-otp':
        extra = """<h2>وش يصير خلف الكواليس؟</h2>
<ol><li>المنصة ترسل كود التحقق على إيميل الحساب المشترك.</li>
<li>Mr10x يفحص الإيميل كل ثواني ويستخرج الكود من الرسالة.</li>
<li>الكود يظهر في رابط الزبون لمدة 10 دقائق، ثم يختفي.</li>
<li>الزبون ما يشوف الإيميل ولا الرسائل الثانية، يشوف الكود فقط.</li></ol>"""
    body = f"""<h1>{e(u['h1'])}</h1>
<p>{e(u['intro'])}</p>
<div class="cta"><a class="btn" href="/index.html?register=1">جرّب مجاناً 7 أيام</a></div>
{extra}
<h2>كيف تبدأ؟</h2>
<ol><li>سجّل متجرك في Mr10x (دقيقة وحدة).</li><li>اربط إيميل الحساب المشترك: Gmail أو Outlook.</li><li>أنشئ رابط للزبون وحطه في منتجك.</li><li>الزبون يستلم كود التحقق بنفسه، تلقائياً.</li></ol>
<h2>أسئلة شائعة</h2>{faq_html(qa)}
<h2>المنصات المدعومة</h2>{more_platforms(None)}
<h2>مواضيع ذات صلة</h2>{USECASE_LINKS}
<div class="cta"><a class="btn" href="/index.html?register=1">سجّل متجرك الآن</a></div>
"""
    write(f"/{u['slug']}.html", head(u['title'], u['desc'], f"/{u['slug']}.html", u['kw'], [faq_ld(qa)]) + body + FOOT)

# ── blog ────────────────────────────────────────────────────────────
for b in DATA['blog']:
    path = f"/blog/{b['slug']}.html"
    art_ld = {"@context": "https://schema.org", "@type": "Article", "headline": b['title'], "description": b['desc'],
              "datePublished": b['date'], "dateModified": b['date'], "inLanguage": "ar",
              "author": {"@type": "Organization", "name": "Mr10x"}, "publisher": {"@type": "Organization", "name": "Mr10x", "url": BASE},
              "mainEntityOfPage": BASE + path, "image": BASE + "/img/og.png"}
    secs = ''.join(f"<h2>{e(h)}</h2><p>{e(t)}</p>" for h, t in b['sections'])
    body = f"""<div class="meta">مدونة Mr10x · {b['date']}</div>
<h1>{e(b['title'])}</h1>
<p>{e(b['desc'])}</p>
{secs}
<div class="cta"><a class="btn" href="/index.html?register=1">جرّب Mr10x مجاناً 7 أيام</a></div>
<h2>اقرأ أيضاً</h2><div class="more">{''.join(f'<a href="/blog/{o["slug"]}.html">{e(o["title"])}</a>' for o in DATA['blog'] if o['slug'] != b['slug'])}</div>
"""
    write(path, head(b['title'] + ' — مدونة Mr10x', b['desc'], path, b['kw'], [art_ld], og_type='article') + body + FOOT)

# blog index
idx = ''.join(f'<div class="card"><h3><a href="/blog/{e(b["slug"])}.html">{e(b["title"])}</a></h3><p>{e(b["desc"])}</p></div>' for b in DATA['blog'])
write('/blog/index.html', head('مدونة Mr10x — دليل متاجر الاشتراكات', 'مقالات عملية لأصحاب متاجر الاشتراكات والحسابات المشتركة: البيع أونلاين، توصيل كود التحقق تلقائياً، وتقليل الاسترجاع.', '/blog/', ['مدونة متاجر الاشتراكات', 'بيع الاشتراكات', 'كود التحقق تلقائي'])
      + '<h1>مدونة Mr10x</h1><p>مقالات قصيرة وعملية لأصحاب متاجر الاشتراكات.</p>' + idx + FOOT)

# ── sitemap ─────────────────────────────────────────────────────────
today = datetime.date.today().isoformat()
static = ['/', '/build.html', '/otp-netflix.html', '/otp-shahid.html', '/otp-spotify.html', '/otp-disney.html', '/privacy-policy.html', '/terms.html', '/refund-policy.html']
urls = static + [w if w != '/blog/index.html' else '/blog/' for w in written]
sm = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + ''.join(
    f'  <url><loc>{BASE}{u}</loc><lastmod>{today}</lastmod><changefreq>{"weekly" if u=="/" else "monthly"}</changefreq><priority>{"1.0" if u=="/" else "0.8" if u.startswith("/otp") or u.startswith("/blog") else "0.7"}</priority></url>\n' for u in urls) + '</urlset>\n'
open(os.path.join(FE, 'sitemap.xml'), 'w', encoding='utf-8').write(sm)
print(f'wrote {len(written)} pages + sitemap ({len(urls)} urls)')
