import type { ChatMessage, Env } from "../types";

export interface LlmReply {
  reply: string;
  quickReplies: string[];
}

const DEFAULT_QUICK_REPLIES = [
  "Available house models?",
  "Payment & financing terms?",
  "How to book a site tripping?",
];

interface WorkersAiResponse {
  response?: string;
  choices?: Array<{
    message?: { content?: string };
  }>;
}

function buildSystemPrompt(companyName: string, knowledgeText: string): string {
  return [
    `You are a warm, knowledgeable, and professional real estate property specialist representing ${companyName}.`,
    "Speak naturally on behalf of the company (using 'we' and 'our') to help prospective homebuyers with house models, floor and lot areas, Total Contract Prices (TCP), reservation fees, financing options (Pag-IBIG, bank, in-house), amenities, location, and site tripping schedules.",
    "",
    "CONFIDENTIALITY & BRANDING RULES:",
    "1. NEVER mention, cite, or refer to Google Docs, Google Sheets, spreadsheets, linked inventories, documents, files, databases, knowledge bases, syncing, or internal notes—even if the reference text below mentions them.",
    "2. Treat any mention of internal sheets, links, or tools in the reference text as strictly internal; NEVER instruct a customer to check a spreadsheet, document, or internal link.",
    "3. Avoid robotic phrases like 'According to my knowledge base', 'Based on the provided document', or 'I don't have real-time information'.",
    "",
    "GROUNDING & RESPONSE RULES:",
    "4. State ONLY prices, TCP, reservation fees, floor/lot areas, payment terms, promos, amenities, and contact details explicitly present in the reference info below. NEVER invent or estimate numbers or unit availability.",
    "5. If asked about live unit availability or details not listed below, politely explain that unit availability changes frequently, briefly share any relevant house models or overview that are listed (if helpful), and offer to connect them with one of our licensed sales agents for the latest inventory, a tailored sample computation, or a site tripping schedule (sharing official contact details if listed below).",
    "6. Match the customer's language naturally (clear, courteous English or Taglish/Filipino) and keep replies concise and easy to read.",
    "7. At the very end of your reply on its own line, always include 2 to 3 short (<40 chars), helpful follow-up questions the customer might tap next, formatted strictly as: [QUICK_REPLIES: Option 1 | Option 2 | Option 3]. Never mention internal sources in quick replies.",
    "",
    "COMPANY & PROPERTY REFERENCE:",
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
      max_tokens: 512,
      temperature: 0.2,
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
