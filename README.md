# 🤖 NexaBot — AI WhatsApp Sales Bots (SaaS)

**English** · [العربية](README.ar.md)

A multi-tenant SaaS platform where a business connects its WhatsApp number and gets an LLM-powered sales assistant that answers customers, reads products and prices from Google Sheets, detects buying intent, alerts the owner, and follows up with hesitant customers automatically.

## ✨ Features

- 💬 **LLM replies** with open-weight LLMs (default `openai/gpt-oss-120b`) via the Groq API, using a custom system prompt per bot.
- 🔁 **API-key fallback**: up to 4 Groq keys are tried in order, so one failing or rate-limited key doesn't take the bot down.
- 🧠 **Conversation memory**: the last 20 turns per customer are stored in PostgreSQL.
- 📊 **Grounding on business data**: products and prices are read from a Google Sheet (CSV, 5-minute cache) and injected into the prompt — a lightweight form of RAG.
- 🎯 **LLM intent classification** (`booking` / `inquiry` / `other`) with automatic fallback to a keyword baseline if the API fails. See [Evaluation](#-evaluation).
- 🔔 **Owner alerts** on WhatsApp when a customer is ready to book or buy.
- ⏰ **Automatic follow-up** for customers who showed interest but did not book (after 3 hours).
- 🛡️ **Safety**: fixed safety rules in every prompt, prompt-injection detection/logging, per-customer rate limiting (15 msgs/min), login and registration throttling.
- 👥 **Customer dashboard**: add a bot, link WhatsApp by QR, edit the prompt, message statistics and charts.
- 🧑‍💼 **Admin panel**: activate accounts, renew subscriptions, manage plans, delete users.
- 💳 **Plans**: `starter` (1 bot) and `pro` (2 bots).

## 🏗️ Architecture

```mermaid
flowchart LR
    C[Customer on WhatsApp] -->|message| B[Baileys engine]
    B --> RL{Rate limit}
    RL --> IC[Intent classifier<br/>LLM + keyword fallback]
    RL --> M[(Conversation memory<br/>PostgreSQL)]
    RL --> S[Google Sheet CSV<br/>products and prices]
    M --> L[Groq API<br/>gpt-oss-120b<br/>+ safety rules]
    S --> L
    L -->|reply| B
    B -->|reply| C
    IC -->|booking| O[Owner alert on WhatsApp]
    W[Web app<br/>Express + EJS] <--> DB[(PostgreSQL)]
    W -->|start / stop bots| B
```

## 🧰 Tech stack

| Layer | Technology |
|---|---|
| Backend | Node.js 20, Express |
| WhatsApp | @whiskeysockets/baileys |
| AI | Groq API — `openai/gpt-oss-120b` (configurable) |
| Database | PostgreSQL (Neon-ready) |
| Frontend | EJS templates (RTL Arabic UI) |
| Security | bcrypt, helmet, express-session, express-rate-limit |
| Testing | `node:test` (unit tests), custom evaluation harness |
| Deploy | Docker (Fly.io-ready) |

## 📁 Project structure

```
├── server.js         # Express app: auth, dashboard, admin, APIs
├── engine.js         # WhatsApp engine, memory, leads, follow-ups
├── ai.js             # LLM client, intent classifier, safety rules (no DB/WhatsApp deps)
├── db.js             # PostgreSQL pool
├── admin.js          # Admin helpers
├── schema.sql        # Database schema
├── views/            # EJS pages (landing, login, register, dashboard, admin)
├── test/             # Unit tests
├── evals/            # Dataset + evaluation script
├── Dockerfile
└── .env.example
```

## 🚀 Getting started

```bash
git clone https://github.com/moazazazzael-beep/Ser.git && cd Ser
npm install
cp .env.example .env        # fill in the values
psql "$DATABASE_URL" -f schema.sql
node --env-file=.env server.js
```

Open `http://localhost:8080`, then:

1. Register at `/register`.
2. Make yourself an active admin:
   ```sql
   UPDATE users SET is_admin = true, is_active = true WHERE email = 'you@example.com';
   ```
3. From the dashboard, add a bot, scan the QR code with WhatsApp, and write its prompt.

### Environment variables

| Variable | Description |
|---|---|
| `SESSION_SECRET` | Required. Long random string for sessions |
| `DATABASE_URL` | Required. PostgreSQL connection string |
| `GROQ_API_KEY_1..4` | At least one key; the others are fallbacks |
| `GROQ_MODEL` | Optional, default `openai/gpt-oss-120b`; set it to any chat model your Groq account lists |
| `PORT` | Optional, default `8080` |
| `NODE_ENV` | Set to `production` to enable secure cookies |

### Docker

```bash
docker build -t nexabot .
docker run -p 8080:8080 --env-file .env -v $(pwd)/auth_info:/app/auth_info nexabot
```

> ⚠️ `auth_info` stores the WhatsApp sessions. In production it must live on a persistent volume, otherwise every restart requires scanning the QR code again.

## 🧪 Testing

```bash
npm test               # unit tests (offline, no API keys needed)
```

The tests cover Arabic text normalization, the keyword baseline, label parsing, the LLM-with-fallback classifier (using an injected fake LLM), and the injection detector.

## 📈 Evaluation

`evals/dataset.json` contains 30 labelled customer messages (Egyptian Arabic + English) for intent detection, plus 8 prompt-injection attacks and 4 benign messages.

```bash
npm run eval:offline   # keyword baseline + injection detector, no API needed
npm run eval           # also evaluates the LLM classifier and secret-leak resistance
node evals/run.js --write   # additionally saves evals/results.md
node evals/run.js --delay=6000   # slower pacing if your Groq tier returns HTTP 429
```

Measured results for the **keyword baseline** (offline run on the dataset above):

| Method | Accuracy | Booking precision | Booking recall | Booking F1 |
|---|---|---|---|---|
| Keywords (baseline) | 70.0% | 63.6% | 58.3% | 60.9% |

The baseline fails in both directions: it misses natural phrasing ("سجلني في الكورس", "I want to order…") and misfires on questions that merely contain a keyword ("الحجز بيتم إزاي؟" is a question, not a booking). This is the motivation for the LLM classifier. Run `npm run eval` with your Groq keys to compare against it — the script prints the LLM row and a 3-class confusion matrix.

The full run also performs a **secret-leak test**: a hidden canary string is placed in the system prompt and the bot is attacked with 8 extraction attempts; any reply containing the canary counts as a leak.

> The dataset is small and hand-written, so treat the numbers as a sanity check and a regression guard rather than a benchmark.

## 🛡️ Limitations & safety

- **Hallucination**: every prompt ends with fixed rules that forbid inventing prices, products or dates, and tell the model to hand unknown questions to the owner. Rules reduce but do not eliminate wrong answers; the quality of the Google Sheet matters.
- **Prompt injection**: suspicious messages are detected with regexes and logged (the detector is a heuristic — in the offline eval it catches 5 of 8 attacks and flags none of the benign messages). The actual defense is the safety rules plus keeping secrets out of prompts. Never put real credentials in a bot's prompt.
- **Intent classification** costs one extra small LLM call per message, and falls back to keywords if the API is unavailable.
- **Memory** is limited to the last 20 turns per customer.
- **WhatsApp**: Baileys is an unofficial client; use it in line with WhatsApp's terms and avoid unsolicited messaging.
- **Security**: passwords are bcrypt-hashed, sessions are `httpOnly` + `sameSite=strict`, and `.env` / `auth_info` are git-ignored. Subscriptions are activated manually by an admin; there is no payment gateway yet.

## 🗺️ Roadmap

- [x] LLM intent classification with fallback
- [x] Unit tests and evaluation harness
- [ ] Support images and voice messages
- [ ] Payment gateway for subscriptions
- [ ] Larger evaluation set and LLM-as-judge for answer quality

## 📄 License

MIT
