const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys");
const pino = require('pino');
const fs = require('fs');
const axios = require('axios');
const qrcode = require('qrcode');
const db = require('./db');

// استخدام مصفوفة لتتبع البوتات النشطة لمنع التكرار
const activeBots = {};

async function getAIResponse(userMessage, systemPrompt) {
    const apiKey = process.env.GROQ_API_KEY; 
    try {
        const response = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
            model: "llama-3.1-8b-instant",
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userMessage }
            ]
        }, { headers: { 'Authorization': `Bearer ${apiKey}` } });
        return response.data.choices[0].message.content;
    } catch (e) {
        console.error("خطأ في الاتصال بـ Groq:", e.message);
        return "عذراً، النظام مشغول حالياً.";
    }
}

async function startEngine(bot) {
    // التحقق من وجود البوت لمنع تكرار التشغيل
    if (activeBots[bot.client_id]) return activeBots[bot.client_id];

    const sessionPath = `./auth_info/${bot.client_id}`;
    if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: [bot.client_name || "NexaBot", "Chrome", "1.0.0"]
    });

    activeBots[bot.client_id] = sock;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        // تحديث الـ QR
        if (qr) global.latestQr = await qrcode.toDataURL(qr);
        
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                console.log(`⚠️ إعادة اتصال البوت ${bot.client_id}...`);
                // تنظيف الذاكرة قبل إعادة المحاولة
                delete activeBots[bot.client_id];
                setTimeout(() => startEngine(bot), 5000);
            } else {
                delete activeBots[bot.client_id];
                console.log(`❌ تم تسجيل خروج البوت ${bot.client_id}`);
            }
        } else if (connection === 'open') {
            global.latestQr = null; // تفريغ الذاكرة بعد الاتصال
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;

        try {
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text;
            if (text) {
                const res = await db.query("SELECT prompt FROM bots WHERE client_id = $1", [bot.client_id]);
                const systemPrompt = res.rows[0]?.prompt || "أنت مساعد ذكي.";
                const reply = await getAIResponse(text, systemPrompt);
                await sock.sendMessage(msg.key.remoteJid, { text: reply });
            }
        } catch (err) { console.error("خطأ في معالجة الرسالة:", err); }
    });

    sock.ev.on('creds.update', saveCreds);
    return sock;
}

module.exports = { startEngine };
