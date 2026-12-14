import type {
  Env,
  KnowledgeBase,
  NormalizedDoc,
  NormalizedSheet,
} from "../types";

interface GoogleDocParagraphElement {
  textRun?: { content?: string };
}

interface GoogleDocTableCell {
  content?: GoogleDocStructuralElement[];
}

interface GoogleDocStructuralElement {
  paragraph?: {
    paragraphStyle?: { namedStyleType?: string };
    elements?: GoogleDocParagraphElement[];
  };
  table?: {
    tableRows?: Array<{
      tableCells?: GoogleDocTableCell[];
    }>;
  };
}

interface GoogleDocResponse {
  title?: string;
  body?: {
    content?: GoogleDocStructuralElement[];
  };
}

interface GoogleSheetResponse {
  properties?: { title?: string };
  sheets?: Array<{
    properties?: { title?: string };
    data?: Array<{
      rowData?: Array<{
        values?: Array<{ formattedValue?: string }>;
      }>;
    }>;
  }>;
}

function parseIdList(raw: string): string[] {
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

function extractParagraphText(
  elements: GoogleDocParagraphElement[] | undefined
): string {
  if (!elements) return "";
  return elements.map((el) => el.textRun?.content ?? "").join("");
}

function extractDocContent(
  elements: GoogleDocStructuralElement[] | undefined
): string {
  if (!elements) return "";

  const parts: string[] = [];

  for (const el of elements) {
    if (el.paragraph) {
      const text = extractParagraphText(el.paragraph.elements).replace(/\n+$/, "");
      if (!text.trim()) continue;

      const style = el.paragraph.paragraphStyle?.namedStyleType ?? "";
      if (style === "HEADING_1") {
        parts.push(`# ${text.trim()}`);
      } else if (style === "HEADING_2") {
        parts.push(`## ${text.trim()}`);
      } else if (style === "HEADING_3") {
        parts.push(`### ${text.trim()}`);
      } else {
        parts.push(text.trim());
      }
    } else if (el.table?.tableRows) {
      for (const row of el.table.tableRows) {
        const cells = (row.tableCells ?? []).map((cell) =>
          extractDocContent(cell.content).replace(/\s+/g, " ").trim()
        );
        if (cells.some(Boolean)) {
          parts.push(`| ${cells.join(" | ")} |`);
        }
      }
    }
  }

  return parts.join("\n\n");
}

async function fetchGoogleDoc(
  docId: string,
  apiKey: string
): Promise<NormalizedDoc> {
  const url = `https://docs.googleapis.com/v1/documents/${encodeURIComponent(
    docId
  )}?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url);
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Google Doc fetch failed (${docId}, ${res.status}): ${detail}`);
  }

  const data = (await res.json()) as GoogleDocResponse;
  return {
    id: docId,
    title: data.title ?? "Untitled Document",
    content: extractDocContent(data.body?.content),
  };
}

async function fetchGoogleSheet(
  sheetId: string,
  apiKey: string
): Promise<NormalizedSheet> {
  const fields =
    "properties.title,sheets(properties.title,data.rowData.values.formattedValue)";
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    sheetId
  )}?includeGridData=true&fields=${encodeURIComponent(
    fields
  )}&key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url);
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(
      `Google Sheet fetch failed (${sheetId}, ${res.status}): ${detail}`
    );
  }

  const data = (await res.json()) as GoogleSheetResponse;
  const tabs: NormalizedSheet["tabs"] = [];

  for (const sheet of data.sheets ?? []) {
    const rawRows = (sheet.data?.[0]?.rowData ?? [])
      .map((row) => (row.values ?? []).map((cell) => (cell.formattedValue ?? "").trim()))
      .filter((cells) => cells.some(Boolean));

    if (rawRows.length === 0) continue;

    const headers = rawRows[0].map((header, idx) => header || `Column ${idx + 1}`);
    const rows = rawRows.slice(1).map((cells) => {
      const record: Record<string, string> = {};
      headers.forEach((header, idx) => {
        const value = cells[idx] ?? "";
        if (value !== "") {
          record[header] = value;
        }
      });
      return record;
    });

    tabs.push({
      name: sheet.properties?.title ?? "Sheet",
      headers,
      rows: rows.filter((row) => Object.keys(row).length > 0),
    });
  }

  return {
    id: sheetId,
    title: data.properties?.title ?? "Untitled Spreadsheet",
    tabs,
  };
}

/**
 * Fetches all configured read-only Google Docs & Sheets and normalizes them
 * into a single compact payload suitable for Workers KV.
 */
export async function syncGoogleWorkspace(env: Env): Promise<KnowledgeBase> {
  const apiKey = env.GOOGLE_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("GOOGLE_API_KEY is not configured.");
  }

  const docIds = parseIdList(env.GOOGLE_DOC_IDS ?? "");
  const sheetIds = parseIdList(env.GOOGLE_SHEET_IDS ?? "");

  const [docs, sheets] = await Promise.all([
    Promise.all(docIds.map((id) => fetchGoogleDoc(id, apiKey))),
    Promise.all(sheetIds.map((id) => fetchGoogleSheet(id, apiKey))),
  ]);

  return {
    syncedAt: new Date().toISOString(),
    docs,
    sheets,
  };
}
