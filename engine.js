const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys");
const pino = require('pino');
const fs = require('fs');
const axios = require('axios');
const qrcode = require('qrcode');
const db = require('./db');

const activeBots = {};

// ✅ قراءة Google Sheet وتحويله لنص
async function getSheetData(sheetUrl) {
    try {
        if (!sheetUrl) return null;
        const match = sheetUrl.match(/\/d\/(.*?)\//);
        if (!match) return null;
        const sheetId = match[1];
        const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;
        const response = await axios.get(csvUrl, { timeout: 8000 });
        return response.data;
    } catch (e) {
        console.error("خطأ في قراءة الشيت:", e.message);
        return null;
    }
}

// ✅ استخراج رابط صورة من بيانات الشيت بناءً على رد الـ AI
function extractImageUrl(sheetData, aiReply) {
    if (!sheetData) return null;
    try {
        const rows = sheetData.split('\n').map(r => r.split(','));
        for (const row of rows) {
            for (const cell of row) {
                const clean = cell.trim().replace(/"/g, '');
                if (
                    (clean.startsWith('http://') || clean.startsWith('https://')) &&
                    row.some(c => aiReply.includes(c.trim().replace(/"/g, '')))
                ) {
                    return clean;
                }
            }
        }
    } catch (e) {}
    return null;
}

async function getAIResponse(userMessage, systemPrompt, sheetData) {
    const apiKey = process.env.GROQ_API_KEY;

    let fullPrompt = systemPrompt;
    if (sheetData) {
        fullPrompt += `\n\nبيانات المنتجات المتاحة (من Google Sheet):\n${sheetData}\n\nتعليمات مهمة:\n- استخدم هذه البيانات للرد بدقة\n- إذا سأل العميل عن منتج موجود في البيانات، اذكر اسمه بالضبط كما هو مكتوب\n- لا ترد على أسئلة خارج نطاق بياناتك`;
    }

    try {
        const response = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
            model: "llama-3.1-8b-instant",
            messages: [
                { role: "system", content: fullPrompt },
                { role: "user", content: userMessage }
            ]
        }, { headers: { 'Authorization': `Bearer ${apiKey}` } });
        return response.data.choices[0].message.content;
    } catch (e) {
        console.error("خطأ في الاتصال بـ Groq:", e.message);
        return null;
    }
}

// ✅ حفظ المحادثة في قاعدة البيانات
async function saveMessage(clientId, sender, message, reply) {
    try {
        await db.query(
            "INSERT INTO messages (client_id, sender, message, reply) VALUES ($1, $2, $3, $4)",
            [clientId, sender, message, reply]
        );
    } catch (e) {
        console.error("خطأ في حفظ الرسالة:", e.message);
    }
}

async function startEngine(bot) {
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

        if (qr) {
            global.qrCodes = global.qrCodes || {};
            global.qrCodes[bot.client_id] = await qrcode.toDataURL(qr);
        }

        if (connection === 'close') {
            const shouldReconnect = lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                console.log(`⚠️ إعادة اتصال البوت ${bot.client_id}...`);
                delete activeBots[bot.client_id];
                setTimeout(() => startEngine(bot), 5000);
            } else {
                delete activeBots[bot.client_id];
                console.log(`❌ تم تسجيل خروج البوت ${bot.client_id}`);
            }
        } else if (connection === 'open') {
            if (global.qrCodes) delete global.qrCodes[bot.client_id];
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;

        // ✅ تجاهل رسائل الجروبات — بيرد على الأفراد فقط
        const jid = msg.key.remoteJid;
        if (jid.endsWith('@g.us')) return;

        try {
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text;

            // ✅ تجاهل أي رسالة مش نص (صور، فويس، ملفات...)
            if (!text) return;

            // ✅ جيب الـ prompt والـ sheet_url
            const res = await db.query("SELECT prompt, sheet_url FROM bots WHERE client_id = $1", [bot.client_id]);
            const systemPrompt = res.rows[0]?.prompt || null;

            // ✅ لو مافيش prompt، البوت صامت تماماً
            if (!systemPrompt) return;

            const sheetUrl = res.rows[0]?.sheet_url;
            const sheetData = await getSheetData(sheetUrl);

            const reply = await getAIResponse(text, systemPrompt, sheetData);

            // ✅ لو الـ AI ما ردش، ما نبعتش أي شي
            if (!reply) return;

            // ✅ ابحث عن صورة مرتبطة بالرد
            const imageUrl = extractImageUrl(sheetData, reply);

            if (imageUrl) {
                await sock.sendMessage(jid, {
                    image: { url: imageUrl },
                    caption: reply
                });
            } else {
                await sock.sendMessage(jid, { text: reply });
            }

            // ✅ احفظ المحادثة في قاعدة البيانات
            await saveMessage(bot.client_id, jid, text, reply);

        } catch (err) {
            console.error("خطأ في معالجة الرسالة:", err);
        }
    });

    sock.ev.on('creds.update', saveCreds);
    return sock;
}

module.exports = { startEngine };
