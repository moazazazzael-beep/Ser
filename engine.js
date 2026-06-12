const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys");
const pino = require('pino');
const fs = require('fs');
const axios = require('axios');
const qrcode = require('qrcode');
const db = require('./db');

const activeBots = {};
const sheetCache = {};
const CACHE_TTL = 5 * 60 * 1000;

// ─────────────────────────────────────────────
// Sheet
// ─────────────────────────────────────────────
async function getSheetData(sheetUrl, botId) {
    if (!sheetUrl) return null;
    const cached = sheetCache[botId];
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) return cached.data;
    try {
        const match = sheetUrl.match(/\/d\/(.*?)\//);
        if (!match) return null;
        const sheetId = match[1];
        const csvUrl  = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;
        const response = await axios.get(csvUrl, { timeout: 8000 });
        const rows = response.data.trim().split('\n').map(r =>
            r.match(/(\".*?\"|[^\",\n]+|(?<=,)(?=,)|(?<=,)$|^(?=,))/g)
             ?.map(cell => cell.replace(/^\"|\"$/g, '').trim()) || []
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

function formatSheetForAI(sheetData) {
    if (!sheetData?.products?.length) return null;
    return sheetData.products.map((p, i) => {
        const lines = [`📦 منتج ${i + 1}: ${p['اسم المنتج']}`];
        if (p['السعر'])        lines.push(`💰 السعر: ${p['السعر']}`);
        if (p['الوصف'])        lines.push(`📝 الوصف: ${p['الوصف']}`);
        if (p['رابط الموقع'])  lines.push(`🌐 رابط الموقع: ${p['رابط الموقع']}`);
        if (p['رابط الفيديو']) lines.push(`🎥 رابط الفيديو: ${p['رابط الفيديو']}`);
        return lines.join('\n');
    }).join('\n\n');
}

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
// Conversation Memory
// ─────────────────────────────────────────────
async function getConversationHistory(botId, customerJid) {
    try {
        const res = await db.query(
            `SELECT role, content FROM conversations
             WHERE bot_id = $1 AND customer_jid = $2
             ORDER BY created_at DESC LIMIT 6`,
            [botId, customerJid]
        );
        return res.rows.reverse();
    } catch (e) {
        console.error("خطأ في جلب المحادثة:", e.message);
        return [];
    }
}

async function saveToMemory(botId, customerJid, role, content) {
    try {
        await db.query(
            "INSERT INTO conversations (bot_id, customer_jid, role, content) VALUES ($1, $2, $3, $4)",
            [botId, customerJid, role, content]
        );
        await db.query(
            `DELETE FROM conversations WHERE id IN (
                SELECT id FROM conversations
                WHERE bot_id = $1 AND customer_jid = $2
                ORDER BY created_at DESC OFFSET 20
            )`,
            [botId, customerJid]
        );
    } catch (e) {
        console.error("خطأ في حفظ الذاكرة:", e.message);
    }
}

// ─────────────────────────────────────────────
// AI — 4 Groq Keys Fallback
// ─────────────────────────────────────────────
async function callGroq(messages, apiKey, keyNumber) {
    const response = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
        model: "llama-3.3-70b-versatile",
        messages
    }, {
        headers: { 'Authorization': `Bearer ${apiKey}` },
        timeout: 15000
    });
    return response.data.choices[0].message.content;
}

async function getAIResponse(userMessage, systemPrompt, sheetData, history) {
    const sheetText = formatSheetForAI(sheetData);
    let fullPrompt  = systemPrompt;
    if (sheetText) {
        fullPrompt += `\n\n📋 بيانات المنتجات المتاحة:\n${sheetText}\n\nتعليمات مهمة:\n- استخدم هذه البيانات للرد بدقة\n- اذكر اسم المنتج بالضبط كما هو مكتوب\n- لا ترد على أسئلة خارج نطاق بياناتك`;
    }

    const messages = [
        { role: "system", content: fullPrompt },
        ...history,
        { role: "user", content: userMessage }
    ];

    // 4 Groq API keys — لو الأول خلص يروح للتاني
    const groqKeys = [
        process.env.GROQ_API_KEY_1,
        process.env.GROQ_API_KEY_2,
        process.env.GROQ_API_KEY_3,
        process.env.GROQ_API_KEY_4,
    ].filter(Boolean);

    if (groqKeys.length === 0) {
        console.error("❌ مفيش Groq API keys!");
        return null;
    }

    for (let i = 0; i < groqKeys.length; i++) {
        try {
            const reply = await callGroq(messages, groqKeys[i], i + 1);
            if (reply) {
                if (i > 0) console.log(`✅ استخدم Groq Key ${i + 1} كـ fallback`);
                return reply;
            }
        } catch (e) {
            console.warn(`⚠️ Groq Key ${i + 1} فشل: ${e.message}`);
        }
    }

    console.error("❌ كل الـ Groq keys خلصت أو فشلت");
    return null;
}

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
// Engine — بدون DB session، بيستخدم /tmp فقط
// ─────────────────────────────────────────────
async function startEngine(bot) {
    const botId = parseInt(bot.bot_id);

    if (isNaN(botId)) {
        console.error("❌ bot_id غير صالح:", bot.bot_id);
        return;
    }

    if (activeBots[botId]) return activeBots[botId];

    const authPath = `/tmp/auth_${botId}`;

    const { state, saveCreds } = await useMultiFileAuthState(authPath);
    const { version }          = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth:   state,
        logger: pino({ level: 'silent' }),
        browser: ['Ubuntu', 'Chrome', '22.0.0'],
        connectTimeoutMs:      60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs:   15000
    });

    activeBots[botId] = sock;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            global.qrCodes = global.qrCodes || {};
            global.qrCodes[botId] = await qrcode.toDataURL(qr);
            console.log(`📱 QR جاهز للبوت ${botId}`);
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const loggedOut  = statusCode === DisconnectReason.loggedOut;
            delete activeBots[botId];

            if (loggedOut) {
                console.log(`❌ تم تسجيل خروج البوت ${botId} — QR جديد`);
                try { fs.rmSync(authPath, { recursive: true, force: true }); } catch (e) {}
                if (global.qrCodes) delete global.qrCodes[botId];
                setTimeout(() => startEngine(bot), 2000);
            } else {
                console.log(`⚠️ انقطاع البوت ${botId} — إعادة اتصال...`);
                setTimeout(() => startEngine(bot), 5000);
            }

        } else if (connection === 'open') {
            console.log(`✅ البوت ${botId} متصل`);
            if (global.qrCodes) delete global.qrCodes[botId];
            await saveCreds();
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;

        const jid = msg.key.remoteJid;
        if (!jid || jid.endsWith('@g.us')) return;

        try {
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text;
            if (!text) return;

            const res = await db.query(
                "SELECT prompt, sheet_url FROM bots WHERE id = $1",
                [botId]
            );
            const systemPrompt = res.rows[0]?.prompt || null;
            if (!systemPrompt) return;

            const sheetUrl  = res.rows[0]?.sheet_url;
            const sheetData = await getSheetData(sheetUrl, botId);
            const history   = await getConversationHistory(botId, jid);
            const reply     = await getAIResponse(text, systemPrompt, sheetData, history);
            if (!reply) return;

            await saveToMemory(botId, jid, 'user', text);
            await saveToMemory(botId, jid, 'assistant', reply);

            const productInfo = extractProductInfo(sheetData, reply);
            let finalText = reply;
            if (productInfo?.siteUrl)  finalText += `\n\n🌐 رابط المنتج: ${productInfo.siteUrl}`;
            if (productInfo?.videoUrl) finalText += `\n🎥 شاهد الفيديو: ${productInfo.videoUrl}`;

            await sock.sendMessage(jid, { text: finalText });
            await saveMessage(botId, jid, text, reply);

        } catch (err) {
            console.error("خطأ في معالجة الرسالة:", err);
        }
    });

    return sock;
}

function stopEngine(botId) {
    const sock = activeBots[botId];
    if (sock) {
        try { sock.ws.close(); } catch (e) {}
        delete activeBots[botId];
    }
    delete sheetCache[botId];
    if (global.qrCodes) delete global.qrCodes[botId];
    console.log(`🛑 تم إيقاف البوت ${botId}`);
}

function isEngineRunning(botId) {
    return !!activeBots[botId];
}

module.exports = { startEngine, stopEngine, isEngineRunning };
