const { Pool } = require('pg');

/**
 * نقوم بسحب رابط قاعدة البيانات من متغيرات البيئة (Secrets).
 * إذا كنت تعمل محلياً، سيستخدم الرابط الموجود، 
 * وإذا كنت على Fly.io، سيستخدم الرابط الذي أضفته في الـ Secrets تلقائياً.
 */
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    // إعدادات أمان إضافية لضمان استقرار الاتصال مع Neon
    ssl: {
        rejectUnauthorized: false
    }
});

// تصدير دالة الاستعلام لسهولة استخدامها في باقي الملفات
module.exports = { 
    query: (text, params) => pool.query(text, params) 
};

