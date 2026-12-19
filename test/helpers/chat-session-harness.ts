import { DatabaseSync } from "node:sqlite";
import { ChatSession } from "../../src/durable-objects/ChatSession";
import { KNOWLEDGE_KEY } from "../../src/services/knowledge";
import type { Env, KnowledgeBase } from "../../src/types";

export interface RecordedMetaCall {
  recipientId: string | undefined;
  senderAction: string | undefined;
  text: string | undefined;
  quickReplies: Array<{ title?: string; payload?: string }> | undefined;
  metadata: string | undefined;
  raw: Record<string, unknown>;
}

export interface RecordedAiCall {
  model: string;
  messages: Array<{ role: string; content: string }>;
  lastUserMessage: string;
}

export interface FakeClock {
  now(): number;
  set(ms: number): void;
  advance(ms: number): void;
  restore(): void;
}

export function installFakeClock(initialMs = 1_700_000_000_000): FakeClock {
  const realDateNow = Date.now;
  let current = initialMs;
  Date.now = () => current;

  return {
    now: () => current,
    set: (ms: number) => {
      current = ms;
    },
    advance: (ms: number) => {
      current += ms;
    },
    restore: () => {
      Date.now = realDateNow;
    },
  };
}

export function installMetaFetchMock(): {
  calls: RecordedMetaCall[];
  typingCalls: RecordedMetaCall[];
  replyCalls: RecordedMetaCall[];
  clear(): void;
  restore(): void;
} {
  const originalFetch = globalThis.fetch;
  const calls: RecordedMetaCall[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://graph.facebook.com/")) {
      const raw = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const recipient = raw.recipient as { id?: string } | undefined;
      const message = raw.message as
        | {
            text?: string;
            metadata?: string;
            quick_replies?: Array<{ title?: string; payload?: string }>;
          }
        | undefined;

      calls.push({
        recipientId: recipient?.id,
        senderAction: typeof raw.sender_action === "string" ? raw.sender_action : undefined,
        text: message?.text,
        quickReplies: message?.quick_replies,
        metadata: message?.metadata,
        raw,
      });

      return new Response(JSON.stringify({ message_id: "bot_mid" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return originalFetch(input, init);
  }) as typeof fetch;

  return {
    calls,
    get typingCalls() {
      return calls.filter((c) => c.senderAction !== undefined);
    },
    get replyCalls() {
      return calls.filter((c) => c.text !== undefined);
    },
    clear() {
      calls.length = 0;
    },
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

export class SqliteStorageAdapter {
  readonly db: DatabaseSync;
  scheduledAlarm: number | null = null;

  constructor() {
    this.db = new DatabaseSync(":memory:");
  }

  sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      if (bindings.length === 0 && query.includes(";")) {
        this.db.exec(query);
        return { toArray: () => [] as Array<Record<string, unknown>> };
      }

      const stmt = this.db.prepare(query);
      if (stmt.columns().length > 0) {
        const rows = stmt.all(...(bindings as Array<string | number | null>));
        return {
          toArray: () => rows as Array<Record<string, unknown>>,
        };
      }

      stmt.run(...(bindings as Array<string | number | null>));
      return { toArray: () => [] as Array<Record<string, unknown>> };
    },
  };

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.scheduledAlarm =
      scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
  }

  async deleteAlarm(): Promise<void> {
    this.scheduledAlarm = null;
  }

  async getAlarm(): Promise<number | null> {
    return this.scheduledAlarm;
  }
}

export interface SessionEntry {
  instance: ChatSession;
  storage: SqliteStorageAdapter;
}

export function createEnvHarness(options?: {
  aiHandler?: (call: RecordedAiCall) => Promise<{ response: string }> | { response: string };
}) {
  const aiCalls: RecordedAiCall[] = [];
  let aiHandler =
    options?.aiHandler ??
    (async (_call: RecordedAiCall) => ({
      response: "Sure! Our 2BR unit starts at 3.5M PHP.\n[QUICK_REPLIES: Financing | Site tripping]",
    }));

  const sessions = new Map<string, SessionEntry>();
  const kvStore = new Map<string, string>();
  const defaultKb: KnowledgeBase = {
    syncedAt: "2026-01-01T00:00:00Z",
    docs: [
      {
        id: "d1",
        title: "Pricing",
        content: "2BR unit starts at 3.5M PHP.",
      },
    ],
    sheets: [],
  };
  kvStore.set(KNOWLEDGE_KEY, JSON.stringify(defaultKb));

  const env: Env = {
    ASSETS: {
      fetch: async () => new Response("Not Found", { status: 404 }),
    } as unknown as Fetcher,
    AI: {
      run: async (model: string, input: { messages?: Array<{ role: string; content: string }> }) => {
        const messages = input?.messages ?? [];
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const recorded: RecordedAiCall = {
          model,
          messages,
          lastUserMessage: lastUser?.content ?? "",
        };
        aiCalls.push(recorded);
        return await aiHandler(recorded);
      },
    } as unknown as Ai,
    KNOWLEDGE_KV: {
      get: async (key: string, type?: string) => {
        const val = kvStore.get(key) ?? null;
        if (val === null) return null;
        return type === "json" ? JSON.parse(val) : val;
      },
      put: async (key: string, value: string) => {
        kvStore.set(key, value);
      },
    } as unknown as KVNamespace,
    CHAT_SESSION: {
      idFromName: (name: string) => ({ name } as unknown as DurableObjectId),
      get: (id: DurableObjectId) => {
        const name = (id as unknown as { name: string }).name;
        const entry = getOrCreateSession(name);
        return {
          fetch: (input: RequestInfo | URL, init?: RequestInit) => {
            const req = input instanceof Request ? input : new Request(String(input), init);
            return entry.instance.fetch(req);
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace,
    AI_MODEL: "@cf/meta/llama-3.1-8b-instruct-fast",
    GOOGLE_DOC_IDS: "",
    GOOGLE_SHEET_IDS: "",
    TURNSTILE_ENABLED: "false",
    TURNSTILE_SITE_KEY: "",
    COMPANY_NAME: "Sunrise Homes Realty",
    ALLOWED_ORIGINS: "*",
    HANDOFF_PAUSE_MINUTES: "240",
    META_VERIFY_TOKEN: "test-verify-token",
    META_PAGE_ACCESS_TOKEN: "test-page-token",
    META_APP_SECRET: "test-app-secret",
  };

  function getOrCreateSession(name: string): SessionEntry {
    let entry = sessions.get(name);
    if (!entry) {
      const storage = new SqliteStorageAdapter();
      const ctx = {
        storage,
        waitUntil: (_p: Promise<unknown>) => {},
      } as unknown as DurableObjectState;
      const instance = new ChatSession(ctx, env);
      entry = { instance, storage };
      sessions.set(name, entry);
    }
    return entry;
  }

  function getAlarm(name: string): number | null {
    return sessions.get(name)?.storage.scheduledAlarm ?? null;
  }

  async function triggerAlarm(name: string): Promise<void> {
    const entry = getOrCreateSession(name);
    entry.storage.scheduledAlarm = null;
    await entry.instance.alarm();
  }

  function createExecutionContext(): {
    ctx: ExecutionContext;
    flushWaitUntil(): Promise<void>;
  } {
    const pending: Promise<unknown>[] = [];
    return {
      ctx: {
        waitUntil(p: Promise<unknown>) {
          pending.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext,
      async flushWaitUntil() {
        await Promise.all(pending);
        pending.length = 0;
      },
    };
  }

  return {
    env,
    aiCalls,
    setAiHandler(
      fn: (call: RecordedAiCall) => Promise<{ response: string }> | { response: string }
    ) {
      aiHandler = fn;
    },
    getOrCreateSession,
    getAlarm,
    triggerAlarm,
    createExecutionContext,
  };
}

export async function signMetaPayload(
  rawBody: string,
  appSecret = "test-app-secret"
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signatureBytes = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(rawBody)
  );
  const hex = Array.from(new Uint8Array(signatureBytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}
