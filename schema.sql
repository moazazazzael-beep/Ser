-- NexaBot database schema (PostgreSQL)
-- Run once:  psql "$DATABASE_URL" -f schema.sql

CREATE TABLE IF NOT EXISTS users (
    id          SERIAL PRIMARY KEY,
    email       TEXT NOT NULL UNIQUE,
    password    TEXT NOT NULL,                 -- bcrypt hash
    is_admin    BOOLEAN NOT NULL DEFAULT false,
    is_active   BOOLEAN NOT NULL DEFAULT false, -- activated manually by admin
    plan        TEXT NOT NULL DEFAULT 'starter', -- 'starter' (1 bot) | 'pro' (2 bots)
    expires_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bots (
    id           SERIAL PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_name  TEXT NOT NULL,
    client_id    TEXT NOT NULL UNIQUE,
    prompt       TEXT,                         -- system prompt for the AI
    sheet_url    TEXT,                         -- Google Sheet (published CSV) with products/prices
    owner_phone  TEXT,                         -- receives booking alerts on WhatsApp
    is_active    BOOLEAN NOT NULL DEFAULT true,
    expires_at   TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_bots_user ON bots(user_id);

-- Log of every customer message and the bot's reply (client_id = bots.id as text)
CREATE TABLE IF NOT EXISTS messages (
    id          SERIAL PRIMARY KEY,
    client_id   TEXT NOT NULL,
    sender      TEXT,
    message     TEXT,
    reply       TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_messages_client ON messages(client_id, created_at DESC);

-- Short-term memory per customer (last 20 turns are kept)
CREATE TABLE IF NOT EXISTS conversations (
    id            SERIAL PRIMARY KEY,
    bot_id        INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    customer_jid  TEXT NOT NULL,
    role          TEXT NOT NULL,               -- 'user' | 'assistant'
    content       TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_conv_lookup ON conversations(bot_id, customer_jid, created_at DESC);

-- Lead tracking + automatic follow-up
CREATE TABLE IF NOT EXISTS customer_leads (
    id               SERIAL PRIMARY KEY,
    bot_id           INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    customer_jid     TEXT NOT NULL,
    last_message_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    booked           BOOLEAN NOT NULL DEFAULT false,
    follow_up_sent   BOOLEAN NOT NULL DEFAULT false,
    UNIQUE (bot_id, customer_jid)
);

-- Create your first admin (register from /register first, then run):
-- UPDATE users SET is_admin = true, is_active = true WHERE email = 'you@example.com';
