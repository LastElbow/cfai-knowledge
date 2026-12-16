# Implementation Plan: Human Agent Handoff (Approach A — Durable Object Pause + `message_echoes`)

> **Context for a new session:** This repo (`CFAIbot`) is a Cloudflare Workers real-estate AI chatbot supporting both a web widget (`channel: "web"`) and Facebook Messenger (`channel: "messenger"`). Read `docs/ARCHITECTURE_AND_MESSENGER_GUIDE.md` for full system context.

## 1. Goal
Allow a Facebook Messenger conversation to seamlessly transition from the AI bot to a **real human sales agent** (replying in Meta Business Suite / Facebook Page Inbox) and automatically resume the AI bot later — **without** configuring Meta's Handover Protocol UI.

### Core Behaviors
1. **User-requested handoff:** User asks to speak with an agent (detected via keyword match or an `[HANDOFF]` tag emitted by the LLM) → bot sends one polite handoff reply, switches `ChatSession` to `mode = "human"` with a sliding inactivity timeout (default **4 hours**), and optionally pings an agent alert webhook.
2. **Agent-initiated takeover (`message_echoes`):** If a human agent manually replies to a customer in Meta Business Suite / Page Inbox at any time, the Worker detects the non-bot echo and immediately sets `mode = "human"` (and resets the 4-hour sliding timer on every subsequent human message).
3. **Silent while paused:** While `mode === "human"`, incoming Messenger messages from that user return `200 OK` without calling Workers AI (0 neurons spent, no typing indicator, no bot interruptions).
4. **Clean bot restart (3 ways):**
   - **Automatic sliding timeout:** After `HANDOFF_PAUSE_MINUTES` (default `240` = 4 hours) of inactivity, `ChatSession` automatically treats `mode` as `"bot"` again.
   - **User resume command:** User types `"resume bot"`, `"ask ai"`, or `"bot"` to wake the AI immediately.
   - **Optional agent resume command:** If a human agent sends a closing keyword (e.g., `#bot` or `#resolved`), immediately resume `"bot"` mode.
5. **Web widget behavior:** On `channel === "web"`, never go silent (there is no Meta Business Suite inbox for web visitors) — instead keep the bot active and include official contact details / Messenger link in the reply.

---

## 2. File-by-File Implementation Plan

### Step 1: Update Types (`src/types.ts`)
- Add:
  ```ts
  export type SessionMode = "bot" | "human";
  ```
- Extend `ChatResponse`:
  ```ts
  export interface ChatResponse {
    sessionId: string;
    reply: string;
    quickReplies?: string[];
    timestamp: number;
    handoff?: boolean; // true when this turn triggered human handoff
    paused?: boolean;  // true when session is already in human mode (no reply sent)
  }
  ```
- Extend `Env` with optional config/secrets:
  ```ts
  HANDOFF_PAUSE_MINUTES?: string; // public var in wrangler.toml, default "240" (4h)
  HANDOFF_WEBHOOK_URL?: string;   // optional secret (Telegram/Discord/Slack alert URL)
  ```

### Step 2: Add Pause/Resume State to Durable Object (`src/durable-objects/ChatSession.ts`)
Reuse the existing SQLite `meta` table (no schema migration needed!).
- Store keys in `meta`:
  - `mode`: `"bot"` | `"human"`
  - `paused_until`: epoch ms string (e.g. `String(Date.now() + durationMs)`)
- Add 3 internal HTTP routes in `ChatSession.fetch()`:
  1. **`GET /mode`**:
     - Reads `mode` and `paused_until`.
     - If `mode === "human"` and `paused_until` exists and `Date.now() >= Number(paused_until)`: auto-resets `mode` to `"bot"` and clears `paused_until`.
     - Returns `{ mode: "bot" | "human", pausedUntil: number | null }`.
  2. **`POST /pause`**:
     - Body: `{ durationMs?: number }` (defaults to `4 * 60 * 60 * 1000`).
     - Sets `mode = "human"`, `paused_until = String(Date.now() + durationMs)`.
     - Resets the Durable Object alarm (`setAlarm(Date.now() + SESSION_TTL_MS)`) so the session isn't wiped prematurely during an active handoff.
     - Returns `{ ok: true, mode: "human", pausedUntil }`.
  3. **`POST /resume`**:
     - Sets `mode = "bot"`, `paused_until = "0"`.
     - Returns `{ ok: true, mode: "bot" }`.

### Step 3: Add `[HANDOFF]` Detection to LLM (`src/services/llm.ts`)
- Update `LlmReply`:
  ```ts
  export interface LlmReply {
    reply: string;
    quickReplies: string[];
    handoff: boolean;
  }
  ```
- In `buildSystemPrompt()`:
  - Add a rule: if the customer explicitly asks to talk to a real person/sales agent, wants a live agent to compute a custom quote, or asks to schedule a site tripping with a human, politely let them know a sales agent will assist them shortly and append `[HANDOFF]` on its own line at the very end (after or before `[QUICK_REPLIES: ...]`).
- In `parseReplyAndQuickReplies(rawText)`:
  - Detect `/\[HANDOFF\]/i` → set `handoff = true` and strip `[HANDOFF]` cleanly from the returned `reply` so the customer never sees the raw tag.

### Step 4: Wire Handoff & Pause Logic in Chat Engine (`src/services/chat-engine.ts`)
Add lightweight helper functions:
- `isResumeBotCommand(text: string): boolean` — matches trimmed/lowercased `"bot"`, `"resume bot"`, `"ask ai"`, `"ai assistant"`.
- `isExplicitHandoffRequest(text: string): boolean` — fast regex/phrase match for obvious English & Taglish requests (e.g. `"talk to an agent"`, `"real person"`, `"human agent"`, `"live agent"`, `"kausap na agent"`, `"may tao ba"`, `"speak to sales"`).
- `getPauseDurationMs(env: Env): number` — parses `env.HANDOFF_PAUSE_MINUTES` (default `240` min = 4 hours).

In `processChatMessage(env, input)`:
1. Look up `ChatSession` stub (`${input.channel}:${input.sessionId}`).
2. **If `input.channel === "messenger"`:**
   - Call `GET https://do/mode`.
   - **If `mode === "human"`:**
     - If `isResumeBotCommand(input.message)`:
       - Call `POST https://do/resume`, then return a friendly welcome-back reply (or continue processing normally).
     - Otherwise:
       - Optionally append the user's message to `ChatSession` via `POST https://do/append` (so if the bot resumes later, it has full context).
       - Return `{ sessionId: input.sessionId, reply: "", timestamp: Date.now(), paused: true }` immediately — **do NOT call Workers AI or increment rate limits**.
3. Run the normal flow (rate limit → append user message → load history + KV → `generateReply`).
4. **If `input.channel === "messenger"` and (`llmResult.handoff || isExplicitHandoffRequest(input.message)`):**
   - Call `POST https://do/pause` with `{ durationMs: getPauseDurationMs(env) }`.
   - Append a short note to the reply (if not already mentioned): e.g., `"\n\n(Our AI assistant is now paused while you wait for an agent. Type \"resume bot\" anytime to chat with me again.)"`
   - Omit `quickReplies` on the handoff message (or only include `"Resume bot"`), so tapping a button doesn't confuse the paused state.
   - If `env.HANDOFF_WEBHOOK_URL` is configured, fire a best-effort `POST` notification (wrapped in `try/catch` so notification failures never break chat) containing `sessionId` and the last few messages from `history`.
   - Return `{ ..., handoff: true }`.

### Step 5: Handle `message_echoes` & Bot Metadata in Messenger Route (`src/routes/messenger.ts`)
> **CRITICAL META GOTCHA:** On `message_echoes` events (`event.message.is_echo === true`), **`event.sender.id` is your Facebook Page ID** and **`event.recipient.id` is the customer's PSID**! Make sure to use `event.recipient.id` when pausing the customer's `ChatSession`.

1. **Tag every bot-sent message:**
   - In `sendMessengerReply()`, include `metadata: "CFAI_BOT"` inside `messagePayload`:
     ```ts
     const messagePayload: Record<string, unknown> = {
       text: safeText,
       metadata: "CFAI_BOT",
     };
     ```
2. **Extend `MessengerEvent.message` type:**
   ```ts
   message?: {
     mid?: string;
     text?: string;
     is_echo?: boolean;
     app_id?: number;
     metadata?: string;
     quick_reply?: { payload?: string };
     attachments?: unknown[];
   };
   ```
3. **Handle `event.message?.is_echo === true` inside `handleMessagingEvent()`:**
   - If `event.message.metadata === "CFAI_BOT"` or `event.message.app_id` is truthy → **bot sent it** → `return` (ignore).
   - Otherwise → **a human agent replied from Meta Business Suite / Facebook Page Inbox!**
     - Extract `customerPsid = event.recipient?.id?.trim()`. If missing, return.
     - Look up `ChatSession` for `messenger:${customerPsid}`.
     - Optional: if `event.message.text?.trim().toLowerCase() === "#bot"`, call `POST https://do/resume` and return.
     - Otherwise, call `POST https://do/pause` with `{ durationMs: getPauseDurationMs(env) }` (resets the 4-hour sliding window).
     - Optional: if `event.message.text?.trim()`, append it to `ChatSession` as `role: "assistant"` so the AI knows what the human agent already answered if it resumes later.
     - `return` immediately (never send a reply to an echo!).
4. **Respect `result.paused` on normal user messages:**
   - Check `GET https://do/mode` (or let `processChatMessage` return `paused: true`) **before** calling `sendTypingIndicator(..., "typing_on")` so the customer doesn't see a fake typing bubble when the bot is paused!
   - If `result.paused`, return without calling `sendMessengerReply`.

### Step 6: Update Config & Docs (`wrangler.toml`, `.dev.vars.example`, `docs/ARCHITECTURE_AND_MESSENGER_GUIDE.md`)
- Add `HANDOFF_PAUSE_MINUTES = "240"` under `[vars]` in `wrangler.toml`.
- Document optional `HANDOFF_WEBHOOK_URL` in `.dev.vars.example`.
- Update `docs/ARCHITECTURE_AND_MESSENGER_GUIDE.md` with the handoff flow and `message_echoes` requirement.

---

## 3. Meta Dashboard Setup (Required After Deploy)
1. Go to **Meta for Developers → `cfai-messenger` → Use cases → Customize (Messenger) → Messenger API settings → 2. Generate access tokens**.
2. Click **Add Subscriptions** on your active Facebook Page's row.
3. Check **`message_echoes`** (keep **`messages`** checked too) → click **Save**.
4. *(No new Meta App Review permissions are required — `pages_messaging` already covers `message_echoes`.)*

---

## 4. Verification & Edge-Case Test Plan
Run `npm run typecheck`, deploy, subscribe `message_echoes`, and test all 6 scenarios on Messenger:

1. **Normal bot chat:** Send `"Available house models?"` → bot replies normally; verify the bot's own echo (`metadata: "CFAI_BOT"`) does **not** pause the bot on the next message.
2. **User-requested handoff:** Send `"Can I talk to a real agent?"` → bot sends handoff reply without `[HANDOFF]` visible; send a follow-up `"hello?"` → confirm **no typing indicator**, **no bot reply**, and **0 Workers AI calls** in Cloudflare Logs.
3. **User-triggered resume:** While paused, send `"resume bot"` → bot wakes up and answers subsequent questions normally.
4. **Agent-initiated takeover:** While bot is active, reply manually to the user from **Meta Business Suite / Page Inbox** → have the user send a follow-up message → confirm the bot stays **silent** (auto-paused by human echo).
5. **Sliding timeout:** Temporarily set `HANDOFF_PAUSE_MINUTES = "1"` to verify that after 1 minute of inactivity, the next user message automatically resumes `"bot"` mode.
6. **Web widget unaffected:** On the web demo (`/`), send `"Can I talk to an agent?"` → confirm the bot still replies with contact details and does **not** go silent on the next message.
