import { ChatSession } from "./durable-objects/ChatSession";
import { corsHeaders, handleChat, handleConfig } from "./routes/chat";
import {
  handleMessengerVerify,
  handleMessengerWebhook,
} from "./routes/messenger";
import { handleSync } from "./routes/sync";
import { syncGoogleWorkspace } from "./services/google-workspace";
import { saveKnowledgeBase } from "./services/knowledge";
import type { Env } from "./types";

export { ChatSession };

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request, env),
      });
    }

    if (request.method === "GET" && url.pathname === "/api/health") {
      return Response.json(
        { ok: true, timestamp: new Date().toISOString() },
        { headers: corsHeaders(request, env) }
      );
    }

    if (request.method === "GET" && url.pathname === "/api/config") {
      return handleConfig(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/chat") {
      return handleChat(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/sync") {
      return handleSync(request, env);
    }

    if (request.method === "GET" && url.pathname === "/api/webhook/messenger") {
      return handleMessengerVerify(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/webhook/messenger") {
      return handleMessengerWebhook(request, env, ctx);
    }

    if (url.pathname.startsWith("/api/")) {
      return Response.json(
        { error: "API route not found." },
        { status: 404, headers: corsHeaders(request, env) }
      );
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      (async () => {
        try {
          const kb = await syncGoogleWorkspace(env);
          await saveKnowledgeBase(env.KNOWLEDGE_KV, kb);
          console.log(
            `Scheduled knowledge sync complete: ${kb.docs.length} docs, ${kb.sheets.length} sheets`
          );
        } catch (err) {
          console.error("Scheduled knowledge sync failed:", err);
        }
      })()
    );
  },
} satisfies ExportedHandler<Env>;
