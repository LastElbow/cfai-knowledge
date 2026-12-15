# CFAIbot — Real Estate AI Chatbot (Cloudflare Stack)

Phase 1 serverless AI chatbot built on Cloudflare's free tier for a Filipino subdivision real estate business:

- **Cloudflare Workers + Workers Static Assets**: API + demo site + embeddable chat widget (`public/widget.js`)
- **Cloudflare Workers AI**: Grounded responses via `env.AI` (no external LLM API key required)
- **Durable Objects (SQLite)**: Per-visitor session history, rate limiting, and 24-hour alarm cleanup (`new_sqlite_classes` for Free Plan compatibility)
- **Workers KV + Cron Triggers**: Scheduled sync from read-only Google Docs & Google Sheets
- **Cloudflare Turnstile**: Bot protection on chat requests
- **Facebook Messenger Integration**: Webhook + Send API sharing the same `ChatSession` Durable Object, KV knowledge base, and Workers AI pipeline

> **Full Architecture, Quotas, Messenger Setup & Troubleshooting Guide:** See [docs/ARCHITECTURE_AND_MESSENGER_GUIDE.md](docs/ARCHITECTURE_AND_MESSENGER_GUIDE.md).

---

## Step-by-Step Setup Guide

### 1. Install Dependencies
Make sure Node.js LTS is installed, then run:

```powershell
npm install
```

### 2. Log In to Cloudflare (Wrangler CLI)
```powershell
npx wrangler login
```
This opens your browser to authorize Wrangler with your Cloudflare account.

### 3. Create the Workers KV Namespace
```powershell
npx wrangler kv namespace create KNOWLEDGE_KV
```
Copy the printed `id` and replace `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` in `wrangler.toml`.

### 4. Prepare Google Docs & Google Sheets (Read-Only, No API Key Needed)
1. Open your Google Doc(s) and/or Google Sheet(s) -> click **Share**.
2. Under **General access**, change **Restricted** to **Anyone with the link -> Viewer**.
3. Copy the document/spreadsheet IDs from their URLs (`https://docs.google.com/.../d/<ID>/edit`) and set them in `wrangler.toml`:
   ```toml
   GOOGLE_DOC_IDS = "your-doc-id-1"
   GOOGLE_SHEET_IDS = "your-sheet-id-1"
   ```
   *(For multi-tab Google Sheets, append `:gid` from the tab's URL, e.g. `"your-sheet-id:0,your-sheet-id:123456"`.)*

### 5. Cloudflare Turnstile (Optional — Disabled by Default for Testing)
Turnstile is disabled (`TURNSTILE_ENABLED = "false"`) in `wrangler.toml` so you can test right away without any Turnstile or Google Cloud keys.
Before going public in production:
1. In the **Cloudflare Dashboard**, go to **Turnstile -> Add Widget**.
2. Add `localhost` (for local testing) and your `*.workers.dev` / custom domain.
3. Put the **Site Key** into `wrangler.toml` (`TURNSTILE_SITE_KEY`) and set `TURNSTILE_ENABLED = "true"`.
4. Add `TURNSTILE_SECRET_KEY` to `.dev.vars` (locally) and `wrangler secret put TURNSTILE_SECRET_KEY` (production).

### 6. Configure Local Secrets (Optional)
No `.dev.vars` secrets are required right now. Only copy `.dev.vars.example` to `.dev.vars` later if you turn on Turnstile or want to use `POST /api/sync` with `SYNC_SECRET`.

### 7. Run Locally
Start the local dev server:
```powershell
npm run dev
```

Open `http://localhost:8787` in your browser and send a message! When KV is empty, the Worker automatically fetches your link-shared Google Docs/Sheets on the first chat message (and Cron refreshes it every 4 hours).

*(Optional)* If you later want to force an immediate re-sync without waiting for Cron, set `SYNC_SECRET` in `.dev.vars` and call:
```powershell
Invoke-RestMethod -Method Post -Uri "http://localhost:8787/api/sync" -Headers @{ Authorization = "Bearer <SYNC_SECRET>" }
```

### 8. Deploy to Cloudflare
Deploy the Worker (from CLI, or connect the repo in the Cloudflare Dashboard):
```powershell
npm run deploy
```

Then send one test message on your live `*.workers.dev` URL to populate Workers KV immediately.
