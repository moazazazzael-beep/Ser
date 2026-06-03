const express = require('express');
const db = require('./db');
const bcrypt = require('bcrypt');
const session = require('express-session');
const admin = require('./admin');
const { startEngine, stopEngine, isEngineRunning } = require('./engine.js');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = process.env.PORT || 8080;

// ✅ ضروري على Railway عشان rate limit و session يشتغلوا صح
app.set('trust proxy', 1);

// ✅ SESSION_SECRET إجباري
if (!process.env.SESSION_SECRET) {
    console.error("❌ خطأ: SESSION_SECRET غير موجود في متغيرات البيئة!");
    process.exit(1);
}

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: "❌ محاولات كثيرة، حاول بعد 15 دقيقة."
});

app.set('view engine', 'ejs');
app.use(express.urlencoded({ extended: true }));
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
        else res.status(403).send("🚫 عذراً، هذه الصفحة للمدراء فقط.");
    } catch (e) {
        console.error(e);
        res.status(500).send("خطأ داخلي في الخادم.");
    }
}

// ─────────────────────────────────────────────
// صفحات عامة
// ─────────────────────────────────────────────
app.get('/', (req, res) => res.render('index'));
app.get('/login', (req, res) => res.render('login'));
app.get('/register', (req, res) => res.render('register'));

// ─────────────────────────────────────────────
// تسجيل مستخدم جديد
// ─────────────────────────────────────────────
app.post('/register', async (req, res) => {
    const { email, password } = req.body;
    try {
        const hash = await bcrypt.hash(password, 10);
        await db.query(
            "INSERT INTO users (email, password, is_admin, is_active) VALUES ($1, $2, false, false)",
            [email, hash]
        );
        res.redirect('/login');
    } catch (err) {
        console.error(err);
        res.send("⚠️ خطأ: المستخدم موجود بالفعل أو بيانات ناقصة.");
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
            return res.send("❌ بيانات الدخول غير صحيحة.");
        }

        if (!user.is_active) {
            return res.send("❌ حسابك غير مفعل بعد، يرجى التواصل مع الإدارة للتفعيل.");
        }

        req.session.user = { id: user.id, email: user.email, is_admin: user.is_admin };

        if (user.is_admin) {
            return res.redirect('/admin-panel');
        }

        // ✅ جيب كل البوتات بتاعت المستخدم وشغّلهم
        const botsRes = await db.query(
            "SELECT * FROM bots WHERE user_id = $1 AND is_active = true",
            [user.id]
        );
        for (const bot of botsRes.rows) {
            if (!isEngineRunning(bot.client_id)) {
                startEngine({ client_id: bot.client_id, client_name: bot.client_name || 'NexaBot' });
            }
        }

        res.redirect('/dashboard');

    } catch (err) {
        console.error(err);
        res.status(500).send("خطأ في الاتصال بقاعدة البيانات.");
    }
});

// ─────────────────────────────────────────────
// تسجيل الخروج
// ─────────────────────────────────────────────
app.get('/logout', async (req, res) => {
    const userId = req.session.user?.id;
    req.session.destroy(async () => {
        if (userId) {
            const botsRes = await db.query("SELECT client_id FROM bots WHERE user_id = $1", [userId]);
            for (const bot of botsRes.rows) stopEngine(bot.client_id);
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

        const botsWithStats = await Promise.all(bots.map(async (bot) => {
            const total    = await db.query("SELECT COUNT(*) FROM messages WHERE client_id = $1", [bot.client_id]);
            const today    = await db.query("SELECT COUNT(*) FROM messages WHERE client_id = $1 AND created_at::date = CURRENT_DATE", [bot.client_id]);
            const contacts = await db.query("SELECT COUNT(DISTINCT sender) FROM messages WHERE client_id = $1", [bot.client_id]);
            const messages = await db.query("SELECT * FROM messages WHERE client_id = $1 ORDER BY created_at DESC LIMIT 10", [bot.client_id]);
            return {
                ...bot,
                connected: isEngineRunning(bot.client_id),
                qr: global.qrCodes?.[bot.client_id] || null,
                stats: {
                    total:    total.rows[0].count,
                    today:    today.rows[0].count,
                    contacts: contacts.rows[0].count
                },
                messages: messages.rows
            };
        }));

        const canAddBot = bots.length < 2;

        res.render('dashboard', {
            bots: botsWithStats,
            canAddBot,
            userEmail: req.session.user.email
        });

    } catch (err) {
        console.error(err);
        res.status(500).send("حدث خطأ أثناء تحميل لوحة التحكم.");
    }
});

// ─────────────────────────────────────────────
// إضافة بوت جديد
// ─────────────────────────────────────────────
app.post('/add-bot', isAuthenticated, async (req, res) => {
    const userId = req.session.user.id;
    try {
        const count = await db.query("SELECT COUNT(*) FROM bots WHERE user_id = $1", [userId]);
        if (parseInt(count.rows[0].count) >= 2) {
            return res.status(403).send("❌ وصلت للحد الأقصى (بوتين).");
        }
        const { bot_name } = req.body;
        const clientId = `bot_${userId}_${Date.now()}`;
        await db.query(
            "INSERT INTO bots (user_id, client_name, client_id, prompt, is_active) VALUES ($1, $2, $3, $4, true)",
            [userId, bot_name || 'NexaBot', clientId, "أنت مساعد ذكي."]
        );
        // ✅ شغّل البوت فور إضافته
        startEngine({ client_id: clientId, client_name: bot_name || 'NexaBot' });
        res.redirect('/dashboard');
    } catch (err) {
        console.error(err);
        res.status(500).send("خطأ أثناء إضافة البوت.");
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
            "SELECT client_id FROM bots WHERE id = $1 AND user_id = $2",
            [botId, userId]
        );
        if (!check.rows[0]) return res.status(403).send("🚫 غير مصرح.");

        stopEngine(check.rows[0].client_id);
        await db.query("DELETE FROM messages WHERE client_id = $1", [check.rows[0].client_id]);
        await db.query("DELETE FROM conversations WHERE bot_id = $1", [botId]);
        await db.query("DELETE FROM bots WHERE id = $1", [botId]);
        res.redirect('/dashboard');
    } catch (err) {
        console.error(err);
        res.status(500).send("خطأ أثناء حذف البوت.");
    }
});

// ─────────────────────────────────────────────
// تعديل إعدادات بوت
// ─────────────────────────────────────────────
app.post('/update-bot-settings', isAuthenticated, async (req, res) => {
    const userId = req.session.user.id;
    const { bot_id, prompt, sheet_url } = req.body;
    try {
        await db.query(
            "UPDATE bots SET prompt = $1, sheet_url = $2 WHERE id = $3 AND user_id = $4",
            [prompt, sheet_url, bot_id, userId]
        );
        res.redirect('/dashboard');
    } catch (err) {
        res.status(500).send("خطأ في حفظ الإعدادات.");
    }
});

// ─────────────────────────────────────────────
// Admin Panel
// ─────────────────────────────────────────────
app.get('/admin-panel', isAdmin, async (req, res) => {
    try {
        res.render('admin_view', { users: await admin.getAllUsers() });
    } catch (err) {
        res.status(500).send("خطأ في جلب بيانات المستخدمين.");
    }
});

app.post('/activate-client', isAdmin, async (req, res) => {
    try {
        await db.query("UPDATE users SET is_active = true WHERE id = $1", [req.body.id]);
        res.redirect('/admin-panel');
    } catch (err) {
        res.status(500).send("خطأ أثناء تفعيل الحساب.");
    }
});

app.post('/delete-client', isAdmin, async (req, res) => {
    try {
        const userId = req.body.id;
        const botsRes = await db.query("SELECT client_id FROM bots WHERE user_id = $1", [userId]);
        for (const bot of botsRes.rows) stopEngine(bot.client_id);
        await admin.deleteUser(userId);
        res.redirect('/admin-panel');
    } catch (err) {
        res.status(500).send("خطأ أثناء حذف الحساب.");
    }
});

// ─────────────────────────────────────────────
// ✅ تشغيل كل البوتات النشطة عند بدء السيرفر
// ─────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', async () => {
    console.log(`🚀 النظام يعمل بنجاح على المنفذ ${PORT}`);
    try {
        const botsRes = await db.query("SELECT * FROM bots WHERE is_active = true");
        for (const bot of botsRes.rows) {
            console.log(`🔄 تشغيل البوت ${bot.client_id} عند الإقلاع...`);
            startEngine({ client_id: bot.client_id, client_name: bot.client_name || 'NexaBot' });
        }
    } catch (e) {
        console.error("خطأ في تشغيل البوتات عند الإقلاع:", e.message);
    }
});
