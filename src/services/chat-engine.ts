import type {
  ChatInput,
  ChatMessage,
  ChatResponse,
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

const DEFAULT_HANDOFF_PAUSE_MINUTES = 240;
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
  input: ChatInput
): Promise<ChatResponse> {
  const doId = env.CHAT_SESSION.idFromName(`${input.channel}:${input.sessionId}`);
  const stub = env.CHAT_SESSION.get(doId);

  if (input.channel === "messenger") {
    const modeRes = await stub.fetch("https://do/mode");
    const modeData = (await modeRes.json()) as {
      mode: SessionMode;
      pausedUntil: number | null;
    };

    if (modeData.mode === "human") {
      if (isResumeBotCommand(input.message)) {
        await stub.fetch("https://do/resume", { method: "POST" });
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

      await stub.fetch("https://do/append", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "user",
          content: input.message,
          timestamp: Date.now(),
        }),
      });

      return {
        sessionId: input.sessionId,
        reply: "",
        timestamp: Date.now(),
        paused: true,
      };
    }
  }

  const rateRes = await stub.fetch("https://do/rate-limit", { method: "POST" });
  const rateData = (await rateRes.json()) as {
    allowed: boolean;
    retryAfterSeconds?: number;
  };

  if (!rateData.allowed) {
    throw new RateLimitError(rateData.retryAfterSeconds ?? 60);
  }

  const userTimestamp = Date.now();
  await stub.fetch("https://do/append", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      role: "user",
      content: input.message,
      timestamp: userTimestamp,
    }),
  });

  const [historyRes, initialKb] = await Promise.all([
    stub.fetch("https://do/history"),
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

  const { messages: history } = (await historyRes.json()) as {
    messages: ChatMessage[];
  };

  const knowledgeText = formatKnowledgeForPrompt(kb);
  const llmResult = await generateReply(
    env,
    history,
    knowledgeText,
    input.channel
  );

  const replyTimestamp = Date.now();
  const triggeredHandoff =
    input.channel === "messenger" &&
    (llmResult.handoff || isExplicitHandoffRequest(input.message));

  if (triggeredHandoff) {
    await stub.fetch("https://do/pause", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ durationMs: getPauseDurationMs(env) }),
    });

    const finalReply = /resume bot/i.test(llmResult.reply)
      ? llmResult.reply
      : `${llmResult.reply}\n\n(Our AI assistant is now paused while you wait for an agent. Type "resume bot" anytime to chat with me again.)`;

    await stub.fetch("https://do/append", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "assistant",
        content: finalReply,
        timestamp: replyTimestamp,
      }),
    });

    await notifyHandoffWebhook(env, input.sessionId, input.message, history);

    return {
      sessionId: input.sessionId,
      reply: finalReply,
      quickReplies: ["Resume bot"],
      timestamp: replyTimestamp,
      handoff: true,
    };
  }

  await stub.fetch("https://do/append", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      role: "assistant",
      content: llmResult.reply,
      timestamp: replyTimestamp,
    }),
  });

  return {
    sessionId: input.sessionId,
    reply: llmResult.reply,
    quickReplies: llmResult.quickReplies,
    timestamp: replyTimestamp,
  };
}
