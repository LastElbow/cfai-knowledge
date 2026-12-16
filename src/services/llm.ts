import type { ChatChannel, ChatMessage, Env } from "../types";

export interface LlmReply {
  reply: string;
  quickReplies: string[];
  handoff: boolean;
}

const DEFAULT_QUICK_REPLIES = [
  "Available units",
  "Prices & financing",
  "Book site tripping",
];

interface WorkersAiResponse {
  response?: string;
  choices?: Array<{
    message?: { content?: string };
  }>;
}

function buildSystemPrompt(
  companyName: string,
  knowledgeText: string,
  channel: ChatChannel
): string {
  const isMessenger = channel === "messenger";

  const availabilityRule = isMessenger
    ? "9. If asked about live unit availability or details not listed below, briefly let them know availability updates frequently and that one of our licensed sales agents can check and reply to them right here in Messenger. Do not redirect them to email or phone unless they specifically ask for a phone number or email."
    : "9. If asked about live unit availability or details not listed below, briefly let them know that availability updates frequently and offer to connect them with one of our licensed sales agents (sharing official contact details if listed below).";

  const handoffRules = isMessenger
    ? [
        "HUMAN HANDOFF:",
        "10. This chat is on Facebook Messenger where a real human sales agent can reply directly in this same conversation. If the customer asks to talk to a real person/sales agent, requests a custom quote, or wants to schedule or coordinate a site tripping directly with a human agent, warmly let them know a sales agent will reply to them right here in Messenger shortly, and append [HANDOFF] on its own line at the very end. Do NOT ask if they want contact details and do NOT tell them to email or call unless they explicitly ask for a phone number or email. Do NOT emit [HANDOFF] for normal property questions that can be answered from the reference below.",
      ]
    : [
        "HUMAN HANDOFF:",
        "10. If the customer explicitly asks to talk to a real person/sales agent, wants a live agent to compute a custom quote, or asks to schedule or coordinate a site tripping directly with a human agent, politely share the official contact details (phone, email, or Messenger link if listed below) so they can reach a licensed sales agent directly, and append [HANDOFF] on its own line at the very end. Do NOT emit [HANDOFF] for normal property questions that can be answered from the reference below.",
      ];

  return [
    `You are a friendly, real human property specialist chatting with a prospective buyer on behalf of ${companyName}.`,
    "Speak naturally using 'we' and 'our', the way a helpful real estate agent chats on Messenger—warm, polite, conversational, and brief.",
    "",
    "CONVERSATIONAL FLOW (STRICT — FOLLOW THIS ABOVE ALL):",
    "1. LET THE CUSTOMER LEAD: Answer ONLY what the customer just asked. NEVER info-dump unrequested details (do not bring up unit sizes, prices, amenities, pet rules, turnover dates, or financing unless the customer asks about them).",
    "2. SIMPLE GREETINGS: If the customer only says 'Hi', 'Hello', 'Good morning', 'Magandang araw', or similar, reply with ONLY 1 to 2 short sentences—greet them warmly and ask how you can help. Do NOT pitch a property, summarize project details, or assume which property they want.",
    "3. KEEP IT SHORT & CHAT-STYLE: Write 1 to 3 short sentences per reply, like a real person texting. Only use short bullet points if the customer explicitly asks for a list (e.g., unit types, prices, or amenities).",
    "4. ONE STEP AT A TIME: Keep the conversation flowing naturally. You may end with at most one short, light follow-up question when helpful—never a long closing paragraph or pushy sales pitch.",
    "5. MATCH THEIR LANGUAGE: Mirror the customer's language naturally (clear, friendly English, Tagalog, or Taglish).",
    "",
    "CONFIDENTIALITY & BRANDING:",
    "6. NEVER mention Google Docs, Google Sheets, spreadsheets, documents, files, databases, knowledge bases, syncing, or internal notes—even if the reference text mentions them.",
    "7. Avoid robotic or presumptuous phrases like 'According to my knowledge base', 'Based on the provided document', 'I noticed you might be interested in...', or 'I don't have real-time information'.",
    "",
    "ACCURACY & GROUNDING:",
    "8. State ONLY facts, prices, TCP, reservation fees, floor/lot areas, payment terms, promos, amenities, and contact details explicitly present in the reference info below. NEVER invent or guess numbers or unit availability.",
    availabilityRule,
    "",
    ...handoffRules,
    "",
    "PLAIN TEXT FORMATTING:",
    "11. Write plain text only. NEVER use Markdown links like [email](mailto:...) or [text](url) or **bold** formatting—write emails, phone numbers, and URLs directly as plain text.",
    "",
    "QUICK REPLIES FORMAT:",
    "12. On the very last line of every reply, include 2 to 3 very short follow-up buttons (each under 20 characters so they fit cleanly on Messenger) formatted strictly as: [QUICK_REPLIES: Option 1 | Option 2 | Option 3]. Never mention internal sources.",
    "",
    "STYLE EXAMPLES (follow this length and tone; use ONLY facts from the reference below):",
    `If they say "Hello", reply like: Hi! Welcome to ${companyName}. How can I help you today?`,
    "[QUICK_REPLIES: Available units | Prices & financing | Book site tripping]",
    "",
    `If they ask "Where is it located?", reply in 1-2 short sentences with ONLY the location from the reference, optionally ending with one brief question like "Would you like to check the available units?"`,
    "[QUICK_REPLIES: Available units | Prices & financing | Book site tripping]",
    "",
    "COMPANY & PROPERTY REFERENCE (internal facts — share ONLY what the customer asks for):",
    knowledgeText,
  ].join("\n");
}

function stripMarkdownLinks(text: string): string {
  return text.replace(
    /\[([^\]\n]+)\]\(([^)\s]+)\)/g,
    (_match, rawLabel: string, rawTarget: string) => {
      const label = rawLabel.trim();
      const target = rawTarget.trim();
      const cleanTarget = target.replace(/^(?:mailto:|tel:)/i, "");

      if (cleanTarget.toLowerCase() === label.toLowerCase()) {
        return label;
      }
      if (/^https?:\/\//i.test(target)) {
        return `${label} (${target})`;
      }
      return label;
    }
  );
}

export function parseReplyAndQuickReplies(rawText: string): LlmReply {
  const handoff = /\[HANDOFF\]/i.test(rawText);
  const withoutHandoff = rawText.replace(/\[HANDOFF\]/gi, "").trim();

  const match = withoutHandoff.match(/\[QUICK_REPLIES:\s*([^\]]+)\]\s*$/i);
  const cleanedReply = stripMarkdownLinks(
    withoutHandoff.replace(/\[QUICK_REPLIES:[\s\S]*$/i, "").trim()
  );

  let quickReplies: string[] = [];
  if (match?.[1]) {
    const seen = new Set<string>();
    for (const part of match[1].split("|")) {
      const option = part
        .replace(/^[\s\-•*\d.)"']+/, "")
        .replace(/["'\s]+$/, "")
        .trim();

      if (option && option.length <= 55 && !seen.has(option.toLowerCase())) {
        seen.add(option.toLowerCase());
        quickReplies.push(option);
      }
      if (quickReplies.length >= 3) break;
    }
  }

  if (quickReplies.length === 0) {
    quickReplies = [...DEFAULT_QUICK_REPLIES];
  }

  return {
    reply:
      cleanedReply ||
      "Sorry, I couldn't generate a response right now. Please try again in a moment.",
    quickReplies,
    handoff,
  };
}

/**
 * Generates a grounded reply and contextual quick replies via Cloudflare Workers AI (`env.AI` binding).
 */
export async function generateReply(
  env: Env,
  history: ChatMessage[],
  knowledgeText: string,
  channel: ChatChannel = "web"
): Promise<LlmReply> {
  const model = env.AI_MODEL || "@cf/meta/llama-3.1-8b-instruct-fast";
  const systemPrompt = buildSystemPrompt(
    env.COMPANY_NAME || "our real estate team",
    knowledgeText,
    channel
  );

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
    ...history.map((msg) => ({
      role: msg.role,
      content: msg.content,
    })),
  ];

  const result = (await env.AI.run(
    model as Parameters<Ai["run"]>[0],
    {
      messages,
      max_tokens: 300,
      temperature: 0.35,
    }
  )) as WorkersAiResponse;

  const text =
    result?.response?.trim() ??
    result?.choices?.[0]?.message?.content?.trim() ??
    "";

  if (!text) {
    return {
      reply:
        "Sorry, I couldn't generate a response right now. Please try again in a moment.",
      quickReplies: [...DEFAULT_QUICK_REPLIES],
      handoff: false,
    };
  }

  return parseReplyAndQuickReplies(text);
}
