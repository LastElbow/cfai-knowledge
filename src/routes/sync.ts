import { syncGoogleWorkspace } from "../services/google-workspace";
import { saveKnowledgeBase } from "../services/knowledge";
import type { Env } from "../types";
import { corsHeaders } from "./chat";

/**
 * Protected manual sync endpoint (`POST /api/sync`) for refreshing KV
 * knowledge immediately without waiting for the Cron trigger.
 */
export async function handleSync(request: Request, env: Env): Promise<Response> {
  const headers = corsHeaders(request, env);
  const expectedSecret = env.SYNC_SECRET?.trim();

  if (!expectedSecret) {
    return Response.json(
      { error: "SYNC_SECRET is not configured on the server." },
      { status: 500, headers }
    );
  }

  const authHeader = request.headers.get("Authorization") ?? "";
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : "";

  if (!token || token !== expectedSecret) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers });
  }

  try {
    const kb = await syncGoogleWorkspace(env);
    await saveKnowledgeBase(env.KNOWLEDGE_KV, kb);

    return Response.json(
      {
        ok: true,
        syncedAt: kb.syncedAt,
        docsCount: kb.docs.length,
        sheetsCount: kb.sheets.length,
      },
      { headers }
    );
  } catch (err) {
    console.error("Manual sync failed:", err);
    return Response.json(
      {
        error: err instanceof Error ? err.message : "Knowledge sync failed.",
      },
      { status: 500, headers }
    );
  }
}
