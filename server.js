const express = require('express');
const db = require('./db');
const bcrypt = require('bcrypt');
const session = require('express-session');
const admin = require('./admin');
const { startEngine } = require('./engine.js');

const app = express();
const PORT = process.env.PORT || 8080;

// لتعقب البوتات التي تعمل حالياً لمنع التشغيل المتكرر
const activeBots = new Set();

app.set('view engine', 'ejs');
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

app.use(session({
    secret: process.env.SESSION_SECRET || 'nexa-secret-key-2026',
    resave: false,
    saveUninitialized: false,
    cookie: { secure: false } // اجعلها true إذا كنت تستخدم HTTPS
}));

// دالة للتحقق من تسجيل الدخول
const isAuthenticated = (req, res, next) => {
    if (req.session.user) next();
    else res.redirect('/login');
};

// دالة للتحقق من الصلاحيات (Admin)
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

// مسارات الصفحة الرئيسية
app.get('/', (req, res) => res.render('index'));
app.get('/login', (req, res) => res.render('login'));
app.get('/register', (req, res) => res.render('register'));

// مسار التسجيل
app.post('/register', async (req, res) => {
    const { email, password } = req.body;
    try {
        const hash = await bcrypt.hash(password, 10);
        // تم إضافة is_active: false افتراضياً
        await db.query("INSERT INTO bots (client_id, client_name, password, prompt, is_active) VALUES ($1, $2, $3, $4, false)", 
            [email, email, hash, "أنت مساعد ذكي."]);
        res.redirect('/login');
    } catch (err) { 
        console.error(err);
        res.send("⚠️ خطأ: المستخدم موجود بالفعل أو بيانات ناقصة."); 
    }
});

// مسار تسجيل الدخول (تم تعديله للتحقق من حالة التفعيل)
app.post('/login', async (req, res) => {
    const { email, password } = req.body;
    try {
        const result = await db.query("SELECT * FROM bots WHERE client_id = $1", [email]);
        if (result.rows[0] && await bcrypt.compare(password, result.rows[0].password)) {
            
            // تحقق من التفعيل
            if (!result.rows[0].is_active) {
                return res.send("❌ حسابك غير مفعل بعد، يرجى التواصل مع الإدارة للتفعيل.");
            }

            req.session.user = { id: email };
            if (result.rows[0].is_admin === true) {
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

// لوحة تحكم الأدمن
app.get('/admin-panel', isAdmin, async (req, res) => {
    try {
        res.render('admin_view', { bots: await admin.getAllBots() });
    } catch (err) {
        res.status(500).send("خطأ في جلب بيانات البوتات.");
    }
});

// مسار التفعيل الجديد (احترافي)
app.post('/activate-client', isAdmin, async (req, res) => {
    try {
        await db.query("UPDATE bots SET is_active = true WHERE client_id = $1", [req.body.id]);
        res.redirect('/admin-panel');
    } catch (err) {
        res.status(500).send("خطأ أثناء تفعيل الحساب.");
    }
});

app.post('/delete-client', isAdmin, async (req, res) => {
    await admin.deleteClient(req.body.id);
    res.redirect('/admin-panel');
});

// الداشبورد الخاصة بالمستخدم
app.get('/dashboard', isAuthenticated, async (req, res) => {
    const clientId = req.session.user.id;

    if (!activeBots.has(clientId)) {
        startEngine({ client_id: clientId, client_name: 'NexaBot' });
        activeBots.add(clientId);
    }

    try {
        const resDb = await db.query("SELECT * FROM bots WHERE client_id = $1", [clientId]);
        res.render('dashboard', { 
            botData: resDb.rows[0], 
            qr: global.latestQr || null 
        });
    } catch (err) {
        console.error(err);
        res.status(500).send("حدث خطأ أثناء تحميل لوحة التحكم.");
    }
});

// تحديث الإعدادات
app.post('/update-bot-settings', isAuthenticated, async (req, res) => {
    const { prompt, sheet_url } = req.body;
    try {
        await db.query("UPDATE bots SET prompt = $1, sheet_url = $2 WHERE client_id = $3", 
            [prompt, sheet_url, req.session.user.id]);
        res.redirect('/dashboard');
    } catch (err) {
        res.status(500).send("خطأ في حفظ الإعدادات.");
    }
});

// تشغيل السيرفر
app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 النظام يعمل بنجاح على المنفذ ${PORT}`);
});

