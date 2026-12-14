import type {
  Env,
  KnowledgeBase,
  NormalizedDoc,
  NormalizedSheet,
} from "../types";

function parseIdList(raw: string): string[] {
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

function stripBomAndNormalizeNewlines(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function isHtmlLoginRedirect(res: Response, bodyText: string): boolean {
  const contentType = (res.headers.get("Content-Type") ?? "").toLowerCase();
  if (contentType.includes("text/html")) {
    return true;
  }
  const head = bodyText.trimStart().slice(0, 32).toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

function extractTitleFromDisposition(
  header: string | null,
  extension: string,
  fallback: string
): string {
  if (!header) return fallback;

  let filename = "";
  const utf8Match = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      filename = decodeURIComponent(utf8Match[1].trim());
    } catch {
      filename = utf8Match[1].trim();
    }
  } else {
    const basicMatch = header.match(/filename="([^"]+)"/i) ?? header.match(/filename=([^;]+)/i);
    if (basicMatch?.[1]) {
      filename = basicMatch[1].trim();
    }
  }

  if (!filename) return fallback;

  const extRegex = new RegExp(`\\.${extension}$`, "i");
  const cleaned = filename.replace(extRegex, "").trim();
  return cleaned || fallback;
}

/**
 * Lightweight RFC-4180 CSV parser supporting quoted fields, escaped quotes (""),
 * commas inside quotes, and multiline quoted cells.
 */
function parseCsv(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const char = csvText[i];

    if (inQuotes) {
      if (char === '"') {
        if (csvText[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (char === "\n") {
      row.push(cell.trim());
      if (row.some(Boolean)) {
        rows.push(row);
      }
      row = [];
      cell = "";
    } else {
      cell += char;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some(Boolean)) {
      rows.push(row);
    }
  }

  return rows;
}

async function fetchGoogleDocExport(docId: string): Promise<NormalizedDoc> {
  const url = `https://docs.google.com/document/d/${encodeURIComponent(
    docId
  )}/export?format=txt`;

  const res = await fetch(url, { redirect: "follow" });
  const rawText = await res.text();

  if (!res.ok || isHtmlLoginRedirect(res, rawText)) {
    throw new Error(
      `Google Doc (${docId}) could not be exported. Make sure sharing is set to "Anyone with the link -> Viewer".`
    );
  }

  const content = stripBomAndNormalizeNewlines(rawText).trim();
  const title = extractTitleFromDisposition(
    res.headers.get("Content-Disposition"),
    "txt",
    `Google Doc (${docId.slice(0, 8)})`
  );

  return {
    id: docId,
    title,
    content,
  };
}

async function fetchGoogleSheetExport(entry: string): Promise<NormalizedSheet> {
  const [sheetId, gid] = entry.split(":").map((part) => part.trim());
  const url =
    `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/export?format=csv` +
    (gid ? `&gid=${encodeURIComponent(gid)}` : "");

  const res = await fetch(url, { redirect: "follow" });
  const rawCsv = await res.text();

  if (!res.ok || isHtmlLoginRedirect(res, rawCsv)) {
    throw new Error(
      `Google Sheet (${sheetId}) could not be exported. Make sure sharing is set to "Anyone with the link -> Viewer".`
    );
  }

  const normalizedCsv = stripBomAndNormalizeNewlines(rawCsv);
  const parsedRows = parseCsv(normalizedCsv);

  const title = extractTitleFromDisposition(
    res.headers.get("Content-Disposition"),
    "csv",
    `Google Sheet (${sheetId.slice(0, 8)})`
  );

  if (parsedRows.length === 0) {
    return { id: entry, title, tabs: [] };
  }

  const headers = parsedRows[0].map((header, idx) => header || `Column ${idx + 1}`);
  const rows = parsedRows.slice(1).map((cells) => {
    const record: Record<string, string> = {};
    headers.forEach((header, idx) => {
      const value = cells[idx] ?? "";
      if (value !== "") {
        record[header] = value;
      }
    });
    return record;
  });

  return {
    id: entry,
    title,
    tabs: [
      {
        name: gid ? `Tab ${gid}` : "Sheet",
        headers,
        rows: rows.filter((row) => Object.keys(row).length > 0),
      },
    ],
  };
}

/**
 * Fetches all configured link-shared ("Anyone with the link -> Viewer")
 * Google Docs & Sheets via Google's built-in export URLs and normalizes them
 * for Workers KV without requiring a Google Cloud API key.
 */
export async function syncGoogleWorkspace(env: Env): Promise<KnowledgeBase> {
  const docIds = parseIdList(env.GOOGLE_DOC_IDS ?? "");
  const sheetIds = parseIdList(env.GOOGLE_SHEET_IDS ?? "");

  const [docs, sheets] = await Promise.all([
    Promise.all(docIds.map((id) => fetchGoogleDocExport(id))),
    Promise.all(sheetIds.map((entry) => fetchGoogleSheetExport(entry))),
  ]);

  return {
    syncedAt: new Date().toISOString(),
    docs,
    sheets,
  };
}
