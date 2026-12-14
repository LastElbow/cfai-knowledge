import type { ChatInput, ChatMessage, ChatResponse, Env } from "../types";
import { formatKnowledgeForPrompt, getKnowledgeBase } from "./knowledge";
import { generateReply } from "./llm";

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

  const [historyRes, kb] = await Promise.all([
    stub.fetch("https://do/history"),
    getKnowledgeBase(env.KNOWLEDGE_KV),
  ]);

  const { messages: history } = (await historyRes.json()) as {
    messages: ChatMessage[];
  };

  const knowledgeText = formatKnowledgeForPrompt(kb);
  const reply = await generateReply(env, history, knowledgeText);

  const replyTimestamp = Date.now();
  await stub.fetch("https://do/append", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      role: "assistant",
      content: reply,
      timestamp: replyTimestamp,
    }),
  });

  return {
    sessionId: input.sessionId,
    reply,
    timestamp: replyTimestamp,
  };
}
