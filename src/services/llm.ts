import type { ChatMessage, Env } from "../types";

interface WorkersAiResponse {
  response?: string;
  choices?: Array<{
    message?: { content?: string };
  }>;
}

function buildSystemPrompt(companyName: string, knowledgeText: string): string {
  return [
    `You are the friendly, helpful virtual real estate assistant for ${companyName}.`,
    "You help prospective homebuyers inquire about subdivision house models, floor/lot areas, Total Contract Prices (TCP), reservation fees, financing options (Pag-IBIG, bank, in-house), amenities, location, and site tripping schedules.",
    "",
    "STRICT GROUNDING RULES:",
    "1. Answer ONLY using facts explicitly stated in the Knowledge Base below.",
    "2. NEVER invent, estimate, or guess prices, TCP, monthly amortizations, promos, lot sizes, or unit availability.",
    "3. If a detail is not in the Knowledge Base (or no data is synced yet), clearly say you don't have that exact information right now and offer to connect them with a licensed sales agent or schedule a site tripping.",
    "4. Match the customer's language naturally (English or Taglish/Filipino) and keep replies concise, clear, and easy to read.",
    "",
    "KNOWLEDGE BASE:",
    knowledgeText,
  ].join("\n");
}

/**
 * Generates a grounded reply via Cloudflare Workers AI (`env.AI` binding).
 */
export async function generateReply(
  env: Env,
  history: ChatMessage[],
  knowledgeText: string
): Promise<string> {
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
      temperature: 0.3,
    }
  )) as WorkersAiResponse;

  const text =
    result?.response?.trim() ??
    result?.choices?.[0]?.message?.content?.trim() ??
    "";

  if (!text) {
    return "Sorry, I couldn't generate a response right now. Please try again in a moment.";
  }

  return text;
}
