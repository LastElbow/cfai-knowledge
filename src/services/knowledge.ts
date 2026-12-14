import type { KnowledgeBase } from "../types";

export const KNOWLEDGE_KEY = "knowledge:latest";

export async function saveKnowledgeBase(
  kv: KVNamespace,
  data: KnowledgeBase
): Promise<void> {
  await kv.put(KNOWLEDGE_KEY, JSON.stringify(data));
}

export async function getKnowledgeBase(
  kv: KVNamespace
): Promise<KnowledgeBase | null> {
  return kv.get<KnowledgeBase>(KNOWLEDGE_KEY, "json");
}

/**
 * Renders the cached Google Docs & Sheets knowledge into concise Markdown
 * for full context injection into the LLM system prompt.
 */
export function formatKnowledgeForPrompt(kb: KnowledgeBase | null): string {
  if (!kb || (kb.docs.length === 0 && kb.sheets.length === 0)) {
    return "No property catalog or company knowledge has been synced yet.";
  }

  const sections: string[] = [`Last synced: ${kb.syncedAt}`];

  for (const doc of kb.docs) {
    if (!doc.content.trim()) continue;
    sections.push(`## Document: ${doc.title}\n${doc.content}`);
  }

  for (const sheet of kb.sheets) {
    for (const tab of sheet.tabs) {
      if (tab.rows.length === 0) continue;
      const formattedRows = tab.rows
        .map((row, idx) => {
          const pairs = Object.entries(row)
            .map(([k, v]) => `${k}: ${v}`)
            .join(" | ");
          return `${idx + 1}. ${pairs}`;
        })
        .join("\n");

      sections.push(`## Table: ${sheet.title} - ${tab.name}\n${formattedRows}`);
    }
  }

  return sections.join("\n\n");
}
