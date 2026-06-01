# استخدام نسخة Node.js 20 الرسمية والمستقرة
FROM node:20

# تثبيت متطلبات مكتبة whatsapp-web.js (مهم جداً عند التشغيل على Linux)
RUN apt-get update && apt-get install -y \
    chromium \
    libnss3 \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpangocairo-1.0-0 \
    && rm -rf /var/lib/apt/lists/*

# تحديد مكان العمل
WORKDIR /app

# نسخ ملفات تعريف المكتبات أولاً (لتحسين سرعة الـ Build)
COPY package*.json ./

# تثبيت المكتبات
RUN npm install

# نسخ باقي ملفات المشروع
COPY . .

# تعيين المنفذ الذي سيعمل عليه التطبيق
EXPOSE 3000

# تشغيل السيرفر الأساسي (server.js)
CMD ["node", "server.js"]
