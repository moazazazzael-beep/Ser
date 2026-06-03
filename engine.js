const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys");
const pino = require('pino');
const fs = require('fs');
const axios = require('axios');
const qrcode = require('qrcode');
const db = require('./db');

// ✅ مخزن البوتات الشغالة — المفتاح هو bot_id (رقم)
const activeBots = {};

// ✅ كاش الشيت — كل 5 دقايق لكل بوت
const sheetCache = {};
const CACHE_TTL = 5 * 60 * 1000;

// ─────────────────────────────────────────────
// قراءة Google Sheet
// الأعمدة: اسم المنتج | السعر | الوصف | رابط الموقع | رابط الفيديو
// ─────────────────────────────────────────────
async function getSheetData(sheetUrl, botId) {
    if (!sheetUrl) return null;

    const cached = sheetCache[botId];
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) return cached.data;

    try {
        const match = sheetUrl.match(/\/d\/(.*?)\//);
        if (!match) return null;
        const sheetId = match[1];
        const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;
        const response = await axios.get(csvUrl, { timeout: 8000 });

        const rows = response.data.trim().split('\n').map(r =>
            r.match(/(".*?"|[^",\n]+|(?<=,)(?=,)|(?<=,)$|^(?=,))/g)
             ?.map(cell => cell.replace(/^"|"$/g, '').trim()) || []
        );

        if (rows.length < 2) return null;

        const headers  = rows[0];
        const products = rows.slice(1).map(row => {
            const obj = {};
            headers.forEach((h, i) => { obj[h] = row[i] || ''; });
            return obj;
        }).filter(p => p['اسم المنتج']);

        const data = { headers, products };
        sheetCache[botId] = { data, timestamp: Date.now() };
        return data;

    } catch (e) {
        console.error("خطأ في قراءة الشيت:", e.message);
        return cached?.data || null;
    }
}

// ─────────────────────────────────────────────
// تحويل المنتجات لنص للـ AI
// ─────────────────────────────────────────────
function formatSheetForAI(sheetData) {
    if (!sheetData?.products?.length) return null;
    return sheetData.products.map((p, i) => {
        const lines = [`📦 منتج ${i + 1}: ${p['اسم المنتج']}`];
        if (p['السعر'])         lines.push(`💰 السعر: ${p['السعر']}`);
        if (p['الوصف'])         lines.push(`📝 الوصف: ${p['الوصف']}`);
        if (p['رابط الموقع'])   lines.push(`🌐 رابط الموقع: ${p['رابط الموقع']}`);
        if (p['رابط الفيديو'])  lines.push(`🎥 رابط الفيديو: ${p['رابط الفيديو']}`);
        return lines.join('\n');
    }).join('\n\n');
}

// ─────────────────────────────────────────────
// استخراج روابط المنتج من رد الـ AI
// ─────────────────────────────────────────────
function extractProductInfo(sheetData, aiReply) {
    if (!sheetData?.products?.length) return null;
    const replyLower = aiReply.toLowerCase();
    for (const product of sheetData.products) {
        const name = product['اسم المنتج']?.toLowerCase();
        if (name && replyLower.includes(name)) {
            return {
                siteUrl:  product['رابط الموقع']  || null,
                videoUrl: product['رابط الفيديو'] || null,
            };
        }
    }
    return null;
}

// ─────────────────────────────────────────────
// ✅ جلب ذاكرة المحادثة (آخر 6 رسائل للعميل)
// ─────────────────────────────────────────────
async function getConversationHistory(botId, customerJid) {
    try {
        const res = await db.query(
            `SELECT role, content FROM conversations
             WHERE bot_id = $1 AND customer_jid = $2
             ORDER BY created_at DESC LIMIT 6`,
            [botId, customerJid]
        );
        // نعكس الترتيب عشان يكون من الأقدم للأحدث
        return res.rows.reverse();
    } catch (e) {
        console.error("خطأ في جلب المحادثة:", e.message);
        return [];
    }
}

// ─────────────────────────────────────────────
// ✅ حفظ رسالة في الذاكرة
// ─────────────────────────────────────────────
async function saveToMemory(botId, customerJid, role, content) {
    try {
        await db.query(
            "INSERT INTO conversations (bot_id, customer_jid, role, content) VALUES ($1, $2, $3, $4)",
            [botId, customerJid, role, content]
        );
        // ✅ امسح القديم — خلي الذاكرة أقصى 20 رسالة لكل عميل
        await db.query(
            `DELETE FROM conversations WHERE id IN (
                SELECT id FROM conversations
                WHERE bot_id = $1 AND customer_jid = $2
                ORDER BY created_at DESC
                OFFSET 20
            )`,
            [botId, customerJid]
        );
    } catch (e) {
        console.error("خطأ في حفظ الذاكرة:", e.message);
    }
}

// ─────────────────────────────────────────────
// طلب رد من الـ AI مع الذاكرة
// ─────────────────────────────────────────────
async function getAIResponse(userMessage, systemPrompt, sheetData, history) {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) { console.error("❌ GROQ_API_KEY غير موجود!"); return null; }

    const sheetText = formatSheetForAI(sheetData);
    let fullPrompt = systemPrompt;
    if (sheetText) {
        fullPrompt += `\n\n📋 بيانات المنتجات المتاحة:\n${sheetText}\n\nتعليمات مهمة:\n- استخدم هذه البيانات للرد بدقة\n- اذكر اسم المنتج بالضبط كما هو مكتوب\n- لا ترد على أسئلة خارج نطاق بياناتك`;
    }

    // ✅ بناء messages مع التاريخ
    const messages = [
        { role: "system", content: fullPrompt },
        ...history,                                      // الذاكرة
        { role: "user",   content: userMessage }         // الرسالة الحالية
    ];

    try {
        const response = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
            model: "llama-3.1-8b-instant",
            messages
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
// حفظ الرسالة في جدول messages (للداشبورد)
// ─────────────────────────────────────────────
async function saveMessage(botId, sender, message, reply) {
    try {
        await db.query(
            "INSERT INTO messages (client_id, sender, message, reply) VALUES ($1, $2, $3, $4)",
            [String(botId), sender, message, reply]
        );
    } catch (e) {
        console.error("خطأ في حفظ الرسالة:", e.message);
    }
}

// ─────────────────────────────────────────────
// تشغيل بوت — يشتغل بـ bot_id
// ─────────────────────────────────────────────
async function startEngine(bot) {
    const botId = bot.bot_id;
    if (activeBots[botId]) return activeBots[botId];

    const sessionPath = `./auth_info/bot_${botId}`;
    if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: [bot.client_name || "NexaBot", "Chrome", "1.0.0"]
    });

    activeBots[botId] = sock;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            global.qrCodes = global.qrCodes || {};
            global.qrCodes[botId] = await qrcode.toDataURL(qr);
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const loggedOut  = statusCode === DisconnectReason.loggedOut;
            delete activeBots[botId];

            if (loggedOut) {
                console.log(`❌ تم تسجيل خروج البوت ${botId} من واتساب`);
                if (global.qrCodes) delete global.qrCodes[botId];
                try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch (e) {}
            } else {
                console.log(`⚠️ إعادة اتصال البوت ${botId}...`);
                setTimeout(() => startEngine(bot), 5000);
            }

        } else if (connection === 'open') {
            console.log(`✅ البوت ${botId} متصل بواتساب`);
            if (global.qrCodes) delete global.qrCodes[botId];
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;

        const jid = msg.key.remoteJid;
        if (jid.endsWith('@g.us')) return; // تجاهل الجروبات

        try {
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text;
            if (!text) return; // تجاهل الميديا

            // ✅ جلب إعدادات البوت
            const res = await db.query(
                "SELECT prompt, sheet_url FROM bots WHERE id = $1",
                [botId]
            );
            const systemPrompt = res.rows[0]?.prompt || null;
            if (!systemPrompt) return;

            const sheetUrl  = res.rows[0]?.sheet_url;
            const sheetData = await getSheetData(sheetUrl, botId);

            // ✅ جلب ذاكرة المحادثة مع العميل ده
            const history = await getConversationHistory(botId, jid);

            const reply = await getAIResponse(text, systemPrompt, sheetData, history);
            if (!reply) return;

            // ✅ حفظ الرسالة والرد في الذاكرة
            await saveToMemory(botId, jid, 'user', text);
            await saveToMemory(botId, jid, 'assistant', reply);

            // ✅ إضافة روابط المنتج للرد
            const productInfo = extractProductInfo(sheetData, reply);
            let finalText = reply;
            if (productInfo?.siteUrl)  finalText += `\n\n🌐 رابط المنتج: ${productInfo.siteUrl}`;
            if (productInfo?.videoUrl) finalText += `\n🎥 شاهد الفيديو: ${productInfo.videoUrl}`;

            await sock.sendMessage(jid, { text: finalText });

            // ✅ حفظ في جدول messages للداشبورد
            await saveMessage(botId, jid, text, reply);

        } catch (err) {
            console.error("خطأ في معالجة الرسالة:", err);
        }
    });

    sock.ev.on('creds.update', saveCreds);
    return sock;
}

// ─────────────────────────────────────────────
// إيقاف بوت
// ─────────────────────────────────────────────
function stopEngine(botId) {
    const sock = activeBots[botId];
    if (sock) {
        try { sock.end(); } catch (e) {}
        delete activeBots[botId];
    }
    delete sheetCache[botId];
    if (global.qrCodes) delete global.qrCodes[botId];
    console.log(`🛑 تم إيقاف البوت ${botId}`);
}

// ─────────────────────────────────────────────
// التحقق إذا البوت شغال
// ─────────────────────────────────────────────
function isEngineRunning(botId) {
    return !!activeBots[botId];
}

module.exports = { startEngine, stopEngine, isEngineRunning };
