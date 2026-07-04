const express = require('express');
const helmet = require('helmet');
const db = require('./db');
const bcrypt = require('bcrypt');
const session = require('express-session');
const admin = require('./admin');
const { startEngine, stopEngine, isEngineRunning } = require('./engine.js');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = process.env.PORT || 8080;

app.set('trust proxy', 1);

if (!process.env.SESSION_SECRET) {
    console.error("❌ خطأ: SESSION_SECRET غير موجود!");
    process.exit(1);
}

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: "❌ محاولات كثيرة، حاول بعد 15 دقيقة."
});

const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    message: "❌ تم تجاوز حد التسجيل، حاول بعد ساعة."
});

app.set('view engine', 'ejs');
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.static('public'));

app.use(session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        secure: process.env.NODE_ENV === 'production',
        httpOnly: true,
        sameSite: 'strict'
    }
}));

// ─────────────────────────────────────────────
// Middleware
// ─────────────────────────────────────────────
const isAuthenticated = (req, res, next) => {
    if (req.session.user) next();
    else res.redirect('/login');
};

async function isAdmin(req, res, next) {
    if (!req.session.user) return res.redirect('/login');
    try {
        const result = await db.query(
            "SELECT is_admin FROM users WHERE id = $1",
            [req.session.user.id]
        );
        if (result.rows[0]?.is_admin) next();
        else res.status(403).render('error', { message: 'عذراً، هذه الصفحة للمدراء فقط.' });
    } catch (e) {
        console.error(e);
        res.status(500).render('error', { message: 'خطأ داخلي في الخادم.' });
    }
}

// ─────────────────────────────────────────────
// صفحات عامة
// ─────────────────────────────────────────────
app.get('/', (req, res) => res.render('index'));

// ─────────────────────────────────────────────
// Sitemap & Robots
// ─────────────────────────────────────────────
app.get('/sitemap.xml', (req, res) => {
    const base = 'https://nexabot.store';
    const pages = ['/', '/login', '/register'];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map(p => `  <url>
    <loc>${base}${p}</loc>
    <changefreq>${p === '/' ? 'weekly' : 'monthly'}</changefreq>
    <priority>${p === '/' ? '1.0' : '0.6'}</priority>
  </url>`).join('\n')}
</urlset>`;
    res.header('Content-Type', 'application/xml');
    res.send(xml);
});

app.get('/robots.txt', (req, res) => {
    res.header('Content-Type', 'text/plain');
    res.send(`User-agent: *
Allow: /
Disallow: /dashboard
Disallow: /admin-panel
Disallow: /api/
Sitemap: https://nexabot.store/sitemap.xml`);
});
app.get('/login', (req, res) => res.render('login'));
app.get('/register', (req, res) => res.render('register'));

// ─────────────────────────────────────────────
// تسجيل مستخدم جديد
// ─────────────────────────────────────────────
app.post('/register', registerLimiter, async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password || password.length < 6) {
        return res.status(400).render('error', { message: 'البريد الإلكتروني أو كلمة المرور غير صحيحة (6 أحرف على الأقل).' });
    }
    try {
        const hash = await bcrypt.hash(password, 10);
        await db.query(
            "INSERT INTO users (email, password, is_admin, is_active) VALUES ($1, $2, false, false)",
            [email, hash]
        );
        res.redirect('/login');
    } catch (err) {
        console.error(err);
        res.status(400).render('error', { message: 'البريد الإلكتروني مستخدم بالفعل أو بيانات ناقصة.' });
    }
});

// ─────────────────────────────────────────────
// تسجيل الدخول
// ─────────────────────────────────────────────
app.post('/login', loginLimiter, async (req, res) => {
    const { email, password } = req.body;
    try {
        const result = await db.query("SELECT * FROM users WHERE email = $1", [email]);
        const user = result.rows[0];

        if (!user || !await bcrypt.compare(password, user.password)) {
            return res.status(401).render('error', { message: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.' });
        }

        if (!user.is_active) {
            return res.redirect('/login?inactive=1');
        }

        req.session.user = { id: user.id, email: user.email, is_admin: user.is_admin };

        if (user.is_admin) {
            return res.redirect('/admin-panel');
        }

        const botsRes = await db.query(
            "SELECT * FROM bots WHERE user_id = $1 AND is_active = true",
            [user.id]
        );
        for (const bot of botsRes.rows) {
            if (!isEngineRunning(bot.id)) {
                startEngine({ bot_id: bot.id, client_name: bot.client_name || 'NexaBot' });
            }
        }

        res.redirect('/dashboard');

    } catch (err) {
        console.error(err);
        res.status(500).render('error', { message: 'خطأ في الاتصال بقاعدة البيانات، حاول مرة أخرى.' });
    }
});

// ─────────────────────────────────────────────
// تسجيل الخروج
// ─────────────────────────────────────────────
app.get('/logout', async (req, res) => {
    const userId = req.session.user?.id;
    req.session.destroy(async () => {
        if (userId) {
            const botsRes = await db.query("SELECT id FROM bots WHERE user_id = $1", [userId]);
            for (const bot of botsRes.rows) stopEngine(bot.id);
        }
        res.redirect('/login');
    });
});

// ─────────────────────────────────────────────
// Dashboard
// ─────────────────────────────────────────────
app.get('/dashboard', isAuthenticated, async (req, res) => {
    const userId = req.session.user.id;

    try {
        const botsRes = await db.query(
            "SELECT * FROM bots WHERE user_id = $1 ORDER BY id ASC",
            [userId]
        );
        const bots = botsRes.rows;

        const botIds = bots.map(b => String(b.id));

        let statsMap = {};
        let messagesMap = {};

        if (botIds.length > 0) {
            const statsRes = await db.query(`
                SELECT
                    client_id,
                    COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE created_at::date = CURRENT_DATE)::int AS today,
                    COUNT(DISTINCT sender)::int AS contacts
                FROM messages
                WHERE client_id = ANY($1)
                GROUP BY client_id
            `, [botIds]);

            for (const row of statsRes.rows) {
                statsMap[row.client_id] = {
                    total:    row.total,
                    today:    row.today,
                    contacts: row.contacts
                };
            }

            const msgsRes = await db.query(`
                SELECT DISTINCT ON (client_id) *
                FROM (
                    SELECT *, ROW_NUMBER() OVER (PARTITION BY client_id ORDER BY created_at DESC) AS rn
                    FROM messages WHERE client_id = ANY($1)
                ) sub
                WHERE rn <= 10
                ORDER BY client_id, created_at DESC
            `, [botIds]);

            for (const row of msgsRes.rows) {
                if (!messagesMap[row.client_id]) messagesMap[row.client_id] = [];
                messagesMap[row.client_id].push(row);
            }
        }

        // جيب الباقة وتاريخ الانتهاء وحالة التفعيل من users مباشرة
        const userPlanRes = await db.query("SELECT plan, expires_at, is_active FROM users WHERE id = $1", [userId]);
        const userPlan     = userPlanRes.rows[0]?.plan      || 'starter';
        const userExpires  = userPlanRes.rows[0]?.expires_at || null;
        const userIsActive = userPlanRes.rows[0]?.is_active  || false;
        const maxBots      = userPlan === 'pro' ? 2 : 1;

        const botsWithStats = bots.map(bot => ({
            ...bot,
            connected: isEngineRunning(bot.id),
            qr: (userIsActive && global.qrCodes?.[bot.id]) || null,
            stats: statsMap[String(bot.id)] || { total: 0, today: 0, contacts: 0 },
            messages: messagesMap[String(bot.id)] || []
        }));

        res.render('dashboard', {
            bots: botsWithStats,
            canAddBot: bots.length < maxBots,
            userEmail: req.session.user.email,
            userPlan,
            userExpires,
            userIsActive
        });

    } catch (err) {
        console.error(err);
        res.status(500).render('error', { message: 'حدث خطأ أثناء تحميل لوحة التحكم.' });
    }
});

// ─────────────────────────────────────────────
// إضافة بوت جديد
// ─────────────────────────────────────────────
app.post('/add-bot', isAuthenticated, async (req, res) => {
    const userId = req.session.user.id;
    try {
        // تحقق من الباقة
        const userRes = await db.query("SELECT plan FROM users WHERE id = $1", [userId]);
        const userPlan = userRes.rows[0]?.plan || 'starter';
        const maxBots = userPlan === 'pro' ? 2 : 1;

        const count = await db.query("SELECT COUNT(*) FROM bots WHERE user_id = $1", [userId]);
        if (parseInt(count.rows[0].count) >= maxBots) {
            return res.status(403).render('error', { message: `وصلت للحد الأقصى (${maxBots === 1 ? 'بوت واحد' : 'بوتين'}) في باقتك الحالية. تواصل معنا للترقية.` });
        }
        const { bot_name } = req.body;
        const result = await db.query(
            "INSERT INTO bots (user_id, client_name, client_id, prompt, is_active) VALUES ($1, $2, $3, $4, true) RETURNING id",
            [userId, bot_name || 'NexaBot', `bot_${userId}_${Date.now()}`, "أنت مساعد ذكي."]
        );
        const newBotId = result.rows[0].id;
        startEngine({ bot_id: newBotId, client_name: bot_name || 'NexaBot' });
        res.redirect('/dashboard');
    } catch (err) {
        console.error(err);
        res.status(500).render('error', { message: 'خطأ أثناء إضافة البوت، حاول مرة أخرى.' });
    }
});

// ─────────────────────────────────────────────
// حذف بوت
// ─────────────────────────────────────────────
app.post('/delete-bot', isAuthenticated, async (req, res) => {
    const userId = req.session.user.id;
    const botId  = parseInt(req.body.bot_id);
    try {
        const check = await db.query(
            "SELECT id FROM bots WHERE id = $1 AND user_id = $2",
            [botId, userId]
        );
        if (!check.rows[0]) return res.status(403).render('error', { message: 'غير مصرح بحذف هذا البوت.' });

        stopEngine(botId);
        await db.query("DELETE FROM messages WHERE client_id = $1", [String(botId)]);
        await db.query("DELETE FROM conversations WHERE bot_id = $1", [botId]);
        await db.query("DELETE FROM bots WHERE id = $1", [botId]);
        res.redirect('/dashboard');
    } catch (err) {
        console.error(err);
        res.status(500).render('error', { message: 'خطأ أثناء حذف البوت، حاول مرة أخرى.' });
    }
});

// ─────────────────────────────────────────────
// تعديل إعدادات بوت
// ─────────────────────────────────────────────
app.post('/update-bot-settings', isAuthenticated, async (req, res) => {
    const userId = req.session.user.id;
    const { bot_id, prompt, sheet_url, owner_phone } = req.body;
    try {
        await db.query(
            "UPDATE bots SET prompt = $1, sheet_url = $2, owner_phone = $3 WHERE id = $4 AND user_id = $5",
            [prompt, sheet_url, owner_phone || null, bot_id, userId]
        );
        res.redirect('/dashboard');
    } catch (err) {
        console.error(err);
        res.status(500).render('error', { message: 'خطأ في حفظ إعدادات البوت، حاول مرة أخرى.' });
    }
});

// ─────────────────────────────────────────────
// Admin Panel
// ─────────────────────────────────────────────
app.get('/admin-panel', isAdmin, async (req, res) => {
    try {
        res.render('admin_view', { users: await admin.getAllUsers() });
    } catch (err) {
        console.error(err);
        res.status(500).render('error', { message: 'خطأ في جلب بيانات المستخدمين.' });
    }
});

app.get("/admin/user-bots/:userId", isAdmin, async (req, res) => {
    try {
        const result = await db.query(
            `SELECT b.id, b.client_name, b.client_id, b.is_active, b.expires_at
             FROM bots b WHERE b.user_id = $1 ORDER BY b.id ASC`,
            [req.params.userId]
        );
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/admin/delete-bot", isAdmin, async (req, res) => {
    const botId = parseInt(req.body.bot_id);
    try {
        stopEngine(botId);
        await db.query("DELETE FROM messages WHERE client_id = $1", [String(botId)]);
        await db.query("DELETE FROM conversations WHERE bot_id = $1", [botId]);
        await db.query("DELETE FROM bots WHERE id = $1", [botId]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────
// تفعيل العميل مع الباقة ← الجديد
// ─────────────────────────────────────────────
app.post('/activate-client', isAdmin, async (req, res) => {
    try {
        const { id, plan } = req.body;
        const selectedPlan = plan || 'starter';

        // تفعيل المستخدم وتحديد الباقة
        await db.query(
            "UPDATE users SET is_active = true, plan = $1 WHERE id = $2",
            [selectedPlan, id]
        );

        // تحديد تاريخ انتهاء الباقة في جدول users مباشرة
        await db.query(
            "UPDATE users SET expires_at = NOW() + INTERVAL '30 days' WHERE id = $1",
            [id]
        );

        res.redirect('/admin-panel');
    } catch (err) {
        console.error(err);
        res.status(500).render('error', { message: 'خطأ أثناء تفعيل الحساب، حاول مرة أخرى.' });
    }
});

// ─────────────────────────────────────────────
// تجديد اشتراك عميل ← الجديد
// ─────────────────────────────────────────────
app.post('/renew-client', isAdmin, async (req, res) => {
    try {
        const { id, plan } = req.body;
        const selectedPlan = plan || 'starter';

        await db.query(
            "UPDATE users SET plan = $1 WHERE id = $2",
            [selectedPlan, id]
        );

        // تجديد شهر من دلوقتي في جدول users
        await db.query(
            "UPDATE users SET expires_at = NOW() + INTERVAL '30 days' WHERE id = $1",
            [id]
        );

        res.redirect('/admin-panel');
    } catch (err) {
        console.error(err);
        res.status(500).render('error', { message: 'خطأ أثناء تجديد الاشتراك، حاول مرة أخرى.' });
    }
});

app.post('/delete-client', isAdmin, async (req, res) => {
    try {
        const userId = req.body.id;
        const botsRes = await db.query("SELECT id FROM bots WHERE user_id = $1", [userId]);
        for (const bot of botsRes.rows) stopEngine(bot.id);
        await admin.deleteUser(userId);
        res.redirect('/admin-panel');
    } catch (err) {
        console.error(err);
        res.status(500).render('error', { message: 'خطأ أثناء حذف الحساب، حاول مرة أخرى.' });
    }
});

// ─────────────────────────────────────────────
// API: حالة البوتات
// ─────────────────────────────────────────────
app.get('/api/bots-status', isAuthenticated, async (req, res) => {
    const userId = req.session.user.id;
    try {
        const botsRes = await db.query(
            "SELECT id FROM bots WHERE user_id = $1 ORDER BY id ASC",
            [userId]
        );
        const result = botsRes.rows.map(bot => ({
            id: bot.id,
            connected: isEngineRunning(bot.id),
            qr: global.qrCodes?.[bot.id] || null
        }));
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'خطأ' });
    }
});

// ─────────────────────────────────────────────
// API: رسائل آخر 7 أيام (للـ Chart)
// ─────────────────────────────────────────────
app.get('/api/messages-chart/:botId', isAuthenticated, async (req, res) => {
    const botId = req.params.botId;
    const userId = req.session.user.id;
    try {
        // تحقق إن البوت ده فعلاً بتاع المستخدم ده
        const check = await db.query(
            "SELECT id FROM bots WHERE id = $1 AND user_id = $2",
            [parseInt(botId), userId]
        );
        if (!check.rows[0]) return res.status(403).json({ error: 'غير مصرح' });

        const result = await db.query(`
            SELECT
                TO_CHAR(created_at::date, 'DD/MM') AS day,
                COUNT(*)::int AS count
            FROM messages
            WHERE client_id = $1
              AND created_at >= NOW() - INTERVAL '7 days'
            GROUP BY created_at::date
            ORDER BY created_at::date ASC
        `, [String(botId)]);

        res.json(result.rows);
    } catch (err) {
        console.error("خطأ في جلب بيانات الرسم البياني:", err);
        res.json([]);
    }
});

// ─────────────────────────────────────────────
// Global Error Handler
// ─────────────────────────────────────────────
app.use((err, req, res, next) => {
    console.error('خطأ غير متوقع:', err);
    res.status(500).render('error', { message: 'حدث خطأ غير متوقع، حاول مرة أخرى أو تواصل مع الدعم.' });
});

// ─────────────────────────────────────────────
// تشغيل السيرفر — بدون auth_sessions
// ─────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', async () => {
    console.log(`🚀 النظام يعمل على المنفذ ${PORT}`);
    try {
        const botsRes = await db.query(
            "SELECT * FROM bots WHERE is_active = true"
        );
        if (botsRes.rows.length === 0) {
            console.log("ℹ️ لا يوجد بوتات نشطة.");
        }
        for (const bot of botsRes.rows) {
            console.log(`🔄 تشغيل البوت ${bot.id}...`);
            startEngine({ bot_id: bot.id, client_name: bot.client_name || 'NexaBot' });
        }
    } catch (e) {
        console.error("خطأ في تشغيل البوتات:", e.message);
    }
});
