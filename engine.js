const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys");
const pino = require('pino');
const fs = require('fs');
const axios = require('axios');
const qrcode = require('qrcode');
const db = require('./db');

// ✅ مخزن البوتات الشغالة
const activeBots = {};

// ✅ كاش الشيت — بيتحدث كل 5 دقايق لكل عميل
const sheetCache = {};
const CACHE_TTL = 5 * 60 * 1000; // 5 دقايق

// ─────────────────────────────────────────────
// قراءة Google Sheet وتحويله لمصفوفة منتجات منظمة
// الأعمدة المتوقعة: اسم المنتج | السعر | الوصف | رابط الموقع | رابط الفيديو
// ─────────────────────────────────────────────
async function getSheetData(sheetUrl, clientId) {
    if (!sheetUrl) return null;

    // ✅ رجّع من الكاش لو لسه ما انتهتش المدة
    const cached = sheetCache[clientId];
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) {
        return cached.data;
    }

    try {
        const match = sheetUrl.match(/\/d\/(.*?)\//);
        if (!match) return null;
        const sheetId = match[1];
        const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;
        const response = await axios.get(csvUrl, { timeout: 8000 });

        const rows = response.data.trim().split('\n').map(r => {
            // ✅ تقسيم صح حتى لو في فواصل جوا الـ quotes
            return r.match(/(".*?"|[^",\n]+|(?<=,)(?=,)|(?<=,)$|^(?=,))/g)
                     ?.map(cell => cell.replace(/^"|"$/g, '').trim()) || [];
        });

        if (rows.length < 2) return null;

        // ✅ السطر الأول هو الـ headers
        const headers = rows[0];
        const products = rows.slice(1).map(row => {
            const obj = {};
            headers.forEach((h, i) => { obj[h] = row[i] || ''; });
            return obj;
        }).filter(p => p['اسم المنتج']); // تجاهل الصفوف الفاضية

        const data = { headers, products };

        // ✅ حفظ في الكاش
        sheetCache[clientId] = { data, timestamp: Date.now() };
        return data;

    } catch (e) {
        console.error("خطأ في قراءة الشيت:", e.message);
        return cached?.data || null; // رجّع الكاش القديم لو في
    }
}

// ─────────────────────────────────────────────
// تحويل بيانات المنتجات لنص منظم للـ AI
// ─────────────────────────────────────────────
function formatSheetForAI(sheetData) {
    if (!sheetData?.products?.length) return null;
    return sheetData.products.map((p, i) => {
        let lines = [`📦 منتج ${i + 1}: ${p['اسم المنتج']}`];
        if (p['السعر'])        lines.push(`💰 السعر: ${p['السعر']}`);
        if (p['الوصف'])        lines.push(`📝 الوصف: ${p['الوصف']}`);
        if (p['رابط الموقع']) lines.push(`🌐 رابط الموقع: ${p['رابط الموقع']}`);
        if (p['رابط الفيديو']) lines.push(`🎥 رابط الفيديو: ${p['رابط الفيديو']}`);
        return lines.join('\n');
    }).join('\n\n');
}

// ─────────────────────────────────────────────
// استخراج بيانات المنتج المذكور في رد الـ AI
// ─────────────────────────────────────────────
function extractProductInfo(sheetData, aiReply) {
    if (!sheetData?.products?.length) return null;
    const replyLower = aiReply.toLowerCase();

    for (const product of sheetData.products) {
        const name = product['اسم المنتج']?.toLowerCase();
        if (name && replyLower.includes(name)) {
            return {
                imageUrl:   null, // مش في الشيت حسب الاتفاق
                siteUrl:    product['رابط الموقع'] || null,
                videoUrl:   product['رابط الفيديو'] || null,
            };
        }
    }
    return null;
}

// ─────────────────────────────────────────────
// طلب رد من الـ AI (Groq)
// ─────────────────────────────────────────────
async function getAIResponse(userMessage, systemPrompt, sheetData) {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
        console.error("❌ GROQ_API_KEY غير موجود!");
        return null;
    }

    const sheetText = formatSheetForAI(sheetData);
    let fullPrompt = systemPrompt;

    if (sheetText) {
        fullPrompt += `\n\n📋 بيانات المنتجات المتاحة:\n${sheetText}\n\nتعليمات مهمة:\n- استخدم هذه البيانات للرد بدقة\n- اذكر اسم المنتج بالضبط كما هو مكتوب\n- لا ترد على أسئلة خارج نطاق بياناتك`;
    }

    try {
        const response = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
            model: "llama-3.1-8b-instant",
            messages: [
                { role: "system", content: fullPrompt },
                { role: "user",   content: userMessage }
            ]
        }, {
            headers: { 'Authorization': `Bearer ${apiKey}` },
            timeout: 15000
        });
        return response.data.choices[0].message.content;
    } catch (e) {
        console.error("خطأ في الاتصال بـ Groq:", e.message);
        return null;
    }
}

// ─────────────────────────────────────────────
// حفظ المحادثة في قاعدة البيانات
// ─────────────────────────────────────────────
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

// ─────────────────────────────────────────────
// تشغيل بوت عميل
// ─────────────────────────────────────────────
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

        // ✅ تحديث QR Code
        if (qr) {
            global.qrCodes = global.qrCodes || {};
            global.qrCodes[bot.client_id] = await qrcode.toDataURL(qr);
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const loggedOut  = statusCode === DisconnectReason.loggedOut;

            delete activeBots[bot.client_id];

            if (loggedOut) {
                // ✅ تسجيل خروج من واتساب — نظّف كل حاجة وأعلم المستخدم
                console.log(`❌ تم تسجيل خروج البوت ${bot.client_id} من واتساب`);
                if (global.qrCodes) delete global.qrCodes[bot.client_id];

                // ✅ مسح ملفات الجلسة عشان يطلب QR جديد
                try {
                    fs.rmSync(sessionPath, { recursive: true, force: true });
                } catch (e) {}

                // ✅ تسجيل حالة الخروج في قاعدة البيانات (optional — محتاج عمود bot_status)
                // await db.query("UPDATE bots SET bot_status = 'logged_out' WHERE client_id = $1", [bot.client_id]);

            } else {
                // ✅ انقطاع مؤقت — إعادة اتصال تلقائية بعد 5 ثواني
                console.log(`⚠️ إعادة اتصال البوت ${bot.client_id}...`);
                setTimeout(() => startEngine(bot), 5000);
            }

        } else if (connection === 'open') {
            console.log(`✅ البوت ${bot.client_id} متصل بواتساب`);
            if (global.qrCodes) delete global.qrCodes[bot.client_id];
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;

        const jid = msg.key.remoteJid;
        if (jid.endsWith('@g.us')) return; // ✅ تجاهل الجروبات

        try {
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text;
            if (!text) return; // ✅ تجاهل الميديا

            // ✅ جلب إعدادات البوت من DB
            const res = await db.query("SELECT prompt, sheet_url FROM bots WHERE client_id = $1", [bot.client_id]);
            const systemPrompt = res.rows[0]?.prompt || null;
            if (!systemPrompt) return; // ✅ صامت لو مافيش prompt

            const sheetUrl  = res.rows[0]?.sheet_url;
            const sheetData = await getSheetData(sheetUrl, bot.client_id);

            const reply = await getAIResponse(text, systemPrompt, sheetData);
            if (!reply) return;

            // ✅ استخراج روابط المنتج المذكور في الرد
            const productInfo = extractProductInfo(sheetData, reply);

            // ✅ بناء الرسالة النهائية
            let finalText = reply;
            if (productInfo?.siteUrl)  finalText += `\n\n🌐 رابط المنتج: ${productInfo.siteUrl}`;
            if (productInfo?.videoUrl) finalText += `\n🎥 شاهد الفيديو: ${productInfo.videoUrl}`;

            await sock.sendMessage(jid, { text: finalText });

            await saveMessage(bot.client_id, jid, text, reply);

        } catch (err) {
            console.error("خطأ في معالجة الرسالة:", err);
        }
    });

    sock.ev.on('creds.update', saveCreds);
    return sock;
}

// ─────────────────────────────────────────────
// إيقاف بوت عميل (عند Logout أو حذف الحساب)
// ─────────────────────────────────────────────
function stopEngine(clientId) {
    const sock = activeBots[clientId];
    if (sock) {
        try { sock.end(); } catch (e) {}
        delete activeBots[clientId];
    }
    // مسح كاش الشيت
    delete sheetCache[clientId];
    // مسح QR
    if (global.qrCodes) delete global.qrCodes[clientId];
    console.log(`🛑 تم إيقاف البوت ${clientId}`);
}

// ─────────────────────────────────────────────
// التحقق إذا البوت شغال
// ─────────────────────────────────────────────
function isEngineRunning(clientId) {
    return !!activeBots[clientId];
}

module.exports = { startEngine, stopEngine, isEngineRunning };
