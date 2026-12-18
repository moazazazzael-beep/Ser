# 🤖 NexaBot — AI WhatsApp Sales Bots (SaaS)

منصة SaaS متعددة العملاء (Multi-tenant) تتيح لأي نشاط تجاري تشغيل **بوت واتساب ذكي** يرد على العملاء تلقائياً، يعرض المنتجات والأسعار، يرصد نية الشراء، ويتابع العملاء المترددين — كل ده بالذكاء الاصطناعي.

> A multi-tenant SaaS platform where businesses connect their WhatsApp number and get an LLM-powered sales assistant that answers customers, reads products from Google Sheets, detects booking intent, and follows up automatically.

---

## ✨ المميزات | Features

- 💬 **ردود ذكية** بنموذج **Llama 3.3 70B** عبر Groq API، مع System Prompt مخصص لكل بوت.
- 🔁 **Fallback بين 4 مفاتيح API** لضمان استمرار الخدمة لو مفتاح فشل أو وصل للحد.
- 🧠 **ذاكرة محادثة** لكل عميل (آخر 20 رسالة) لردود مترابطة.
- 📊 **ربط Google Sheets**: البوت يقرأ المنتجات والأسعار (CSV) مع Cache لمدة 5 دقائق (نسخة مبسطة من RAG).
- 🔔 **كشف نية الحجز/الشراء** وإرسال تنبيه فوري لصاحب النشاط على واتساب.
- ⏰ **متابعة تلقائية** للعملاء اللي ما أكملوش الحجز بعد 3 ساعات.
- 🛡️ **Rate limiting**: 15 رسالة/دقيقة لكل عميل، وحماية تسجيل الدخول والتسجيل.
- 👥 **لوحة عميل (Dashboard)**: إضافة بوت، ربط QR، تعديل الـ Prompt، إحصائيات ورسم بياني للرسائل.
- 🧑‍💼 **لوحة أدمن**: تفعيل الحسابات، تجديد الاشتراك، إدارة الباقات، حذف المستخدمين.
- 💳 **باقات**: `starter` (بوت واحد) و`pro` (بوتان).

## 🏗️ المعمارية | Architecture

```mermaid
flowchart LR
    C[Customer on WhatsApp] -->|message| B[Baileys Engine]
    B --> R{Rate limit / Intent}
    R --> M[(Conversation memory<br/>PostgreSQL)]
    R --> S[Google Sheet CSV<br/>products & prices]
    M --> L[Groq API<br/>Llama 3.3 70B]
    S --> L
    L -->|reply| B
    B -->|reply| C
    R -->|booking intent| O[Owner alert on WhatsApp]
    W[Web app<br/>Express + EJS] <--> DB[(PostgreSQL)]
    W -->|start/stop bots| B
```

## 🧰 التقنيات | Tech Stack

| Layer | Technology |
|---|---|
| Backend | Node.js 20, Express |
| WhatsApp | @whiskeysockets/baileys |
| AI | Groq API — `llama-3.3-70b-versatile` |
| Database | PostgreSQL (Neon-ready) |
| Frontend | EJS templates (RTL Arabic UI) |
| Security | bcrypt, helmet, express-session, express-rate-limit |
| Deploy | Docker (Fly.io-ready) |

## 📁 هيكل المشروع | Structure

```
├── server.js        # Express app: auth, dashboard, admin, APIs
├── engine.js        # WhatsApp engine + AI logic + leads/follow-ups
├── db.js            # PostgreSQL pool
├── admin.js         # Admin helpers
├── schema.sql       # Database schema
├── views/           # EJS pages (landing, login, register, dashboard, admin)
├── Dockerfile
└── .env.example
```

## 🚀 التشغيل المحلي | Getting Started

```bash
git clone <repo-url> && cd NexaBot
npm install
cp .env.example .env        # fill in the values
psql "$DATABASE_URL" -f schema.sql
node --env-file=.env server.js
```

افتح `http://localhost:8080` ثم:

1. سجّل حساب جديد من `/register`.
2. فعّله وخليه أدمن من SQL:
   ```sql
   UPDATE users SET is_admin = true, is_active = true WHERE email = 'you@example.com';
   ```
3. من الـ Dashboard أضف بوت، امسح الـ QR من واتساب، واكتب الـ Prompt.

### Environment variables

| Variable | Description |
|---|---|
| `SESSION_SECRET` | Required. Long random string for sessions |
| `DATABASE_URL` | Required. PostgreSQL connection string |
| `GROQ_API_KEY_1..4` | At least one key; others are fallbacks |
| `PORT` | Optional, default `8080` |
| `NODE_ENV` | Set `production` to enable secure cookies |

## 🐳 Docker

```bash
docker build -t nexabot .
docker run -p 8080:8080 --env-file .env -v $(pwd)/auth_info:/app/auth_info nexabot
```

> ⚠️ مجلد `auth_info` بيحفظ جلسات واتساب — لازم يتركب على Volume دائم في الإنتاج، وإلا هتحتاج تمسح الـ QR تاني مع كل إعادة تشغيل.

## 🔒 ملاحظات أمنية | Security Notes

- لا تُرفع ملف `.env` أو مجلد `auth_info` أبداً (موجودين في `.gitignore`).
- كلمات المرور مشفرة بـ bcrypt، والجلسات `httpOnly` و`sameSite=strict`.
- استخدم واتساب بمسؤولية والتزم بسياسات الاستخدام الخاصة بهم.

## 🗺️ خطة التطوير | Roadmap

- [ ] تصنيف نية العميل بنموذج بدل الكلمات المفتاحية
- [ ] دعم الصور والرسائل الصوتية
- [ ] بوابة دفع للاشتراكات
- [ ] اختبارات آلية (Jest)

## 📄 License

MIT
