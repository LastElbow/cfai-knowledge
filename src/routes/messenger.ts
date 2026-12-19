import {
  getPauseDurationMs,
  isExplicitHandoffRequest,
  isResumeBotCommand,
  MAX_MESSAGE_LENGTH,
} from "../services/chat-engine";
import { BOT_MESSAGE_METADATA } from "../services/messenger-api";
import type { Env } from "../types";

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
  const mid = msg.mid?.trim() || undefined;

  if (normalizedCommand === "#bot" || normalizedCommand === "#resolved") {
    await stub.fetch("https://do/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mid }),
    });
    return;
  }

  const pauseRes = await stub.fetch("https://do/pause", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ durationMs: getPauseDurationMs(env), mid }),
  });
  const pauseData = (await pauseRes.json()) as { duplicate?: boolean };
  if (pauseData.duplicate) {
    return;
  }

  if (agentText) {
    await stub.fetch("https://do/append", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "assistant",
        content: agentText.slice(0, MAX_MESSAGE_LENGTH),
        timestamp: event.timestamp ?? Date.now(),
      }),
    });
  }
}

function getCustomerPsid(event: MessengerEvent): string | undefined {
  // On message_echoes, sender.id is the Page ID and recipient.id is the customer PSID
  const raw = event.message?.is_echo ? event.recipient?.id : event.sender?.id;
  return raw?.trim() || undefined;
}

async function handleMessagingEvent(
  event: MessengerEvent,
  env: Env
): Promise<void> {
  if (event.message?.is_echo) {
    await handleEchoEvent(event, env);
    return;
  }

  const senderPsid = event.sender?.id?.trim();
  if (!senderPsid) return;

  const userText = extractUserText(event);
  const hasAttachment = Boolean(event.message?.attachments?.length);
  if (!userText && !hasAttachment) return;

  const immediate =
    Boolean(event.message?.quick_reply) ||
    Boolean(event.postback) ||
    (Boolean(userText) &&
      (isResumeBotCommand(userText) || isExplicitHandoffRequest(userText)));

  const doId = env.CHAT_SESSION.idFromName(`messenger:${senderPsid}`);
  const stub = env.CHAT_SESSION.get(doId);

  await stub.fetch("https://do/messenger/enqueue", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      senderPsid,
      mid: event.message?.mid?.trim() || undefined,
      text: userText,
      hasAttachment,
      immediate,
      timestamp: event.timestamp ?? Date.now(),
    }),
  });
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

  // Acknowledge immediately (Meta retries if response takes too long).
  // Group events by customer PSID so same-customer events execute sequentially in order.
  if (events.length > 0) {
    const grouped = new Map<string, MessengerEvent[]>();
    for (const event of events) {
      const psid = getCustomerPsid(event);
      if (!psid) continue;
      const list = grouped.get(psid) ?? [];
      list.push(event);
      grouped.set(psid, list);
    }

    ctx.waitUntil(
      Promise.allSettled(
        Array.from(grouped.values()).map(async (customerEvents) => {
          for (const event of customerEvents) {
            await handleMessagingEvent(event, env);
          }
        })
      )
    );
  }

  return new Response("EVENT_RECEIVED", { status: 200 });
}
