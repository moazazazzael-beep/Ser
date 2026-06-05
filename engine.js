const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys");
const pino = require('pino');
const fs = require('fs');
const axios = require('axios');
const qrcode = require('qrcode');
const db = require('./db');

const activeBots = {};
const sheetCache = {};
const CACHE_TTL = 5 * 60 * 1000;
const reconnectAttempts = {};
const MAX_RECONNECT = 5;

// ─────────────────────────────────────────────
// Session DB
// ─────────────────────────────────────────────
async function loadSessionFromDB(botId) {
    try {
        const res = await db.query("SELECT creds, keys FROM auth_sessions WHERE bot_id = $1", [botId]);
        if (!res.rows[0]) return null;
        return {
            creds: JSON.parse(res.rows[0].creds),
            keys:  JSON.parse(res.rows[0].keys)
        };
    } catch (e) {
        console.error("خطأ في جلب الجلسة:", e.message);
        return null;
    }
}

async function saveSessionToDB(botId, creds, keys) {
    try {
        await db.query(
            `INSERT INTO auth_sessions (bot_id, creds, keys, updated_at)
             VALUES ($1, $2, $3, NOW())
             ON CONFLICT (bot_id) DO UPDATE
             SET creds = $2, keys = $3, updated_at = NOW()`,
            [botId, JSON.stringify(creds), JSON.stringify(keys)]
        );
    } catch (e) {
        console.error("خطأ في حفظ الجلسة:", e.message);
    }
}

async function deleteSessionFromDB(botId) {
    try {
        await db.query("DELETE FROM auth_sessions WHERE bot_id = $1", [botId]);
    } catch (e) {
        console.error("خطأ في حذف الجلسة:", e.message);
    }
}

async function useDBAuthState(botId) {
    const session = await loadSessionFromDB(botId);

    let creds = session?.creds || null;
    let keys  = session?.keys  || {};

    if (!creds) {
        const { state } = await useMultiFileAuthState(`/tmp/auth_init_${botId}`);
        creds = state.creds;
        keys  = {};
        try { fs.rmSync(`/tmp/auth_init_${botId}`, { recursive: true, force: true }); } catch (e) {}
    }

    const state = {
        creds,
        keys: {
            get: async (type, ids) => {
                const data = {};
                for (const id of ids) {
                    const val = keys[`${type}-${id}`];
                    if (val) data[id] = val;
                }
                return data;
            },
            set: async (data) => {
                for (const [category, categoryData] of Object.entries(data)) {
                    for (const [id, value] of Object.entries(categoryData || {})) {
                        if (value) keys[`${category}-${id}`] = value;
                        else       delete keys[`${category}-${id}`];
                    }
                }
                await saveSessionToDB(botId, state.creds, keys);
            }
        }
    };

    const saveCreds = async () => {
        await saveSessionToDB(botId, state.creds, keys);
    };

    return { state, saveCreds };
}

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
// AI
// ─────────────────────────────────────────────
async function getAIResponse(userMessage, systemPrompt, sheetData, history) {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) { console.error("❌ GROQ_API_KEY غير موجود!"); return null; }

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
// Engine
// ─────────────────────────────────────────────
async function startEngine(bot) {
    const botId = parseInt(bot.bot_id);

    if (isNaN(botId)) {
        console.error("❌ bot_id غير صالح:", bot.bot_id);
        return;
    }

    try {
        const check = await db.query("SELECT id FROM bots WHERE id = $1", [botId]);
        if (check.rows.length === 0) {
            console.log(`⚠️ البوت رقم ${botId} غير مسجل في جدول bots`);
            return;
        }
    } catch (err) {
        console.error(`خطأ أثناء التحقق من وجود البوت ${botId}:`, err);
        return;
    }

    if (activeBots[botId]) return activeBots[botId];

    reconnectAttempts[botId] = reconnectAttempts[botId] || 0;

    const { state, saveCreds } = await useDBAuthState(botId);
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

        // ✅ عرض QR
        if (qr) {
            global.qrCodes = global.qrCodes || {};
            global.qrCodes[botId] = await qrcode.toDataURL(qr);
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const loggedOut  = statusCode === DisconnectReason.loggedOut;
            delete activeBots[botId];

            if (loggedOut) {
                // تسجيل خروج — امسح الجلسة وأظهر QR جديد
                console.log(`❌ تم تسجيل خروج البوت ${botId}`);
                if (global.qrCodes) delete global.qrCodes[botId];
                reconnectAttempts[botId] = 0;
                await deleteSessionFromDB(botId);
                setTimeout(() => startEngine(bot), 3000);
            } else {
                // انقطاع عادي — أعد الاتصال تدريجياً
                reconnectAttempts[botId] = (reconnectAttempts[botId] || 0) + 1;

                if (reconnectAttempts[botId] > MAX_RECONNECT) {
                    // فشل كتير — امسح الجلسة وأظهر QR جديد
                    console.log(`🔄 البوت ${botId} تجاوز المحاولات، إعادة QR...`);
                    reconnectAttempts[botId] = 0;
                    await deleteSessionFromDB(botId);
                    setTimeout(() => startEngine(bot), 3000);
                    return;
                }

                const delay = 5000 * Math.pow(2, reconnectAttempts[botId] - 1);
                console.log(`⚠️ إعادة اتصال البوت ${botId} بعد ${delay / 1000}s...`);
                setTimeout(() => startEngine(bot), delay);
            }

        } else if (connection === 'open') {
            // ✅ متصل — احفظ الجلسة فوراً
            console.log(`✅ البوت ${botId} متصل`);
            reconnectAttempts[botId] = 0;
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
    reconnectAttempts[botId] = 0;
    if (global.qrCodes) delete global.qrCodes[botId];
    console.log(`🛑 تم إيقاف البوت ${botId}`);
}

function isEngineRunning(botId) {
    return !!activeBots[botId];
}

module.exports = { startEngine, stopEngine, isEngineRunning };
