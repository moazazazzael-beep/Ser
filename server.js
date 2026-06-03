const express = require('express');
const db = require('./db');
const bcrypt = require('bcrypt');
const session = require('express-session');
const admin = require('./admin');
const { startEngine, stopEngine, isEngineRunning } = require('./engine.js');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = process.env.PORT || 8080;

// ✅ SESSION_SECRET إجباري — السيرفر يوقف لو مش موجود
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
        secure: process.env.NODE_ENV === 'production', // HTTPS فقط في Production
        httpOnly: true,   // ✅ يمنع JavaScript من قراءة الكوكي
        sameSite: 'strict' // ✅ حماية من CSRF
    }
}));

const isAuthenticated = (req, res, next) => {
    if (req.session.user) next();
    else res.redirect('/login');
};

async function isAdmin(req, res, next) {
    if (!req.session.user) return res.redirect('/login');
    try {
        const result = await db.query("SELECT is_admin FROM bots WHERE client_id = $1", [req.session.user.id]);
        if (result.rows[0]?.is_admin) next();
        else res.status(403).send("🚫 عذراً، هذه الصفحة للمدراء فقط.");
    } catch (e) {
        console.error(e);
        res.status(500).send("خطأ داخلي في الخادم.");
    }
}

app.get('/', (req, res) => res.render('index'));
app.get('/login', (req, res) => res.render('login'));
app.get('/register', (req, res) => res.render('register'));

app.get('/logout', (req, res) => {
    const clientId = req.session.user?.id;
    req.session.destroy(() => {
        // ✅ وقف البوت عند تسجيل الخروج وتحرير الذاكرة
        if (clientId) stopEngine(clientId);
        res.redirect('/login');
    });
});

app.post('/register', async (req, res) => {
    const { email, password } = req.body;
    try {
        const hash = await bcrypt.hash(password, 10);
        await db.query(
            "INSERT INTO bots (client_id, client_name, password, prompt, is_active) VALUES ($1, $2, $3, $4, false)",
            [email, email, hash, "أنت مساعد ذكي."]
        );
        res.redirect('/login');
    } catch (err) {
        console.error(err);
        res.send("⚠️ خطأ: المستخدم موجود بالفعل أو بيانات ناقصة.");
    }
});

app.post('/login', loginLimiter, async (req, res) => {
    const { email, password } = req.body;
    try {
        const result = await db.query("SELECT * FROM bots WHERE client_id = $1", [email]);
        const user = result.rows[0];

        if (user && await bcrypt.compare(password, user.password)) {
            if (!user.is_active) {
                return res.send("❌ حسابك غير مفعل بعد، يرجى التواصل مع الإدارة للتفعيل.");
            }

            req.session.user = { id: email };

            // ✅ تشغيل البوت مرة واحدة عند تسجيل الدخول — مش في كل refresh للداشبورد
            if (!user.is_admin && !isEngineRunning(email)) {
                startEngine({ client_id: email, client_name: user.client_name || 'NexaBot' });
            }

            if (user.is_admin === true) {
                res.redirect('/admin-panel');
            } else {
                res.redirect('/dashboard');
            }
        } else {
            res.send("❌ بيانات الدخول غير صحيحة.");
        }
    } catch (err) {
        console.error(err);
        res.status(500).send("خطأ في الاتصال بقاعدة البيانات.");
    }
});

app.get('/admin-panel', isAdmin, async (req, res) => {
    try {
        res.render('admin_view', { bots: await admin.getAllBots() });
    } catch (err) {
        res.status(500).send("خطأ في جلب بيانات البوتات.");
    }
});

app.post('/activate-client', isAdmin, async (req, res) => {
    try {
        await db.query("UPDATE bots SET is_active = true WHERE client_id = $1", [req.body.id]);
        res.redirect('/admin-panel');
    } catch (err) {
        res.status(500).send("خطأ أثناء تفعيل الحساب.");
    }
});

app.post('/delete-client', isAdmin, async (req, res) => {
    try {
        // ✅ وقف البوت قبل الحذف
        stopEngine(req.body.id);
        await admin.deleteClient(req.body.id);
        res.redirect('/admin-panel');
    } catch (err) {
        res.status(500).send("خطأ أثناء حذف الحساب.");
    }
});

// ✅ Dashboard — بس يعرض البيانات، مش بيشغل البوت
app.get('/dashboard', isAuthenticated, async (req, res) => {
    const clientId = req.session.user.id;

    try {
        const resDb = await db.query("SELECT * FROM bots WHERE client_id = $1", [clientId]);
        const totalRes = await db.query("SELECT COUNT(*) FROM messages WHERE client_id = $1", [clientId]);
        const todayRes = await db.query("SELECT COUNT(*) FROM messages WHERE client_id = $1 AND created_at::date = CURRENT_DATE", [clientId]);
        const contactsRes = await db.query("SELECT COUNT(DISTINCT sender) FROM messages WHERE client_id = $1", [clientId]);
        const messagesRes = await db.query("SELECT * FROM messages WHERE client_id = $1 ORDER BY created_at DESC LIMIT 20", [clientId]);

        res.render('dashboard', {
            botData: resDb.rows[0],
            qr: global.qrCodes?.[clientId] || null,
            botConnected: isEngineRunning(clientId), // ✅ حالة البوت للـ View
            stats: {
                total: totalRes.rows[0].count,
                today: todayRes.rows[0].count,
                contacts: contactsRes.rows[0].count
            },
            messages: messagesRes.rows
        });
    } catch (err) {
        console.error(err);
        res.status(500).send("حدث خطأ أثناء تحميل لوحة التحكم.");
    }
});

app.post('/update-bot-settings', isAuthenticated, async (req, res) => {
    const { prompt, sheet_url } = req.body;
    try {
        await db.query(
            "UPDATE bots SET prompt = $1, sheet_url = $2 WHERE client_id = $3",
            [prompt, sheet_url, req.session.user.id]
        );
        res.redirect('/dashboard');
    } catch (err) {
        res.status(500).send("خطأ في حفظ الإعدادات.");
    }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 النظام يعمل بنجاح على المنفذ ${PORT}`);
});
