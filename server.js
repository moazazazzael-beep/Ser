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
    saveUninitialized: false
}));

const isAuthenticated = (req, res, next) => req.session.user ? next() : res.redirect('/login');

async function isAdmin(req, res, next) {
    if (!req.session.user) return res.redirect('/login');
    try {
        const result = await db.query("SELECT is_admin FROM bots WHERE client_id = $1", [req.session.user.id]);
        if (result.rows[0]?.is_admin) next();
        else res.status(403).send("🚫 عذراً، هذه الصفحة للمدراء فقط.");
    } catch (e) { res.status(500).send("خطأ في الخادم."); }
}

app.get('/', (req, res) => res.render('index'));
app.get('/login', (req, res) => res.render('login'));
app.get('/register', (req, res) => res.render('register'));

app.post('/register', async (req, res) => {
    const { email, password } = req.body;
    try {
        const hash = await bcrypt.hash(password, 10);
        await db.query("INSERT INTO bots (client_id, client_name, password, prompt) VALUES ($1, $2, $3, $4)", 
            [email, email, hash, "أنت مساعد ذكي."]);
        res.redirect('/login');
    } catch (err) { res.send("⚠️ خطأ: المستخدم موجود بالفعل أو بيانات ناقصة."); }
});

app.post('/login', async (req, res) => {
    const { email, password } = req.body;
    const result = await db.query("SELECT * FROM bots WHERE client_id = $1", [email]);
    
    if (result.rows[0] && await bcrypt.compare(password, result.rows[0].password)) {
        req.session.user = { id: email };
        if (result.rows[0].is_admin === true) {
            res.redirect('/admin-panel');
        } else {
            res.redirect('/dashboard');
        }
    } else { 
        res.send("❌ بيانات الدخول غير صحيحة."); 
    }
});

app.get('/admin-panel', isAdmin, async (req, res) => {
    res.render('admin_view', { bots: await admin.getAllBots() });
});

app.post('/delete-client', isAdmin, async (req, res) => {
    await admin.deleteClient(req.body.id);
    res.redirect('/admin-panel');
});

// --- التعديل الجوهري هنا في الداشبورد ---
app.get('/dashboard', isAuthenticated, async (req, res) => {
    const clientId = req.session.user.id;

    // تشغيل المحرك مرة واحدة فقط لكل مستخدم
    if (!activeBots.has(clientId)) {
        startEngine({ client_id: clientId, client_name: 'NexaBot' });
        activeBots.add(clientId);
    }

    const resDb = await db.query("SELECT * FROM bots WHERE client_id = $1", [clientId]);
    res.render('dashboard', { 
        botData: resDb.rows[0], 
        qr: global.latestQr || null 
    });
});

app.post('/update-bot-settings', isAuthenticated, async (req, res) => {
    const { prompt, sheet_url } = req.body;
    await db.query("UPDATE bots SET prompt = $1, sheet_url = $2 WHERE client_id = $3", 
        [prompt, sheet_url, req.session.user.id]);
    res.redirect('/dashboard');
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 النظام يعمل بنجاح على المنفذ ${PORT}`);
});

