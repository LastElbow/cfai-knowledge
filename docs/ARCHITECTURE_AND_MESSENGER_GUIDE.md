# CFAIbot — Architecture, Cloudflare Quotas & Messenger Integration Guide

This document explains how **CFAIbot** works end-to-end on Cloudflare, its resource limits, how to connect and debug **Facebook Messenger**, and what to check before going live. It is written both as a personal reference and as a runbook for future developers/AI agents working on this repo.

---

## 1. System Architecture (Hub-and-Spoke)

**Cloudflare Workers (`src/index.ts`)** sits at the center and orchestrates every other service. Passive storage (Workers KV) never talks to Google Docs directly — the Worker fetches from Google Docs and writes to KV.

```text
  Website Chat Widget (public/widget.js)          Facebook Messenger (Meta)
           │                                                  │
           │ POST /api/chat                                   │ GET/POST /api/webhook/messenger
           ▼                                                  ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │                 Cloudflare Worker (src/index.ts)                    │
  │            Shared pipeline: src/services/chat-engine.ts             │
  └──────┬───────────────────┬───────────────────┬──────────────────┬───┘
         │                   │                   │                  │
         ▼                   ▼                   ▼                  ▼
  ┌──────────────┐   ┌──────────────┐   ┌──────────────┐   ┌────────────────┐
  │   Durable    │   │  Workers KV  │   │  Workers AI  │   │  Google Docs / │
  │   Objects    │   │(KNOWLEDGE_KV)│   │   (env.AI)   │   │  Sheets Export │
  │ (ChatSession)│   │  Edge cache  │   │ Llama 3.1 8B │   │ (on sync /     │
  │ SQLite+Alarm │   │              │   │              │   │  empty KV)     │
  └──────────────┘   └──────────────┘   └──────────────┘   └────────────────┘
```

### Role of Each Component

| Component | Where in Repo | Purpose |
|---|---|---|
| **Website Chat Widget** | `public/index.html`, `public/widget.js`, `public/styles.css` | Served by **Workers Static Assets** (`env.ASSETS`). Renders the chat UI, stores a browser `sessionId` in `sessionStorage`, calls `/api/chat`, and renders quick-reply buttons. |
| **Cloudflare Worker** | `src/index.ts`, `src/routes/*`, `src/services/chat-engine.ts` | Central backend & router. Coordinates session state, rate limiting, knowledge loading, AI inference, and channel adapters (`web` and `messenger`). |
| **Durable Objects (SQLite)** | `src/durable-objects/ChatSession.ts` | One isolated SQLite mini-database per visitor (`web:<sessionId>` or `messenger:<senderPSID>`). Stores up to 24 messages (fetches last 12 for prompt context), enforces rate limiting (20 msgs / 5 min), and auto-deletes idle sessions after 24h via `setAlarm()` + `alarm()`. |
| **Workers KV** | `src/services/knowledge.ts` (`KNOWLEDGE_KV`) | Fast, globally cached snapshot of your company/property info under key `"knowledge:latest"`. Prevents Google rate-limiting (`429`), avoids slow external fetches on every message, and shields visitors from half-edited docs. |
| **Google Docs / Sheets** | `src/services/google-workspace.ts` | Non-technical CMS. Fetched via public read-only export URLs (`/export?format=txt` and `/export?format=csv`) — no Google API key required as long as sharing is *"Anyone with the link → Viewer"*. |
| **Workers AI** | `src/services/llm.ts` (`env.AI`) | Runs Cloudflare-hosted LLMs (currently `@cf/meta/llama-3.1-8b-instruct-fast`) with system prompt + KV knowledge + DO chat history to generate grounded replies and `[QUICK_REPLIES: ...]`. |
| **Cron Triggers** *(optional)* | `wrangler.toml` (`[triggers]`) | Calls `scheduled()` in `src/index.ts` every 4 hours (`0 */4 * * *`) to refresh `KNOWLEDGE_KV`. Can also be refreshed manually via `POST /api/sync` (with `Authorization: Bearer <SYNC_SECRET>`) or automatically on the first chat when KV is empty. |
| **Cloudflare Turnstile** *(optional)* | `src/routes/chat.ts`, `src/services/turnstile.ts` | Bot protection on `/api/chat` (disabled during dev via `TURNSTILE_ENABLED = "false"`). Should be enabled before public web launch. |

### Durable Objects vs. D1 (When to Use Which)
- **Durable Objects (SQLite)** *(used here)*: Best for **isolated, per-visitor live state** (chat history, strict rate-limit counters, 24h auto-cleanup Alarms). You cannot easily run SQL `JOIN`s across all visitors.
- **Cloudflare D1** *(future addition)*: Best for **shared relational data across all visitors** (e.g., a `leads` table, site-tripping bookings, or an admin analytics dashboard). Using both together is a standard Cloudflare pattern.

---

## 2. Cloudflare Usage Quotas, AI Models & Monitoring

### Durable Objects Limits (SQLite-backed)
> `wrangler.toml` uses `new_sqlite_classes = ["ChatSession"]`, which is the backend supported on the Workers Free plan.

| Metric | Workers Free Plan *(Daily, resets 00:00 UTC)* | Workers Paid Plan *($5/mo base, Monthly)* |
|---|---|---|
| **Requests** *(fetches + alarms)* | **100,000 / day** | 1,000,000 / mo *(then $0.15 / M)* |
| **Compute Duration** | **13,000 GB-s / day** | 400,000 GB-s / mo *(then $12.50 / M GB-s)* |
| **SQLite Rows Read** | **5,000,000 / day** | 25B / mo *(then $0.001 / M)* |
| **SQLite Rows Written** *(includes `setAlarm` & deletes)* | **100,000 / day** | 50M / mo *(then $1.00 / M)* |
| **Account Storage** | **5 GB** | 5 GB included *(then $0.20 / GB-mo)* |

- **Per chat message in CFAIbot:** 4 DO requests (`/rate-limit`, `/append` user, `/history`, `/append` assistant) + ~5–7 SQLite rows written → ~14,000–25,000 messages/day on the Free tier.
- **Hard technical limits:** 128 MB memory per isolate, unlimited DO instances, up to 10 GB per DO (within 5 GB account cap on Free), max 100 columns/table, max 8 MB per row/value.

### Workers AI Neurons & Model Options
- **Free Tier:** **10,000 Neurons / day** (hard daily cap, resets 00:00 UTC). Paid overage: **$0.011 per 1,000 Neurons**.
- `env.AI.run(...)` only runs Cloudflare-hosted models, though your Worker can `fetch()` any external LLM API (Gemini, OpenAI, Claude, etc.) or route through **Cloudflare AI Gateway** by editing `generateReply()` in `src/services/llm.ts`.

| Model ID (`AI_MODEL` in `wrangler.toml`) | Neurons / 1M (In / Out) | ~Neurons / Msg *(1.5k in / 200 out)* | ~Free Msgs / Day | Notes |
|---|---|---|---|---|
| `@cf/ibm-granite/granite-4.0-h-micro` | 1,542 / 10,158 | ~4.3 | ~2,300 | Lowest neuron burn (~3x cheaper); test Taglish quality first. |
| `@cf/meta/llama-3.2-1b-instruct` | 2,457 / 18,252 | ~7.3 | ~1,350 | Very cheap, but 1B models may miss strict formatting/facts. |
| `@cf/qwen/qwen3-30b-a3b-fp8` | 4,625 / 30,475 | ~13.0 | ~770 | Strong MoE quality at 3B cost (watch for `<think>` tags). |
| `@cf/meta/llama-3.2-3b-instruct` | 4,625 / 30,475 | ~13.0 | ~770 | Fast, same cost tier as Llama 3.1 8B Fast. |
| `@cf/meta/llama-3.1-8b-instruct-fast` *(default)* | 4,119 / 34,868 | ~13.2 | ~750 | Great balance of grounded replies, Taglish, and cost. Also listed as `fp8-fast` in Cloudflare's catalog. |

*(Note: Workers AI's 10,000 free neurons/day is the practical bottleneck long before Durable Objects or KV limits.)*

### Where to Monitor Usage & Logs in Cloudflare Dashboard
- **Live & Historical Request Logs:** **Workers & Pages → `<worker-name>` → Observability → Logs** (enabled via `[observability] enabled = true` in `wrangler.toml`).
- **Durable Objects Metrics & Data:** **Workers & Pages → Durable Objects → `ChatSession` → Metrics** (requests, duration, SQLite rows, memory) and **Data Studio** (inspect SQLite tables).
- **Workers AI Usage:** **AI → Workers AI** (daily neuron usage chart).

---

## 3. Facebook Messenger Integration Guide

### How It Works in Code (`src/routes/messenger.ts`)
1. **`GET /api/webhook/messenger`** (`handleMessengerVerify`):
   - Validates `hub.mode === "subscribe"` and `hub.verify_token === env.META_VERIFY_TOKEN`, then returns `hub.challenge` as `text/plain`.
2. **`POST /api/webhook/messenger`** (`handleMessengerWebhook`):
   - Verifies Meta's `X-Hub-Signature-256` header using HMAC-SHA256 (`crypto.subtle`) with `env.META_APP_SECRET`.
   - Returns `200 EVENT_RECEIVED` **immediately** and processes messages inside `ctx.waitUntil(...)` so Meta never times out or retries duplicates.
   - Ignores bot-sent `message_echoes` (`metadata: "CFAI_BOT"` or truthy `app_id`), while treating echoes without bot metadata as a **human agent reply** from Meta Business Suite / Page Inbox — automatically pausing the AI (`mode: "human"`) for `HANDOFF_PAUSE_MINUTES` (default `240` minutes = 4 hours).
   - Supports **user-requested handoff** (via explicit phrases or `[HANDOFF]` from the LLM) and optional `HANDOFF_WEBHOOK_URL` alerts, staying completely silent (no typing indicator, no Workers AI calls) while paused.
   - Resumes `"bot"` mode automatically after the sliding `HANDOFF_PAUSE_MINUTES` timeout, when the customer types `"resume bot"` / `"ask ai"` / `"bot"`, or when a human agent sends `#bot` / `#resolved`.
   - Replies politely to non-text attachments (stickers/images) when in `"bot"` mode.
   - Sends `sender_action: "typing_on"`, calls the shared `processChatMessage(env, { channel: "messenger", sessionId: senderPsid, message })`, and posts the reply (tagged with `metadata: "CFAI_BOT"`) to Meta's Send API (`https://graph.facebook.com/v21.0/me/messages`).
   - Truncates quick-reply button `title`s to Meta's **20-character limit** while storing the full question in `payload` (and reads `quick_reply.payload` first when tapped).

### Step-by-Step Meta Setup
1. **Create a Meta App** at [developers.facebook.com](https://developers.facebook.com/):
   - Use case: **"Engage with customers on Messenger from Meta"**.
   - Business portfolio: select **"I don't want to connect a business portfolio yet"** for dev/testing (you can link one later before going public).
2. **Collect 2 keys from Meta:**
   - **App Secret:** Left sidebar → **App settings → Basic → App Secret** (click *Show*).
   - **Page Access Token:** **Use cases → Customize (Messenger) → Messenger API settings → 2. Generate access tokens** → connect your Facebook Page → click **Generate** (copy immediately; Meta only shows it once).
3. **Add 3 Secrets to Cloudflare** *(Dashboard → Workers & Pages → `<worker>` → Settings → Variables and Secrets → Add as **Secret**, or via `npx wrangler secret put <NAME>`)*:
   - `META_APP_SECRET` — your Meta App Secret
   - `META_PAGE_ACCESS_TOKEN` — your Page Access Token
   - `META_VERIFY_TOKEN` — any random secret string you invent (e.g., `cfaibot-messenger-verify-2026`)
4. **Deploy the Worker** (`npm run deploy` or commit & push to your connected GitHub repo).
5. **Configure & Verify the Webhook in Meta:**
   - Under **1. Configure webhooks**, click **Edit / Configure**:
     - **Callback URL:** `https://<YOUR-WORKER>.workers.dev/api/webhook/messenger` *(must be `https://`, no trailing slash)*
     - **Verify token:** the exact `META_VERIFY_TOKEN` saved in Cloudflare
     - Click **Verify and save**.
6. **Subscribe the Page to `messages` and `message_echoes` (Critical Step!):**
   - Under **2. Generate access tokens**, click **Add Subscriptions** on your Page's row → check **`messages`** and **`message_echoes`** (and optionally **`messaging_postbacks`**) → **Save**.
   - Verify the row now displays **`messages, message_echoes`** instead of *"No fields subscribed."*
7. **Test in Development Mode (`Unpublished`):**
   - Your new Meta App starts as **`Unpublished`** (Development Mode). Page Admins and App Roles (Developers/Testers) can message the Page right away without App Review.

---

## 4. Troubleshooting Checklist (For Humans & Future AI Agents)

| Symptom | Most Likely Cause | How to Verify & Fix |
|---|---|---|
| **Meta says "The callback URL or verify token couldn't be validated"** | New code not deployed yet, missing/mismatched `META_VERIFY_TOKEN`, or wrong URL path. | Open in browser: `https://<WORKER>/api/webhook/messenger?hub.mode=subscribe&hub.verify_token=<TOKEN>&hub.challenge=TEST123`<br>• `API route not found` → deploy/push latest code<br>• `META_VERIFY_TOKEN is not configured` → add secret & deploy<br>• `Forbidden` → token mismatch / extra whitespace<br>• `TEST123` → endpoint works; check URL has no trailing slash |
| **Cloudflare Logs show `GET` succeeded, but NO `POST` when messaging the Page** | Page is not subscribed to `messages` in Meta. | In Meta **Messenger API settings → 2. Generate access tokens**, click **Add Subscriptions** on the Page row, check **`messages`**, and save. |
| **Cloudflare Logs show `POST ... 403` (`Invalid signature`)** | `META_APP_SECRET` in Cloudflare doesn't match Meta App Secret. | Re-copy **App settings → Basic → App Secret** into Cloudflare `META_APP_SECRET` secret (no spaces/newlines). |
| **Cloudflare Logs show `POST ... 500`** | Missing `META_APP_SECRET` or `META_PAGE_ACCESS_TOKEN`. | Confirm both secrets exist in Cloudflare Worker **Variables and Secrets** and are deployed. |
| **Dashboard Meta keys disappear after a GitHub push** | Added as plain-text `Variable` instead of `Secret` (Wrangler overwrites plain-text vars on deploy). | Always add tokens as **`Type: Secret`** in Cloudflare Dashboard. `keep_vars = true` is also set in `wrangler.toml` to prevent wiping dashboard-managed vars. |
| **Cloudflare Logs show `POST ... 200` + `Messenger Send API error`** | Expired/invalid Page Access Token, wrong Page token, or Meta API restriction. | Inspect the logged Graph API error JSON in Cloudflare Observability Logs; regenerate `META_PAGE_ACCESS_TOKEN` if expired/invalid. |
| **Bot replies to admin account, but ignores other Facebook users** | Meta App is still **`Unpublished`** (Development Mode). | Add test users under **App roles**, or complete Meta App Review for **`pages_messaging`** and publish the app. |
| **Bot keeps replying after a human agent messages in Page Inbox** | Page is not subscribed to `message_echoes` in Meta. | In Meta **Messenger API settings → 2. Generate access tokens**, click **Add Subscriptions** on the Page row and make sure **`message_echoes`** is checked alongside **`messages`**. |
| **Bot goes silent after its own reply** | Bot echoes are missing `metadata: "CFAI_BOT"` or `app_id`. | Ensure `sendMessengerReply()` in `src/routes/messenger.ts` sends `metadata: "CFAI_BOT"` and `handleEchoEvent()` checks `metadata === "CFAI_BOT" \|\| Boolean(msg.app_id)`. |
| **Bot gives outdated property prices/info** | `KNOWLEDGE_KV` still holds the previous snapshot (especially if Cron is disabled). | Call `POST /api/sync` with `Authorization: Bearer <SYNC_SECRET>` (or delete `knowledge:latest` in KV to trigger auto-sync on next chat, or re-enable `[triggers]` Cron). |

---

## 5. Pre-Public-Launch Checklist

Before opening this chatbot to public customers:
- [ ] **Rotate secrets** if any were ever pasted in logs/chat (`META_APP_SECRET` via Meta App Settings → Reset, `META_PAGE_ACCESS_TOKEN` via Regenerate, then update Cloudflare Secrets).
- [ ] **Enable Turnstile** on web chat (`TURNSTILE_ENABLED = "true"`, real `TURNSTILE_SITE_KEY`, and `TURNSTILE_SECRET_KEY` secret) so bots can't burn your Workers AI neuron quota.
- [ ] **Lock down `ALLOWED_ORIGINS`** in `wrangler.toml` to your real website domain(s) instead of `*`.
- [ ] **Re-enable Cron Triggers** (`crons = ["0 */4 * * *"]`) if your team regularly updates Google Docs/Sheets.
- [ ] **Meta App Review & Publish (for public Messenger users):**
  - Add a **Privacy Policy URL** in Meta App Settings → Basic.
  - Link/verify a **Business Portfolio** if required by Meta.
  - Under **Request permission**, request **only `pages_messaging`** (uncheck unused optional permissions like `pages_read_engagement`, `pages_utility_messaging`, `business_management` so Meta doesn't reject the review).
  - Switch the Meta App from **Unpublished** to **Published**.
