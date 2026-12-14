import { processChatMessage, RateLimitError } from "../services/chat-engine";
import { verifyTurnstileToken } from "../services/turnstile";
import type { Env, PublicConfig } from "../types";

const MAX_MESSAGE_LENGTH = 1000;
const MAX_SESSION_ID_LENGTH = 128;

export function corsHeaders(request: Request, env: Env): Record<string, string> {
  const configured = (env.ALLOWED_ORIGINS || "*").trim();
  const requestOrigin = request.headers.get("Origin") ?? "";

  let allowOrigin = "*";
  if (configured !== "*") {
    const allowedList = configured
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean);
    allowOrigin = allowedList.includes(requestOrigin)
      ? requestOrigin
      : (allowedList[0] ?? "null");
  }

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    Vary: "Origin",
  };
}

function isTurnstileEnabled(env: Env): boolean {
  return (env.TURNSTILE_ENABLED ?? "").trim().toLowerCase() === "true";
}

export function handleConfig(request: Request, env: Env): Response {
  const turnstileEnabled = isTurnstileEnabled(env);
  const payload: PublicConfig = {
    companyName: env.COMPANY_NAME || "Sunrise Homes Realty",
    turnstileEnabled,
    turnstileSiteKey: turnstileEnabled ? env.TURNSTILE_SITE_KEY || "" : "",
  };

  return Response.json(payload, {
    headers: corsHeaders(request, env),
  });
}

export async function handleChat(request: Request, env: Env): Promise<Response> {
  const headers = corsHeaders(request, env);

  let body: {
    sessionId?: unknown;
    message?: unknown;
    turnstileToken?: unknown;
  };

  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: "Invalid JSON request body." },
      { status: 400, headers }
    );
  }

  const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const turnstileToken =
    typeof body.turnstileToken === "string" ? body.turnstileToken.trim() : "";

  if (!sessionId || sessionId.length > MAX_SESSION_ID_LENGTH) {
    return Response.json(
      { error: "A valid sessionId is required." },
      { status: 400, headers }
    );
  }

  if (!message) {
    return Response.json(
      { error: "Please enter a message." },
      { status: 400, headers }
    );
  }

  if (message.length > MAX_MESSAGE_LENGTH) {
    return Response.json(
      { error: `Message must be ${MAX_MESSAGE_LENGTH} characters or fewer.` },
      { status: 400, headers }
    );
  }

  if (isTurnstileEnabled(env)) {
    if (!turnstileToken) {
      return Response.json(
        { error: "Please complete the human verification check." },
        { status: 400, headers }
      );
    }

    const secretKey = env.TURNSTILE_SECRET_KEY?.trim();
    if (!secretKey) {
      return Response.json(
        { error: "Turnstile verification is not configured on the server." },
        { status: 500, headers }
      );
    }

    const verification = await verifyTurnstileToken(
      turnstileToken,
      secretKey,
      request.headers.get("CF-Connecting-IP")
    );

    if (!verification.success) {
      return Response.json(
        {
          error: "Verification failed. Please refresh the check and try again.",
          codes: verification.errorCodes,
        },
        { status: 403, headers }
      );
    }
  }

  try {
    const result = await processChatMessage(env, {
      channel: "web",
      sessionId,
      message,
    });
    return Response.json(result, { headers });
  } catch (err) {
    if (err instanceof RateLimitError) {
      return Response.json(
        { error: err.message, retryAfterSeconds: err.retryAfterSeconds },
        {
          status: 429,
          headers: {
            ...headers,
            "Retry-After": String(err.retryAfterSeconds),
          },
        }
      );
    }

    console.error("Chat error:", err);
    return Response.json(
      { error: "Something went wrong while generating a reply." },
      { status: 500, headers }
    );
  }
}
