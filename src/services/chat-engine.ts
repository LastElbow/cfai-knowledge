import type {
  ChatInput,
  ChatMessage,
  ChatResponse,
  ChatRole,
  Env,
  SessionMode,
} from "../types";
import { syncGoogleWorkspace } from "./google-workspace";
import {
  formatKnowledgeForPrompt,
  getKnowledgeBase,
  saveKnowledgeBase,
} from "./knowledge";
import { generateReply } from "./llm";

export const MAX_MESSAGE_LENGTH = 1000;
const DEFAULT_HANDOFF_PAUSE_MINUTES = 240;

export interface SessionStore {
  getMode(): Promise<{ mode: SessionMode; pausedUntil: number | null }>;
  resume(): Promise<void>;
  pause(durationMs: number): Promise<void>;
  checkAndIncrementRateLimit(): Promise<{
    allowed: boolean;
    retryAfterSeconds?: number;
  }>;
  appendMessage(role: ChatRole, content: string, timestamp: number): Promise<void>;
  getHistory(): Promise<ChatMessage[]>;
}

function createDurableObjectSessionStore(
  env: Env,
  channel: ChatInput["channel"],
  sessionId: string
): SessionStore {
  const doId = env.CHAT_SESSION.idFromName(`${channel}:${sessionId}`);
  const stub = env.CHAT_SESSION.get(doId);

  return {
    async getMode() {
      const res = await stub.fetch("https://do/mode");
      return (await res.json()) as {
        mode: SessionMode;
        pausedUntil: number | null;
      };
    },
    async resume() {
      await stub.fetch("https://do/resume", { method: "POST" });
    },
    async pause(durationMs: number) {
      await stub.fetch("https://do/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ durationMs }),
      });
    },
    async checkAndIncrementRateLimit() {
      const res = await stub.fetch("https://do/rate-limit", { method: "POST" });
      return (await res.json()) as {
        allowed: boolean;
        retryAfterSeconds?: number;
      };
    },
    async appendMessage(role: ChatRole, content: string, timestamp: number) {
      await stub.fetch("https://do/append", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role, content, timestamp }),
      });
    },
    async getHistory() {
      const res = await stub.fetch("https://do/history");
      const data = (await res.json()) as { messages: ChatMessage[] };
      return data.messages;
    },
  };
}
const RESUME_COMMANDS = new Set([
  "bot",
  "resume bot",
  "ask ai",
  "ai assistant",
  "#bot",
]);
const EXPLICIT_HANDOFF_REGEX =
  /\b(?:talk to (?:an? |a real |a live |a human )?(?:agent|person|human|representative|sales)|speak (?:to|with) (?:an? |a real |a live |a human )?(?:agent|person|human|representative|sales)|(?:real|live|human) (?:person|agent|representative)|connect me (?:to|with) (?:an? )?(?:agent|person|human|sales)|kausap(?:in)? (?:ko )?(?:ang |ng )?(?:agent|tao|sales)|may tao ba|gusto ko(?:ng)? kausap|paki-?connect sa agent|patulong sa agent)\b/i;

export function getPauseDurationMs(env: Env): number {
  const parsed = Number(env.HANDOFF_PAUSE_MINUTES);
  const minutes =
    Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_HANDOFF_PAUSE_MINUTES;
  return Math.round(minutes * 60 * 1000);
}

export function isResumeBotCommand(text: string): boolean {
  const normalized = text.trim().toLowerCase().replace(/\s+/g, " ");
  return RESUME_COMMANDS.has(normalized);
}

export function isExplicitHandoffRequest(text: string): boolean {
  return EXPLICIT_HANDOFF_REGEX.test(text);
}

async function notifyHandoffWebhook(
  env: Env,
  sessionId: string,
  latestMessage: string,
  history: ChatMessage[]
): Promise<void> {
  const webhookUrl = env.HANDOFF_WEBHOOK_URL?.trim();
  if (!webhookUrl) return;

  const recentMessages = history.slice(-6);
  const summary = `Human handoff requested on Messenger (session ${sessionId}): "${latestMessage}"`;

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "human_handoff",
        channel: "messenger",
        sessionId,
        timestamp: Date.now(),
        latestMessage,
        recentMessages,
        text: summary,
        content: summary,
      }),
    });

    if (!res.ok) {
      console.error(`Handoff webhook returned HTTP ${res.status}`);
    }
  } catch (err) {
    console.error("Handoff webhook notification failed:", err);
  }
}

export class RateLimitError extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super("Too many messages. Please wait a moment before sending another.");
    this.name = "RateLimitError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Channel-agnostic chat pipeline shared across Web (Phase 1) and future channels
 * such as Facebook Messenger (Phase 2).
 */
export async function processChatMessage(
  env: Env,
  input: ChatInput,
  sessionStore?: SessionStore
): Promise<ChatResponse> {
  const store =
    sessionStore ?? createDurableObjectSessionStore(env, input.channel, input.sessionId);

  if (input.channel === "messenger") {
    const modeData = await store.getMode();

    if (modeData.mode === "human") {
      if (isResumeBotCommand(input.message)) {
        await store.resume();
        return {
          sessionId: input.sessionId,
          reply:
            "Welcome back! I'm here to help again. What would you like to ask about our properties?",
          quickReplies: [
            "Available units",
            "Prices & financing",
            "Book site tripping",
          ],
          timestamp: Date.now(),
        };
      }

      await store.appendMessage("user", input.message, Date.now());

      return {
        sessionId: input.sessionId,
        reply: "",
        timestamp: Date.now(),
        paused: true,
      };
    }
  }

  const rateData = await store.checkAndIncrementRateLimit();

  if (!rateData.allowed) {
    throw new RateLimitError(rateData.retryAfterSeconds ?? 60);
  }

  const userTimestamp = Date.now();
  await store.appendMessage("user", input.message, userTimestamp);

  const [history, initialKb] = await Promise.all([
    store.getHistory(),
    getKnowledgeBase(env.KNOWLEDGE_KV),
  ]);

  let kb = initialKb;
  const isKbEmpty = !kb || (kb.docs.length === 0 && kb.sheets.length === 0);
  const hasGoogleConfig = Boolean(
    env.GOOGLE_DOC_IDS?.trim() || env.GOOGLE_SHEET_IDS?.trim()
  );

  if (isKbEmpty && hasGoogleConfig) {
    try {
      kb = await syncGoogleWorkspace(env);
      await saveKnowledgeBase(env.KNOWLEDGE_KV, kb);
    } catch (err) {
      console.error("Auto knowledge sync failed:", err);
    }
  }

  const knowledgeText = formatKnowledgeForPrompt(kb);
  const llmResult = await generateReply(
    env,
    history,
    knowledgeText,
    input.channel
  );

  // If a human agent initiated Live Handoff while Workers AI was generating,
  // suppress the bot reply so we never interrupt after Live Handoff starts.
  if (input.channel === "messenger") {
    const postMode = await store.getMode();
    if (postMode.mode === "human") {
      return {
        sessionId: input.sessionId,
        reply: "",
        timestamp: Date.now(),
        paused: true,
      };
    }
  }

  const replyTimestamp = Date.now();
  const triggeredHandoff =
    input.channel === "messenger" &&
    (llmResult.handoff || isExplicitHandoffRequest(input.message));

  if (triggeredHandoff) {
    await store.pause(getPauseDurationMs(env));

    const finalReply = /resume bot/i.test(llmResult.reply)
      ? llmResult.reply
      : `${llmResult.reply}\n\n(Our AI assistant is now paused while you wait for an agent. Type "resume bot" anytime to chat with me again.)`;

    await store.appendMessage("assistant", finalReply, replyTimestamp);

    await notifyHandoffWebhook(env, input.sessionId, input.message, history);

    return {
      sessionId: input.sessionId,
      reply: finalReply,
      quickReplies: ["Resume bot"],
      timestamp: replyTimestamp,
      handoff: true,
    };
  }

  await store.appendMessage("assistant", llmResult.reply, replyTimestamp);

  return {
    sessionId: input.sessionId,
    reply: llmResult.reply,
    quickReplies: llmResult.quickReplies,
    timestamp: replyTimestamp,
  };
}
