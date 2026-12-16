import {
  getPauseDurationMs,
  isResumeBotCommand,
  processChatMessage,
  RateLimitError,
} from "../services/chat-engine";
import type { Env, SessionMode } from "../types";

const GRAPH_API_VERSION = "v21.0";
const MESSENGER_TEXT_LIMIT = 2000;
const MESSENGER_QUICK_REPLY_TITLE_LIMIT = 20;
const BOT_MESSAGE_METADATA = "CFAI_BOT";

interface MessengerWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    time?: number;
    messaging?: MessengerEvent[];
  }>;
}

interface MessengerEvent {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    app_id?: number;
    metadata?: string;
    quick_reply?: { payload?: string };
    attachments?: unknown[];
  };
  postback?: {
    title?: string;
    payload?: string;
  };
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function verifyMetaSignature(
  rawBody: string,
  signatureHeader: string | null,
  appSecret: string
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const receivedHex = signatureHeader.slice("sha256=".length).trim().toLowerCase();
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

  const expectedHex = Array.from(new Uint8Array(signatureBytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return timingSafeEqual(receivedHex, expectedHex);
}

async function callSendApi(
  pageAccessToken: string,
  body: Record<string, unknown>
): Promise<void> {
  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/me/messages?access_token=${encodeURIComponent(
    pageAccessToken
  )}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error(`Messenger Send API error (${res.status}):`, errText);
  }
}

async function sendTypingIndicator(
  recipientId: string,
  pageAccessToken: string,
  action: "typing_on" | "typing_off" = "typing_on"
): Promise<void> {
  await callSendApi(pageAccessToken, {
    recipient: { id: recipientId },
    sender_action: action,
  });
}

function truncateQuickReplyTitle(label: string): string {
  const clean = label.trim();
  if (clean.length <= MESSENGER_QUICK_REPLY_TITLE_LIMIT) {
    return clean;
  }
  return `${clean.slice(0, MESSENGER_QUICK_REPLY_TITLE_LIMIT - 1).trimEnd()}…`;
}

async function sendMessengerReply(
  recipientId: string,
  pageAccessToken: string,
  text: string,
  quickReplies?: string[]
): Promise<void> {
  const safeText =
    text.length > MESSENGER_TEXT_LIMIT
      ? `${text.slice(0, MESSENGER_TEXT_LIMIT - 1)}…`
      : text;

  const messagePayload: Record<string, unknown> = {
    text: safeText,
    metadata: BOT_MESSAGE_METADATA,
  };

  if (quickReplies && quickReplies.length > 0) {
    messagePayload.quick_replies = quickReplies.slice(0, 3).map((option) => ({
      content_type: "text",
      title: truncateQuickReplyTitle(option),
      payload: option,
    }));
  }

  await callSendApi(pageAccessToken, {
    recipient: { id: recipientId },
    messaging_type: "RESPONSE",
    message: messagePayload,
  });
}

function extractUserText(event: MessengerEvent): string {
  if (event.message) {
    // Prefer full quick_reply payload (since Messenger quick reply titles are capped at 20 chars)
    return (
      event.message.quick_reply?.payload ||
      event.message.text ||
      ""
    ).trim();
  }
  if (event.postback) {
    return (event.postback.title || event.postback.payload || "").trim();
  }
  return "";
}

async function handleEchoEvent(
  event: MessengerEvent,
  env: Env
): Promise<void> {
  const msg = event.message;
  if (!msg) return;

  // Ignore echoes sent by this bot itself
  if (msg.metadata === BOT_MESSAGE_METADATA || Boolean(msg.app_id)) {
    return;
  }

  // On message_echoes, sender.id is the Page ID and recipient.id is the customer PSID
  const customerPsid = event.recipient?.id?.trim();
  if (!customerPsid) return;

  const doId = env.CHAT_SESSION.idFromName(`messenger:${customerPsid}`);
  const stub = env.CHAT_SESSION.get(doId);
  const agentText = (msg.text || "").trim();
  const normalizedCommand = agentText.toLowerCase();

  if (normalizedCommand === "#bot" || normalizedCommand === "#resolved") {
    await stub.fetch("https://do/resume", { method: "POST" });
    return;
  }

  await stub.fetch("https://do/pause", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ durationMs: getPauseDurationMs(env) }),
  });

  if (agentText) {
    await stub.fetch("https://do/append", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "assistant",
        content: agentText.slice(0, 1000),
        timestamp: event.timestamp ?? Date.now(),
      }),
    });
  }
}

async function handleMessagingEvent(
  event: MessengerEvent,
  env: Env,
  pageAccessToken: string
): Promise<void> {
  if (event.message?.is_echo) {
    await handleEchoEvent(event, env);
    return;
  }

  const senderPsid = event.sender?.id?.trim();
  if (!senderPsid) return;

  const doId = env.CHAT_SESSION.idFromName(`messenger:${senderPsid}`);
  const stub = env.CHAT_SESSION.get(doId);
  const modeRes = await stub.fetch("https://do/mode");
  const modeData = (await modeRes.json()) as {
    mode: SessionMode;
    pausedUntil: number | null;
  };

  const userText = extractUserText(event);

  if (modeData.mode === "human") {
    if (!userText) return;

    try {
      const result = await processChatMessage(env, {
        channel: "messenger",
        sessionId: senderPsid,
        message: userText.slice(0, 1000),
      });

      if (isResumeBotCommand(userText) && !result.paused && result.reply) {
        await sendMessengerReply(
          senderPsid,
          pageAccessToken,
          result.reply,
          result.quickReplies
        );
      }
    } catch (err) {
      console.error("Messenger paused-mode handling failed:", err);
    }
    return;
  }

  if (event.message && !userText && event.message.attachments?.length) {
    await sendMessengerReply(
      senderPsid,
      pageAccessToken,
      "I can only read text messages right now. Feel free to type your question about our house models, prices, financing, or site tripping!"
    );
    return;
  }

  if (!userText) return;

  try {
    await sendTypingIndicator(senderPsid, pageAccessToken, "typing_on");

    const result = await processChatMessage(env, {
      channel: "messenger",
      sessionId: senderPsid,
      message: userText.slice(0, 1000),
    });

    if (!result.paused && result.reply) {
      await sendMessengerReply(
        senderPsid,
        pageAccessToken,
        result.reply,
        result.quickReplies
      );
    }
  } catch (err) {
    if (err instanceof RateLimitError) {
      await sendMessengerReply(senderPsid, pageAccessToken, err.message);
      return;
    }

    console.error("Messenger chat processing failed:", err);
    await sendMessengerReply(
      senderPsid,
      pageAccessToken,
      "Sorry, I ran into a quick issue generating a reply. Please try again in a moment."
    );
  }
}

/**
 * Meta Webhook verification handshake (`GET /api/webhook/messenger`).
 */
export function handleMessengerVerify(request: Request, env: Env): Response {
  const url = new URL(request.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge") ?? "";

  const expectedToken = env.META_VERIFY_TOKEN?.trim();
  if (!expectedToken) {
    return new Response("META_VERIFY_TOKEN is not configured.", { status: 500 });
  }

  if (mode === "subscribe" && token === expectedToken) {
    return new Response(challenge, {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });
  }

  return new Response("Forbidden", { status: 403 });
}

/**
 * Meta Webhook event receiver (`POST /api/webhook/messenger`).
 */
export async function handleMessengerWebhook(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const appSecret = env.META_APP_SECRET?.trim();
  const pageAccessToken = env.META_PAGE_ACCESS_TOKEN?.trim();

  if (!appSecret || !pageAccessToken) {
    console.error(
      "Missing META_APP_SECRET or META_PAGE_ACCESS_TOKEN secret on Worker."
    );
    return new Response("Messenger integration not configured.", { status: 500 });
  }

  const rawBody = await request.text();
  const signature = request.headers.get("X-Hub-Signature-256");

  const valid = await verifyMetaSignature(rawBody, signature, appSecret);
  if (!valid) {
    return new Response("Invalid signature", { status: 403 });
  }

  let payload: MessengerWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as MessengerWebhookPayload;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  if (payload.object !== "page") {
    return new Response("Not a page event", { status: 404 });
  }

  const events: MessengerEvent[] = [];
  for (const entry of payload.entry ?? []) {
    for (const event of entry.messaging ?? []) {
      events.push(event);
    }
  }

  // Acknowledge immediately (Meta retries if response takes too long)
  if (events.length > 0) {
    ctx.waitUntil(
      Promise.allSettled(
        events.map((event) => handleMessagingEvent(event, env, pageAccessToken))
      )
    );
  }

  return new Response("EVENT_RECEIVED", { status: 200 });
}
