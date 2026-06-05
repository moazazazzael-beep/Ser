const db = require('./db');

// ✅ جلب كل المستخدمين مع عدد بوتاتهم
async function getAllUsers() {
    const res = await db.query(`
        SELECT u.*, COUNT(b.id)::int AS bots_count
        FROM users u
        LEFT JOIN bots b ON b.user_id = u.id
        GROUP BY u.id
        ORDER BY u.created_at DESC
    `);
    return res.rows;
}

// ✅ حذف مستخدم مع كل بوتاته ورسائله
async function deleteUser(userId) {
    // احذف الرسائل أولاً
    const bots = await db.query("SELECT id FROM bots WHERE user_id = $1", [userId]);
    for (const bot of bots.rows) {
        await db.query("DELETE FROM auth_sessions WHERE bot_id = $1", [bot.id]);
        await db.query("DELETE FROM messages WHERE client_id = $1", [String(bot.id)]);
        await db.query("DELETE FROM conversations WHERE bot_id = $1", [bot.id]);
    }
    await db.query("DELETE FROM bots WHERE user_id = $1", [userId]);
    await db.query("DELETE FROM users WHERE id = $1", [userId]);
}

module.exports = { getAllUsers, deleteUser };
