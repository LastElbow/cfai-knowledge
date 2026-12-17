# Research: Cloudflare Durable Objects RPC, SQLite Testing, and Workers AI Free-Tier Constraints

> **Ticket:** `LastElbow/cfai-knowledge#3`  
> **Scope:** Primary-source investigation against official Cloudflare Developer documentation, grounded in CFAIbot's current setup (`wrangler.toml` with `compatibility_date = "2025-01-01"`, SQLite-backed `ChatSession` DO, `KNOWLEDGE_KV`, and `@cf/meta/llama-3.1-8b-instruct-fast`).

---

## Executive Summary

1. **Durable Objects RPC:** CFAIbot's `compatibility_date = "2025-01-01"` already satisfies the `2024-04-03` requirement for Durable Object RPC—no new flag is needed to migrate `ChatSession` off internal `stub.fetch("https://do/...")` calls. Typed RPC (`DurableObjectNamespace<ChatSession>`) has the same per-call request accounting as `fetch()` (1 RPC session = 1 request toward the 100,000/day Free Plan cap), so a 1-for-1 swap is cost-neutral—but coalescing CFAIbot's current 4–6 sequential `stub.fetch()` calls per chat turn into 2 coarse-grained RPC methods cuts DO request consumption by **~60–67%**. For custom error properties across RPC, either bump `compatibility_date` to `>= 2026-04-21` or add `enhanced_error_serialization` (or return typed discriminated unions, which avoids `instanceof` pitfalls altogether).
2. **Automated Testing (Workers + SQLite DO + KV):** Cloudflare has **deprecated `@cloudflare/vitest-pool-workers`** and replaced it with **`@cloudflare/vitest-plugin`** (`^1.0.0`, requiring Vitest `^4.1.0 || ^5.0.0`; Vitest 5 requires `@cloudflare/vitest-plugin >= 1.4.0`). It runs tests inside `workerd` with real SQLite DOs and KV, exposing `env` (`cloudflare:workers`) plus `runInDurableObject()` and `runDurableObjectAlarm()` (`cloudflare:test`). Key gotchas: per-file (not per-test) storage isolation; Vitest fake timers do **not** expire KV keys, do **not** trigger DO alarms, and do **not** change SQLite `CURRENT_TIMESTAMP` (pass `Date.now()` as a bound SQL parameter, which `ChatSession` already does).
3. **Workers AI Free Plan & Retrieval:** The Workers AI Free Plan provides **10,000 Neurons/day** (resetting at 00:00 UTC; hard-fails on overage). CFAIbot's current `@cf/meta/llama-3.1-8b-instruct-fast` costs `$0.045` / 1M input tokens (`4,119` Neurons/1M) and `$0.384` / 1M output tokens (`34,868` Neurons/1M) with a **60,000-token** context window (~568 turns/day at 3K input + 150 output tokens, dropping to ~149 turns/day if full-context injection grows to 15K input tokens). **`@cf/ibm-granite/granite-4.0-h-micro`** (~2.8x cheaper, 131K context) and **`@cf/qwen/qwen3-30b-a3b-fp8`** (similar cost, MoE quality, 32K context) are the strongest free-tier alternatives to benchmark. For retrieval, **KV + in-Worker structured filtering/section selection** costs 0 extra Neurons and fits comfortably in KV's 100K reads/day Free Plan; **Vectorize** (30M queried / 5M stored dimensions/month) and **AI Search / AutoRAG** (1,000 semantic + 1,000 full-text queries/month) are also available on the Free Plan if the knowledge base outgrows structured filtering.

---

## 1. Migrating SQLite Durable Objects from `fetch()` to Typed RPC

### Current CFAIbot Setup
- `wrangler.toml`: `compatibility_date = "2025-01-01"`, `new_sqlite_classes = ["ChatSession"]`.
- `src/types.ts`: `CHAT_SESSION: DurableObjectNamespace` (untyped—should become `DurableObjectNamespace<ChatSession>`).
- `src/durable-objects/ChatSession.ts`: Already extends `DurableObject<Env>` from `cloudflare:workers`, but exposes all operations through a manual `async fetch(request: Request)` router (`/rate-limit`, `/history`, `/append`, `/mode`, `/pause`, `/resume`, `/clear`).
- `src/services/chat-engine.ts` & `src/routes/messenger.ts`: Make **4 `stub.fetch()` calls per web turn** and **5–6 `stub.fetch()` calls per Messenger turn** (including a duplicate `GET /mode` check in both `handleMessagingEvent` and `processChatMessage`).

### Compatibility Dates & Flags
- **RPC enablement:** Native Durable Object RPC is enabled automatically at `compatibility_date >= "2024-04-03"` (or via the `rpc` compatibility flag). CFAIbot's `"2025-01-01"` already enables RPC with no flag changes required.  
  *Source:* [Cloudflare Docs — Workers RPC](https://developers.cloudflare.com/workers/runtime-apis/rpc/), [Durable Objects RPC](https://developers.cloudflare.com/durable-objects/best-practices/create-durable-object-stubs-and-send-requests/)
- **Enhanced error serialization:** Enabled by default at `compatibility_date >= "2026-04-21"`. On earlier dates (including CFAIbot's `"2025-01-01"`), custom own properties on thrown errors are dropped across the RPC boundary unless the `enhanced_error_serialization` compatibility flag is explicitly enabled (can be opted out with `legacy_error_serialization`).  
  *Source:* [Cloudflare Docs — Workers RPC Error Handling](https://developers.cloudflare.com/workers/runtime-apis/rpc/error-handling/), [Compatibility Flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/)

### Serialization Rules & Limits
- **Supported types:** Extended HTML5 Structured Clone algorithm—primitives, plain objects, arrays, `Date`, `Map`, `Set`, `ArrayBuffer`, typed arrays, plus Workers-specific types (`ReadableStream`, `WritableStream`, `Request`, `Response`, functions, and `RpcTarget` subclasses).
- **Custom classes:** Unlike browser structured clone, Workers RPC **rejects arbitrary class instances** unless they extend `RpcTarget` (in which case a remote callable stub is passed by reference rather than copied by value). Keep RPC inputs/outputs as plain TypeScript interfaces/objects (e.g., `ChatMessage[]`, `{ allowed: boolean; retryAfterSeconds?: number }`).
- **Payload size ceiling:** Maximum **32 MiB** per serialized RPC call (arguments or return value). For payloads > 32 MiB, pass a byte-oriented `ReadableStream`. CFAIbot's chat messages (capped at 1,000 chars, max 24 stored) are orders of magnitude below this limit.  
  *Source:* [Cloudflare Docs — Workers RPC](https://developers.cloudflare.com/workers/runtime-apis/rpc/), [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/)

### Error Handling & Stub Lifecycle
- **Uncaught exceptions** inside a DO RPC method propagate to the caller.
- **No `instanceof` across RPC:** Even with `enhanced_error_serialization`, Cloudflare preserves `.name`, `.message`, and serializable own properties (including `.cause`), but **does not** preserve custom prototypes, constructors, or provider stack traces. `err instanceof RateLimitError` will **fail** if thrown inside `ChatSession` and caught in `chat-engine.ts`.
  - **Recommendation for CFAIbot:** Return typed result objects (e.g., `{ allowed: false; retryAfterSeconds: number }`) from `ChatSession` RPC methods and throw `RateLimitError` inside `chat-engine.ts` (matching the existing pattern), or check `err.name` / custom `.code` strings.
- **Transient/overloaded errors & broken stubs:**
  - Errors with `err.retryable === true` have already been retried by the runtime; only retry manually if the operation is strictly idempotent, using exponential backoff.
  - Errors with `err.overloaded === true` must **not** be retried.
  - After an exception, a `DurableObjectStub` may be left in a broken state—discard it and obtain a fresh stub via `env.CHAT_SESSION.get(id)` before retrying.  
  *Source:* [Cloudflare Docs — Durable Objects Error Handling](https://developers.cloudflare.com/durable-objects/best-practices/error-handling/), [Workers RPC Error Handling](https://developers.cloudflare.com/workers/runtime-apis/rpc/error-handling/)

### Free Plan Limits & RPC Billing / Request-Count Impact
- **Free Plan availability:** Only **SQLite-backed** Durable Objects are available on the Workers Free Plan (CFAIbot already uses `new_sqlite_classes = ["ChatSession"]`).
- **Free Plan daily/storage limits** (reset at 00:00 UTC; hard-fail on overage):
  - **Requests:** `100,000` requests / day
  - **Compute duration:** `13,000` GB-s / day
  - **Storage:** `5 GB` total per account (`1 GB` max per individual SQLite DO)
- **How RPC requests are counted:**
  - Each top-level RPC method invocation on a `DurableObjectStub` starts an RPC session and counts as **1 request** (the same as 1 `stub.fetch()` call).
  - Chained calls made on a returned `RpcTarget` stub within the same RPC session do **not** incur additional request counts.
  - HTTP `fetch()`, RPC sessions, WebSocket messages, and `alarm()` invocations all draw from the same 100,000 requests/day pool.  
  *Source:* [Cloudflare Docs — Durable Objects Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [Durable Objects Limits](https://developers.cloudflare.com/durable-objects/platform/limits/)

### Concrete Migration Recommendation for CFAIbot
1. Type the binding as `CHAT_SESSION: DurableObjectNamespace<ChatSession>` in `src/types.ts` (or generate via `npm run cf-typegen`).
2. Replace `fetch()` routes with typed public methods on `ChatSession`, and **coalesce** per-turn operations to reduce DO requests from 5–6/turn down to **2/turn**:
   - `prepareTurn(opts: { channel: ChatChannel; message: string; timestamp: number }): Promise<PrepareTurnResult>` — checks mode (and handles paused/resume state for Messenger), checks & increments rate limit, appends user message, sets 24h TTL alarm, and returns recent history in **1 DO request** and 1 synchronous SQLite execution block.
   - `recordAssistantReply(opts: { content: string; timestamp: number; pauseDurationMs?: number }): Promise<void>` — optionally sets human handoff pause + appends assistant reply + refreshes TTL alarm in **1 DO request**.
   - Keep small administrative RPC methods (`getMode()`, `pause(durationMs)`, `resume()`, `appendMessage(...)`, `clearAll()`) for Messenger echo events and tests.

---

## 2. Automated Testing of Workers + SQLite Durable Objects + KV

### Current Package & Setup (`@cloudflare/vitest-plugin`)
Cloudflare has **deprecated `@cloudflare/vitest-pool-workers`** and replaced it with **`@cloudflare/vitest-plugin`** (`>= 1.0.0`). New test suites (like CFAIbot, which has no test runner installed yet) should install `@cloudflare/vitest-plugin` directly rather than `@cloudflare/vitest-pool-workers`.
- **Vitest version compatibility:** `@cloudflare/vitest-plugin` supports **Vitest `^4.1.0 || ^5.0.0`** (Vitest 5 requires `@cloudflare/vitest-plugin >= 1.4.0`).
- **Codemod (if migrating older configs):** `npx @cloudflare/codemods vitest:pool-workers-to-vitest-plugin`.  
  *Source:* [Cloudflare Docs — Vitest Integration Get Started](https://developers.cloudflare.com/workers/testing/vitest-integration/get-started/write-your-first-test/), [Vitest Migration Guide](https://developers.cloudflare.com/workers/testing/vitest-integration/)

#### Minimal `vitest.config.ts` for CFAIbot
```typescript
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: "./wrangler.toml",
      },
    }),
  ],
});
```
Add `"@cloudflare/vitest-plugin/types"` to `tsconfig.json` `compilerOptions.types` (or a dedicated `test/tsconfig.json`).  
*Source:* [Cloudflare Docs — Vitest Configuration](https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/)

#### Testing SQLite Durable Objects, Alarms, and KV
Inside tests running in `workerd`, import `env` from `cloudflare:workers` and helpers from `cloudflare:test`:
- **Direct RPC calls:** `const stub = env.CHAT_SESSION.get(env.CHAT_SESSION.idFromName("web:test-1"));` then call typed RPC methods directly.
- **Inspecting SQLite internals (`runInDurableObject`):**
  ```typescript
  import { env } from "cloudflare:workers";
  import { runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
  import { ChatSession } from "../src/durable-objects/ChatSession";

  await runInDurableObject(stub, async (instance: ChatSession, state) => {
    const rows = state.storage.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM messages")
      .toArray();
    expect(rows[0].count).toBe(2);
  });
  ```
  *Constraint:* `runInDurableObject` only works on stubs for Durable Objects defined in the main Worker script (which `ChatSession` is).
- **Triggering 24-hour TTL alarms (`runDurableObjectAlarm`):** Call `const ran = await runDurableObjectAlarm(stub);` to execute `ChatSession.alarm()` immediately and assert `messages`/`meta` tables are cleared.
- **Testing `KNOWLEDGE_KV`:** Seed `env.KNOWLEDGE_KV.put("knowledge:latest", JSON.stringify(fixture))` directly in tests; Miniflare backs it locally with no network calls.
- **Mocking `env.AI` & external HTTP (`fetch`):** For deterministic unit/integration tests without spending Workers AI Neurons, mock `env.AI.run` (e.g., `vi.spyOn(env.AI, "run")`) and use `fetchMock` from `cloudflare:test` for Google Docs/Sheets, Turnstile, and Meta Graph API calls.  
  *Source:* [Cloudflare Docs — Test APIs (`cloudflare:test`)](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/)

### Known Limitations & Gotchas
1. **Per-file storage isolation only:** Each test **file** gets an isolated Miniflare/workerd storage environment, but `it()`/`test()` blocks **within the same file share** KV, DO SQLite, R2, and Cache state. Use unique session IDs per test (e.g., `idFromName(crypto.randomUUID())`) or clear KV/DO state in `beforeEach`.
2. **Fake timers do NOT affect storage simulators or SQLite:**
   - Vitest fake timers (`vi.useFakeTimers()`) do **not** expire KV keys or trigger DO alarms (use `runDurableObjectAlarm(stub)` instead).
   - Fake timers mock JS `Date.now()`, **not** SQLite's `CURRENT_TIMESTAMP`. Always pass `Date.now()` as a bound SQL parameter (CFAIbot's `ChatSession` already does this for `messages.timestamp` and `meta` rate-limit/pause timestamps, so fake timers *will* work for rate-limit window expiry and handoff pause expiry!).
3. **No dynamic `import()` inside Worker/DO handlers:** Dynamic `import()` fails inside `export default { ... }` handlers (when tested via `exports.default.fetch()`) and inside Durable Object handlers; keep all imports static at module scope.
4. **Removed legacy options:** Old pool options `isolatedStorage` and `singleWorker` have been removed from runtime execution and are rejected by TypeScript in `@cloudflare/vitest-plugin`.  
   *Source:* [Cloudflare Docs — Vitest Known Issues](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/)

---

## 3. Workers AI Free Plan Constraints, Model Comparison & Retrieval Options

### Workers AI Free Plan Neuron Accounting
- **Free daily allowance:** **10,000 Neurons / day** on both Workers Free and Workers Paid plans.
- **Reset:** Daily at **00:00 UTC**.
- **Free Plan overage behavior:** Once 10,000 Neurons are exhausted, `env.AI.run()` fails with an error until 00:00 UTC (Paid Plan bills overages at **$0.011 per 1,000 Neurons**, i.e., `~90,909 Neurons per $1`).
- **Per-model pricing:** Cloudflare prices models by unit (per 1M input/output tokens) and converts usage to Neurons on the backend using the `$0.011 / 1,000 Neurons` rate.  
  *Source:* [Cloudflare Docs — Workers AI Pricing](https://developers.cloudflare.com/workers-ai/pricing/)

### Model Comparison: Current vs. Free-Tier Alternatives

| Model ID | Context Window | Price / 1M Input | Price / 1M Output | Est. Neurons / 1M In | Est. Neurons / 1M Out | Est. Turns / Day (3K in, 150 out)* |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **`@cf/meta/llama-3.1-8b-instruct-fast`** *(current)* | 60,000 (128K on `-fp8-fast`) | $0.045 | $0.384 | 4,119 | 34,868 | **~568** |
| **`@cf/ibm-granite/granite-4.0-h-micro`** | 131,000 | $0.017 | $0.112 | ~1,545 | ~10,182 | **~1,620** |
| **`@cf/meta/llama-3.2-3b-instruct`** | 80,000 | $0.0509 | $0.335 | ~4,627 | ~30,455 | **~542** |
| **`@cf/qwen/qwen3-30b-a3b-fp8`** | 32,768 | $0.0509 | $0.335 | ~4,627 | ~30,455 | **~542** *(watch thinking tokens)* |
| **`@cf/meta/llama-4-scout-17b-16e-instruct`** | 131,000 | $0.270 | $0.850 | ~24,545 | ~77,273 | **~117** |
| **`@cf/meta/llama-3.3-70b-instruct-fp8-fast`** | 24,000 | $0.293 | $2.253 | ~26,636 | ~204,818 | **~90** |

*\*Neuron estimates derived from Cloudflare's official unit prices divided by `$0.011 / 1,000 Neurons` (exact official Neuron values shown for Llama 3.1 8B). Turn estimate assumes 3,000 input tokens (system prompt + knowledge + history) and 150 output tokens (`max_tokens: 300` in `src/services/llm.ts`).*

*Sources:*
- [Workers AI Pricing](https://developers.cloudflare.com/workers-ai/pricing/)
- [`@cf/meta/llama-3.1-8b-instruct-fast`](https://developers.cloudflare.com/workers-ai/models/llama-3.1-8b-instruct-fast/) / [`-fp8-fast`](https://developers.cloudflare.com/workers-ai/models/llama-3.1-8b-instruct-fp8-fast/)
- [`@cf/ibm-granite/granite-4.0-h-micro`](https://developers.cloudflare.com/workers-ai/models/granite-4.0-h-micro/)
- [`@cf/meta/llama-3.2-3b-instruct`](https://developers.cloudflare.com/workers-ai/models/llama-3.2-3b-instruct/)
- [`@cf/qwen/qwen3-30b-a3b-fp8`](https://developers.cloudflare.com/workers-ai/models/qwen3-30b-a3b-fp8/)
- [`@cf/meta/llama-4-scout-17b-16e-instruct`](https://developers.cloudflare.com/workers-ai/models/llama-4-scout-17b-16e-instruct/)
- [`@cf/meta/llama-3.3-70b-instruct-fp8-fast`](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/)

#### Impact of Prompt Size on CFAIbot's 10,000-Neuron Budget
With `@cf/meta/llama-3.1-8b-instruct-fast`:
- At **3,000 input tokens** (~12.4 Neurons in + ~5.2 Neurons out = 17.6 Neurons/turn) → **~568 turns/day**.
- At **15,000 input tokens** (if multiple Docs + large Sheets are injected verbatim on every turn: ~61.8 Neurons in + ~5.2 Neurons out = 67.0 Neurons/turn) → **~149 turns/day** (a **3.8x drop** in daily capacity!).
- Output tokens cost **~8.5x** more per token than input tokens, so keeping `max_tokens: 300` and short 1–3 sentence replies is already a major cost saver.

### Lightweight Retrieval & Budgeting Options on the Free Plan

| Option | Free Plan Limits | Neuron Overhead | Fit for CFAIbot |
| --- | --- | --- | --- |
| **1. KV + Structured Filtering / Section Selection** *(recommended now)* | **100,000 reads/day**, 1,000 writes/day, 1,000 deletes/day, 1 GB storage (resets 00:00 UTC) | **0 Neurons** | **Best immediate fit.** CFAIbot already stores structured `NormalizedDoc[]` and `NormalizedSheet[]` in `KNOWLEDGE_KV`. Add lightweight keyword/BM25/section scoring + a hard character/token budget cap in `formatKnowledgeForPrompt()` to inject only relevant doc sections and matching sheet rows. Zero extra bindings or Neuron spend. |
| **2. Cloudflare Vectorize + Workers AI Embeddings** | **30M queried dimensions/month**, **5M stored dimensions**, up to 100 indexes | Low: `@cf/baai/bge-small-en-v1.5` is `$0.0202 / 1M` input tokens (~1,836 Neurons/1M; ~0.1–0.2 Neurons/query) | **Best next step** if the knowledge base grows past ~15–20K tokens or needs semantic matching across Tagalog/Taglish/English synonyms. Note: adds an extra `env.AI.run()` embedding call per turn + index sync on cron. |
| **3. Cloudflare AI Search (formerly AutoRAG)** | **1,000 semantic + 1,000 full-text queries/month**, up to 100 instances, 100K files/instance | Managed pipeline (consumes underlying Workers AI Neurons) | **Too tight on Free Plan query cap** (1,000 semantic queries/month ≈ 33/day) for an active Messenger/Web chatbot, and expects R2/web-crawl sources rather than direct Google Docs/Sheets sync. |

*Sources:*
- [Cloudflare Docs — Workers KV Pricing](https://developers.cloudflare.com/kv/platform/pricing/)
- [Cloudflare Docs — Vectorize Pricing](https://developers.cloudflare.com/vectorize/platform/pricing/)
- [Cloudflare Docs — AI Search (AutoRAG) Pricing & Limits](https://developers.cloudflare.com/ai-search/)
- [Cloudflare Docs — `@cf/baai/bge-small-en-v1.5`](https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/)

### Concrete Recommendations for CFAIbot
1. **Stay on KV + add deterministic prompt budgeting first:** Keep `KNOWLEDGE_KV` (4-hour cron sync = 6 writes/day vs. 1,000/day limit) and upgrade `formatKnowledgeForPrompt()` to rank/filter doc sections and sheet rows against the user's message + enforce a strict token/char budget (e.g., ~2,500–4,000 tokens max) so daily capacity stays above ~450–600 turns/day on the Free Plan.
2. **Keep `@cf/meta/llama-3.1-8b-instruct-fast` as baseline, benchmark `@cf/ibm-granite/granite-4.0-h-micro` and `@cf/qwen/qwen3-30b-a3b-fp8`:** Test Tagalog/Taglish fluency, grounding accuracy, and `[QUICK_REPLIES]` / `[HANDOFF]` tag adherence before switching `AI_MODEL`.
3. **Add graceful 10K-Neuron exhaustion handling:** In `src/services/llm.ts`, catch Workers AI quota/rate errors explicitly and return a clean human-agent fallback message instead of a generic 500 error.
