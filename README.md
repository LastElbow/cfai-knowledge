# CFAIbot — Real Estate AI Chatbot (Cloudflare Stack)

Phase 1 serverless AI chatbot built on Cloudflare's free tier for a Filipino subdivision real estate business:

- **Cloudflare Workers + Workers Static Assets**: API + demo site + embeddable chat widget (`public/widget.js`)
- **Cloudflare Workers AI**: Grounded responses via `env.AI` (no external LLM API key required)
- **Durable Objects (SQLite)**: Per-visitor session history, rate limiting, and 24-hour alarm cleanup (`new_sqlite_classes` for Free Plan compatibility)
- **Workers KV + Cron Triggers**: Scheduled sync from read-only Google Docs & Google Sheets
- **Cloudflare Turnstile**: Bot protection on chat requests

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

### 4. Prepare Google Docs & Google Sheets (Read-Only)
1. In **Google Cloud Console**, create a project (free), go to **APIs & Services -> Library**, and enable:
   - **Google Docs API**
   - **Google Sheets API**
2. Go to **APIs & Services -> Credentials -> Create Credentials -> API Key**.
   - *(Recommended)* Restrict the key to only **Google Docs API** and **Google Sheets API**.
3. Set your Google Doc(s) and Sheet(s) sharing to **"Anyone with the link -> Viewer"**.
4. Copy the document/spreadsheet IDs from their URLs (`https://docs.google.com/.../d/<ID>/edit`) and set them in `wrangler.toml`:
   ```toml
   GOOGLE_DOC_IDS = "your-doc-id-1"
   GOOGLE_SHEET_IDS = "your-sheet-id-1"
   ```

### 5. Set Up Cloudflare Turnstile
1. In the **Cloudflare Dashboard**, go to **Turnstile -> Add Widget**.
2. Add `localhost` (for local testing) and your `*.workers.dev` / custom domain.
3. Put the **Site Key** into `wrangler.toml` (`TURNSTILE_SITE_KEY`).
4. Keep the **Secret Key** private for `.dev.vars` and `wrangler secret put`.
   *(For initial local testing, `wrangler.toml` and `.dev.vars.example` already come pre-filled with Cloudflare's official always-pass test keys.)*

### 6. Configure Local Secrets (`.dev.vars`)
Copy `.dev.vars.example` to `.dev.vars` and fill in your values:

```powershell
Copy-Item .dev.vars.example .dev.vars
```

### 7. Run Locally & Sync Knowledge
Start the local dev server:
```powershell
npm run dev
```

Trigger a manual knowledge sync in another terminal (replace `<SYNC_SECRET>` with your value in `.dev.vars`):
```powershell
Invoke-RestMethod -Method Post -Uri "http://localhost:8787/api/sync" -Headers @{ Authorization = "Bearer <SYNC_SECRET>" }
```

Then open `http://localhost:8787` in your browser and test the chat widget!

### 8. Deploy to Cloudflare
Upload your production secrets (you will be prompted to paste each value):
```powershell
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put GOOGLE_API_KEY
npx wrangler secret put SYNC_SECRET
```

Deploy the Worker:
```powershell
npm run deploy
```

After deploying, trigger the initial sync on your live URL (`https://cfaibot.<your-subdomain>.workers.dev/api/sync`) so Workers KV is populated right away instead of waiting for the first Cron run.
