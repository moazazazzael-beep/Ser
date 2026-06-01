const db = require('./db');

// جلب كافة العملاء لعرضهم في جدول الإدارة
async function getAllBots() {
    const res = await db.query("SELECT * FROM bots");
    return res.rows;
}

// دالة لحذف عميل بشكل نهائي من النظام
async function deleteClient(clientId) {
    await db.query("DELETE FROM bots WHERE client_id = $1", [clientId]);
}

module.exports = { getAllBots, deleteClient };
