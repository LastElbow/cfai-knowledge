const GRAPH_API_VERSION = "v21.0";
const MESSENGER_TEXT_LIMIT = 2000;
const MESSENGER_QUICK_REPLY_TITLE_LIMIT = 20;

export const BOT_MESSAGE_METADATA = "CFAI_BOT";
export const ATTACHMENT_ONLY_FALLBACK_REPLY =
  "I can only read text messages right now. Feel free to type your question about our house models, prices, financing, or site tripping!";
export const MESSENGER_ERROR_FALLBACK_REPLY =
  "Sorry, I ran into a quick issue generating a reply. Please try again in a moment.";

export async function callSendApi(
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

export async function sendTypingIndicator(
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

export async function sendMessengerReply(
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
