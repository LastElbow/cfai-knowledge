import type { ChatMessage, Env } from "../types";

export interface LlmReply {
  reply: string;
  quickReplies: string[];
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

function buildSystemPrompt(companyName: string, knowledgeText: string): string {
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
    "9. If asked about live unit availability or details not listed below, briefly let them know that availability updates frequently and offer to connect them with one of our licensed sales agents (sharing official contact details if listed below).",
    "",
    "QUICK REPLIES FORMAT:",
    "10. On the very last line of every reply, include 2 to 3 very short follow-up buttons (each under 20 characters so they fit cleanly on Messenger) formatted strictly as: [QUICK_REPLIES: Option 1 | Option 2 | Option 3]. Never mention internal sources.",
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

function parseReplyAndQuickReplies(rawText: string): LlmReply {
  const match = rawText.match(/\[QUICK_REPLIES:\s*([^\]]+)\]\s*$/i);
  const cleanedReply = rawText
    .replace(/\[QUICK_REPLIES:[\s\S]*$/i, "")
    .trim();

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
  };
}

/**
 * Generates a grounded reply and contextual quick replies via Cloudflare Workers AI (`env.AI` binding).
 */
export async function generateReply(
  env: Env,
  history: ChatMessage[],
  knowledgeText: string
): Promise<LlmReply> {
  const model = env.AI_MODEL || "@cf/meta/llama-3.1-8b-instruct-fast";
  const systemPrompt = buildSystemPrompt(
    env.COMPANY_NAME || "our real estate team",
    knowledgeText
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
    };
  }

  return parseReplyAndQuickReplies(text);
}
