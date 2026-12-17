# Research: Meta Messenger Echo Detection, User Profile Lookup, and Webhook Reliability Limits

> **Ticket:** [`LastElbow/cfai-knowledge#2`](https://github.com/LastElbow/cfai-knowledge/issues/2)  
> **Scope:** Meta Graph API v21.0+ Messenger Platform behaviors, permissions, and failure modes, grounded in CFAIbot's current webhook handler (`src/routes/messenger.ts`).

---

## Executive Summary & Critical Findings for CFAIbot

1. **Critical Bug in Current Echo Filter (`src/routes/messenger.ts:177`):** CFAIbot currently ignores echoes using `if (msg.metadata === BOT_MESSAGE_METADATA || Boolean(msg.app_id)) return;`. Since Graph API v12.0+, replies sent by human agents from the native **Facebook Page Inbox / Meta Business Suite** include **`app_id: 26390203743090`**. Because `Boolean(msg.app_id)` is `true` for that value, **CFAIbot currently ignores human replies from Meta Business Suite instead of pausing the bot**. Replace `Boolean(msg.app_id)` with an explicit check against CFAIbot's own `META_APP_ID` (plus `msg.metadata === "CFAI_BOT"`), and disable Meta Business Suite Inbox Automations (Instant Reply / Away Message) so automated Page greetings do not trigger false human takeovers.
2. **User Profile API Requires `Business Asset User Profile Access` + App Review:** Fetching `first_name` / `last_name` via `GET /v21.0/{PSID}` requires both `pages_messaging` and the **`Business Asset User Profile Access`** feature approved via Meta App Review (Advanced Access). Even when approved, lookups fail for phone-number-only accounts (`2018218`), non-opted-in entry points, and privacy-restricted users (`100` / subcode `33`). Profile lookup must always be **best-effort and non-blocking**, cached per PSID with a bounded TTL (24h–7d) rather than permanently.
3. **Zero Webhook Deduplication & Unhandled Send API Errors:** `src/routes/messenger.ts` properly ACKs `200 OK` immediately (avoiding Meta's 20-second timeout), but has **no `message.mid` deduplication** (Meta guarantees *at-least-once* delivery with up to 24h retries) and **no error-code branching or retry logic** in `callSendApi()`. Add a 24-hour deduplication window keyed on `message.mid` (and a composite key for `postback`), retry only transient/throttling errors (`1`, `2`, `4`, `613`, `80006`) with exponential backoff + jitter, and handle permanent/policy errors (`10/2018278`, `190`, `551`, `2022`) explicitly.

---

## 1. `message_echoes` Behavior & Human Agent Detection

### How `message_echoes` Works in Graph API v21.0+

When a Page subscribes to the `message_echoes` webhook field, Meta delivers a webhook event for **every outbound message sent by the Page**—whether sent via your app's Send API, another connected CRM app, or the native Facebook Page Inbox / Meta Business Suite (desktop web and mobile app).[^echoes-ref][^webhooks-ref]

Key payload properties inside `entry[].messaging[].message`:
- `is_echo: true`: Always `true` for outbound Page messages (`sender.id` is the Page ID; `recipient.id` is the customer's PSID).[^echoes-ref]
- `app_id`: Numeric Facebook App ID of the application that sent the message.[^echoes-ref]
  - **Native Page Inbox / Meta Business Suite:** Starting in Graph API v12.0+, messages sent from the Facebook Page Inbox / Meta Business Suite carry the fixed Page Inbox system App ID **`26390203743090`**.[^echoes-ref]
  - **Custom / Bot Apps:** Carry the sending app's own Facebook App ID.[^echoes-ref]
- `metadata`: Optional developer-defined string up to **1,000 characters**, set in the Send API `message.metadata` field.[^send-api-ref][^echoes-ref] Echoed back verbatim *only* when explicitly set on the original Send API request (never set by Page Inbox / Meta Business Suite).[^echoes-ref]
- `mid`: Unique message identifier for the echoed message.[^echoes-ref]
- `text` / `attachments`: Echoes carry text and/or attachments (images, videos, audio, files, stickers, templates, fallback attachments).[^echoes-ref]

### Edge Cases: Desktop Web, Mobile App, Saved Replies, Automated Replies, Attachments

| Outbound Source | Fires `message_echoes`? | `app_id` | `metadata` | Impact on CFAIbot |
| :--- | :--- | :--- | :--- | :--- |
| **CFAIbot Send API** (`src/routes/messenger.ts:134-151`) | Yes | CFAIbot's Meta App ID | `"CFAI_BOT"` | Must be **ignored** (self-echo). |
| **Meta Business Suite (Desktop Web & Mobile App)** manual reply | Yes | `26390203743090` (Page Inbox)[^echoes-ref] | Omitted | **Currently dropped by `Boolean(msg.app_id)`!** Must **pause** bot. |
| **Meta Business Suite Saved Replies** (canned responses sent by human) | Yes | `26390203743090`[^echoes-ref] | Omitted | Indistinguishable from typed human reply — **desirable** (pauses bot). |
| **Meta Business Suite Inbox Automations** (Instant Reply, Away Message, FAQ auto-replies) | Yes[^echoes-ref][^mbs-automations] | `26390203743090` (or Page automation) | Omitted | **Operational hazard:** Fires an echo on the buyer's first message without `CFAI_BOT` metadata, which will immediately pause CFAIbot. **Must be disabled in Meta Business Suite** when CFAIbot is active. |
| **Human agent sending attachments** (images, PDFs, brochures, stickers, videos) | Yes[^echoes-ref] | `26390203743090` | Omitted | `msg.text` may be empty/undefined while `msg.attachments` is populated. `handleEchoEvent` already pauses when `agentText` is empty (`src/routes/messenger.ts:195-211`), but skips `/append`; consider appending a synthetic note (e.g., `"[Agent sent an attachment]"`) so the LLM retains context on resume. |

### Reliability of `metadata` vs. `app_id` Filtering

- **`metadata` is the primary self-echo signal:** Because Meta Business Suite and other third-party apps never send `metadata: "CFAI_BOT"`, checking `msg.metadata === BOT_MESSAGE_METADATA` is safe and unambiguous for every message CFAIbot sends via `sendMessengerReply()`. Note that `metadata` has a 1,000-character limit and is only echoed if included on the Send API payload.[^send-api-ref][^echoes-ref]
- **Why `Boolean(msg.app_id)` is broken:** `src/routes/messenger.ts:177` assumes `app_id` is absent for human replies. That was only true in legacy Graph API versions prior to v12.0; in v21.0, Page Inbox / Meta Business Suite sets `app_id: 26390203743090`.[^echoes-ref]
- **Recommended filter logic:**
  ```ts
  const PAGE_INBOX_APP_ID = 26390203743090;
  const ownAppId = env.META_APP_ID ? Number(env.META_APP_ID) : null;

  const isOwnBotEcho =
    msg.metadata === BOT_MESSAGE_METADATA ||
    (ownAppId !== null && msg.app_id === ownAppId);

  if (isOwnBotEcho) {
    return;
  }
  ```
  This guarantees CFAIbot ignores its own echoes (even if a future Send API call forgets `metadata`) while treating `26390203743090` (Meta Business Suite desktop/mobile) and any other human inbox tool as human agent intervention.

---

## 2. Messenger User Profile API (PSID → Buyer Display Name)

### Endpoint & Supported Fields

```http
GET https://graph.facebook.com/v21.0/{PSID}?fields=first_name,last_name,profile_pic&access_token={PAGE_ACCESS_TOKEN}
```

- Uses the customer's **Page-Scoped ID (PSID)** from the webhook event and the Page's **Page Access Token** (not a User or App Access Token).[^user-profile]
- Standard display fields: `first_name`, `last_name`, `name`, `profile_pic`. Request only the minimal fields needed (`fields=first_name,last_name`) if you do not need avatars.[^user-profile]

### Permissions & App Review Requirements

| Requirement | Development Mode | Live Mode (Real Buyers) |
| :--- | :--- | :--- |
| **`pages_messaging`** permission | Works for App Admins, Developers, Testers only[^user-profile] | Requires **Advanced Access** via Meta App Review[^user-profile] |
| **`Business Asset User Profile Access`** feature | Works for App Admins, Developers, Testers only[^user-profile] | **Mandatory** via Meta App Review (Advanced Access) to read user profile fields via PSID[^user-profile][^baupa] |

To pass App Review for `Business Asset User Profile Access`, Meta requires:[^user-profile]
1. Live **Privacy Policy URL** and **Terms of Service URL** configured in App Settings.
2. Written explanation of why the app needs the user's name (e.g., personalizing customer support / pre-filling real estate inquiry handoffs).
3. A **screencast walkthrough** demonstrating a buyer messaging the Page and how the retrieved name is used in the workflow.

### Opt-In Constraints & Failure Modes

Even with App Review approved, profile lookups **will fail** in legitimate production scenarios and must never block message handling:

1. **Missing User Opt-In:** A PSID alone does not grant profile access. The user must have actively opted in by sending a message, tapping **"Get Started"**, clicking **"Send to Messenger"**, accepting a message request, or granting `user_profile` via Messenger Extensions `askPermission()`.[^user-profile] Entry points like **Ads that Click to Messenger** or **Checkbox Plugin** do not grant profile access until the user sends a reply in the thread.[^user-profile]
2. **Error Code `2018218` — `"No profile available for this user"`:** Returned for Messenger accounts created via **phone number** (no Facebook profile) and for certain privacy-restricted or regional (e.g., EEA/GDPR) accounts.[^user-profile]
3. **Error Code `100`, Subcode `33` (`GraphMethodException`) — `"Unsupported get request. Object with ID '...' does not exist, cannot be loaded due to missing permissions, or does not support this operation"`:** Returned when `Business Asset User Profile Access` is not approved in Live Mode, the Page Access Token does not match the Page that owns the PSID, or the user has not opted in.[^user-profile]
4. **Error Code `200` / Developer Policy 1.9:** Returned when the app lacks required feature access or violates business asset profile access policies.[^baupa]
5. **Instant Games Pages:** PSIDs tied to Instant Games Pages are completely barred from the User Profile API.[^user-profile]

### Caching Best Practices & Policy Limits

- **Never permanently store `profile_pic` URLs:** Returned `profile_pic` URLs are signed CDN URLs with an expiration timestamp.[^user-profile] If CFAIbot only needs the buyer's name for greeting or CRM/lead handoff, **omit `profile_pic` from `fields`**.
- **Use a bounded TTL cache per PSID (e.g., 24 hours – 7 days):**
  - **Why cache:** Calling `GET /v21.0/{PSID}` on every incoming message wastes latency and risks hitting Graph API asset access rate limits (Error Code `4`, Subcode `1349193` — *Exceeded asset access limit*).[^rate-limiting]
  - **Why bound TTL:** Meta's privacy controls (e.g., Off-Facebook Activity revocation, account deletion, name updates) require apps not to treat profile fields as immutable permanent records. Storing `{ firstName, lastName, fetchedAt }` in the `CHAT_SESSION` Durable Object with a 24h–7d TTL (and caching negative/unavailable results like `2018218` for e.g. 24h to avoid repeated failing calls) balances latency, rate limits, and compliance.
- **Graceful fallback:** If lookup fails or times out, proceed with `null` display name and let the chat flow ask for the buyer's name naturally when capturing a lead.

---

## 3. Webhook Duplicate Delivery, Send API Rate Limits, Error Codes & Retries

### Webhook Delivery Guarantees, Timeouts & Deduplication

- **Delivery Model:** Meta Webhooks operate on **at-least-once delivery**.[^webhooks-overview]
- **20-Second Timeout:** Meta expects an HTTP `200 OK` response within **20 seconds**.[^webhooks-overview] Returning a non-2xx status or exceeding 20 seconds marks the delivery as failed and triggers retries with increasing backoff for up to **24 hours**.[^webhooks-overview]
- **Auto-Unsubscribe Risk:** If an endpoint fails continuously (e.g., for ~1 hour), Meta sends a **Webhooks Disabled** alert and may automatically unsubscribe the app from the Page's webhooks.[^webhooks-overview]
- **Current CFAIbot Status (`src/routes/messenger.ts:373-381`):** CFAIbot already validates the HMAC-SHA256 signature (`X-Hub-Signature-256`), returns `200 OK` immediately, and runs `handleMessagingEvent` inside `ctx.waitUntil(...)`. This satisfies the 20-second ACK rule, **but does not prevent duplicates** caused by transient network drops, Meta-side retries, or overlapping deliveries.
- **Deduplication Strategy & Window:**
  - **Incoming messages & echoes (`event.message`):** Deduplicate on **`event.message.mid`** (unique per message).[^webhooks-ref]
  - **Postbacks (`event.postback`):** Prefer `event.postback.mid` when present; otherwise construct a composite key `postback:${sender.id}:${event.timestamp}:${postback.payload ?? postback.title}`.
  - **Retention Window:** Keep seen keys for **at least 24 hours** (matching Meta's maximum webhook retry window).[^webhooks-overview] Because CFAIbot already routes each PSID to a single-threaded `CHAT_SESSION` Durable Object (`messenger:${psid}`), persisting a bounded map/set of `{ mid -> expiresAt }` inside that Durable Object provides strongly consistent, atomic idempotency with zero extra infrastructure.

### Send API Rate Limits (`POST /v21.0/me/messages`)

| Limit Dimension | Documented Limit | Notes |
| :--- | :--- | :--- |
| **Text, links, reactions, stickers** | **300 calls / second per Page**[^send-rate-limits] | Applies across all outbound calls for the Page (including typing indicators `sender_action: "typing_on"` + message sends). |
| **Audio / video attachments** | **10 calls / second per Page**[^send-rate-limits] | Stricter cap due to media payload size. |
| **Per-thread throttling** | Dynamic (undocumented exact cap)[^send-rate-limits] | Rapid-fire sends to a single PSID can be throttled even well below 300 QPS. |
| **Business Use Case (BUC) Header** | `X-Business-Use-Case-Usage` response header[^rate-limiting] | JSON object reporting `call_count`, `total_cputime`, `total_time` (% of quota) and **`estimated_time_to_regain_access`** (minutes) when throttled. |

### Send API Error Codes & Retry Classification

Meta Send API errors return HTTP `400`/`403`/`5xx` with `{ error: { message, type, code, error_subcode, is_transient, fbtrace_id } }`.[^send-errors] Always branch on **`code` first, `error_subcode` second**, and log `fbtrace_id` for Meta support diagnostics.[^send-errors]

#### A. Retryable Errors (Transient / Throttling)

| Code | Subcode | Meaning | Recommended Handling |
| :--- | :--- | :--- | :--- |
| **`1`** / **`2`** | — | Unknown / Service temporarily unavailable (`is_transient: true`)[^send-errors] | Retry with exponential backoff + jitter (e.g. 500ms → 1s → 2s, max 3 attempts). |
| **`4`** | — | Application request limit reached[^rate-limiting][^send-errors] | Back off exponentially with jitter; check `X-App-Usage` / `X-Business-Use-Case-Usage`. |
| **`613`** | — | Calls to this API have exceeded the rate limit[^rate-limiting] | Back off exponentially with jitter. |
| **`80006`** | — | Messenger Business Use Case rate limit exceeded for Page[^rate-limiting] | Honor `estimated_time_to_regain_access` from `X-Business-Use-Case-Usage` header; do not hot-loop retry. |
| **HTTP `5xx` / network error** | — | Upstream timeout or gateway failure | Retry with exponential backoff + jitter (bounded within Cloudflare Worker `waitUntil` budget). |

#### B. Non-Retryable Errors (Permanent / Policy / Auth) — Do NOT Retry

| Code | Subcode | Meaning | Recommended Handling |
| :--- | :--- | :--- | :--- |
| **`10`** | **`2018278`** | Outside the **24-hour standard messaging window**[^send-errors] | Do not retry; log and drop (or use an approved Human Agent tag if applicable). |
| **`10`** | **`2018334`** | Messaging permission check failure (e.g., deactivated FB account on phone-only Messenger)[^send-errors] | Do not retry; log `fbtrace_id`. |
| **`10`** | **`1893063`** | Page restricted from messaging due to policy enforcement[^send-errors] | Do not retry; alert ops. |
| **`10`** (no subcode) / **`200`** | — | Missing `pages_messaging` permission or app in Development Mode messaging a non-tester[^send-errors] | Do not retry; configuration/App Review issue. |
| **`100`** | — / **`2018007`** | Invalid PSID, malformed JSON, deprecated tag, or attachment download failure (`2018007`)[^send-errors] | Do not retry; fix payload or URL. |
| **`190`** | — | **Page Access Token expired or invalidated**[^send-errors] | Do not retry; **alert ops immediately** to rotate `META_PAGE_ACCESS_TOKEN`. |
| **`551`** | — | Recipient unavailable (user blocked Page, deactivated account, or unreachable thread)[^send-errors] | Do not retry; stop messaging this PSID to protect Page quality rating. |
| **`2022`** | — | Temporary anti-spam throttle/block due to volume spikes[^send-errors] | Do not immediately retry; pause outbound sends until the throttle window clears. |

### Concrete Improvements for `src/routes/messenger.ts`

1. **Fix `handleEchoEvent` (`src/routes/messenger.ts:177`):** Replace `Boolean(msg.app_id)` with `env.META_APP_ID && msg.app_id === Number(env.META_APP_ID)` alongside `msg.metadata === BOT_MESSAGE_METADATA`, so Page Inbox (`26390203743090`) echoes properly pause the bot.
2. **Add `mid` deduplication in `handleMessagingEvent`:** Check-and-record `event.message.mid` (or composite `postback` key) in `CHAT_SESSION` with a 24-hour TTL before running `processChatMessage()` or `handleEchoEvent()`.
3. **Harden `callSendApi` (`src/routes/messenger.ts:84-102`):** Parse the Graph API error JSON (`code`, `error_subcode`, `is_transient`, `fbtrace_id`), skip retries on typing indicators (`typing_on` is best-effort), and retry reply sends only on transient/rate-limit codes (`1`, `2`, `4`, `613`, `80006`, or HTTP `5xx`) with short exponential backoff + jitter. Surface `190` (expired token) and `10/1893063` (Page restriction) as high-severity error logs.

---

## Primary Sources

[^echoes-ref]: Meta for Developers — Messenger Platform: `message_echoes` Webhook Event Reference (`app_id: 26390203743090` for Page Inbox in v12.0+, `is_echo`, `metadata`, `attachments`). https://developers.facebook.com/docs/messenger-platform/reference/webhook-events/message-echoes
[^webhooks-ref]: Meta for Developers — Messenger Platform: Webhook Events Reference (`messages`, `message_echoes`, `messaging_postbacks`, `mid`). https://developers.facebook.com/docs/messenger-platform/reference/webhook-events
[^webhooks-overview]: Meta for Developers — Messenger Platform: Webhooks Overview (20-second `200 OK` timeout, at-least-once delivery, 24-hour retry backoff, Webhooks Disabled auto-unsubscribe). https://developers.facebook.com/docs/messenger-platform/webhooks
[^send-api-ref]: Meta for Developers — Messenger Platform: Send API Reference (`POST /{version}/me/messages`, `metadata` 1,000-character limit). https://developers.facebook.com/docs/messenger-platform/reference/send-api
[^send-rate-limits]: Meta for Developers — Messenger Platform: Send API Rate Limits (300 calls/sec per Page for text/links/reactions/stickers; 10 calls/sec for audio/video; per-thread throttling). https://developers.facebook.com/docs/messenger-platform/send-messages/rate-limits
[^send-errors]: Meta for Developers — Messenger Platform: Send API Error Codes (`1`, `2`, `4`, `10` + subcodes `2018278`/`2018334`/`1893063`, `100` + `2018007`, `190`, `551`, `613`, `2022`, `fbtrace_id`). https://developers.facebook.com/docs/messenger-platform/reference/send-api/error-codes
[^rate-limiting]: Meta for Developers — Graph API Overview: Rate Limiting (`X-Business-Use-Case-Usage`, `estimated_time_to_regain_access`, Error Code `80006`, Error Code `4` / Subcode `1349193`). https://developers.facebook.com/docs/graph-api/overview/rate-limiting
[^user-profile]: Meta for Developers — Messenger Platform: User Profile API (`GET /{version}/{PSID}`, `pages_messaging`, `Business Asset User Profile Access`, opt-in triggers, `2018218`, `100/33`, expiring `profile_pic` URLs). https://developers.facebook.com/docs/messenger-platform/identity/user-profile
[^baupa]: Meta for Developers — Features Reference: Business Asset User Profile Access (App Review & Advanced Access requirement). https://developers.facebook.com/docs/features-reference/business-asset-user-profile-access
[^mbs-automations]: Meta Business Help Center — Meta Business Suite Inbox Automations (Instant Reply, Away Message, FAQs, Saved Replies on desktop & mobile). https://www.facebook.com/business/help/
