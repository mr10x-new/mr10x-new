# CLAUDE.md

## نظرة عامة
- المشروع: Mr10x OTP System
- الوصف: نظام يقرأ أكواد التحقق (OTP) من صناديق البريد عبر IMAP/Gmail/Outlook، وينشئ روابط خاصة للزبائن تعرض الكود وتنتهي بعد 10 دقائق.
- المستخدمون: المتاجر (لوحة التحكم) والزبائن (صفحة الكود عبر رابط خاص).
- الدومين: https://mr10x.co

## التقنيات
- الباكند: Node.js 20 + Express (ES Modules)
- قاعدة البيانات: SQLite عبر better-sqlite3، الملف في مسار الـVolume
- البريد: imapflow، nodemailer، Gmail API، Outlook
- الواجهة: HTML/JS ثابت في مجلد frontend
- النشر: Railway (Dockerfile في backend/)، والـQA عبر Cron

## هيكل المشروع
- backend/src/server.js: API الرئيسي (Express)
- backend/src/db.js: مخطط SQLite ومسار الملف
- backend/src/imap.js, gmail.js, outlook.js: ربط صناديق البريد
- backend/src/poller.js: stub قديم (لا يعمل)؛ الاستطلاع الفعلي في imap.js (كل 30 ث)، outlook.js (كل 10 ث)، gmail.js (كل 60 ث)
- backend/src/codes.js: تخزين الأكواد المشترك لكل المصادر (منع التكرار، تصفير المحاولات عند كود جديد فقط)
- backend/src/extract.js: استخراج الأكواد بالتعبيرات النمطية
- backend/src/crypto-utils.js: تشفير بيانات الاتصال بالبريد
- frontend/: لوحة المتجر (index.html + app.js)، لوحة الأدمن (admin.html)، صفحة الزبون (code.html)، صفحات المنتجات وسياسات الموقع
- qa/: سكربت التدقيق اليومي (qa-audit.js)
- .github/workflows/security.yml: فحص الثغرات والأسرار

## الأوامر
- تثبيت: cd backend && npm ci
- تشغيل محلي: cp .env.example backend/.env (عبّ القيم) ثم cd backend && npm run dev
- الاختبارات: cd backend && npm test (node:test، قاعدة بيانات مؤقتة، بدون شبكة)
- التحليل الثابت: cd backend && npm run lint
- الإنتاج: Railway يبني من backend/Dockerfile تلقائياً عند push على main

## قواعد العمل
- لا تعدّل أي ملف قبل ما تعرض خطة التغيير وأحصل على موافقتي.
- لا تكتب أسرار أو قيم متغيرات بيئة أو كلمات مرور في الكود أو في أي ملف يُرفع.
- لا تغيّر إعدادات Railway (المتغيرات، الـVolume، النطاقات) ولا تنفذ accept-deploy أو أي عملية حذف بدون طلب صريح.
- لا تلمس منطق التشفير (crypto-utils.js) ولا مفتاح IMAP_ENCRYPT_KEY إلا بتوجيه مني.
- بعد أي تعديل على الباكند، شغّل npm audit وnpm test وnpm run lint وأخبرني بالنتيجة.
- لكل إصلاح أمني اختبار في backend/test يثبت الإصلاح.
- إذا كان في شي غير واضح، اسألني ولا تفترض.
- صفحة /api/code/:token عامة، فأي تعديل عليها يتطلب مراجعة أمنية خاصة.
