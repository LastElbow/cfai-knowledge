import { DurableObject } from "cloudflare:workers";
import type { ChatMessage, ChatRole, Env, SessionMode } from "../types";

const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_MESSAGES = 20;
const HISTORY_FETCH_LIMIT = 12;
const HISTORY_MAX_STORED = 24;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HANDOFF_PAUSE_MS = 4 * 60 * 60 * 1000;

interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds?: number;
}

/**
 * SQLite-backed Durable Object storing temporary per-visitor chat history,
 * per-session rate-limit counters, and an alarm-based 24-hour TTL cleanup.
 */
export class ChatSession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/rate-limit") {
      return Response.json(this.checkAndIncrementRateLimit());
    }

    if (request.method === "GET" && url.pathname === "/history") {
      return Response.json({ messages: this.getHistory() });
    }

    if (request.method === "POST" && url.pathname === "/append") {
      const body = (await request.json()) as {
        role?: ChatRole;
        content?: string;
        timestamp?: number;
      };

      if (
        (body.role !== "user" && body.role !== "assistant") ||
        typeof body.content !== "string" ||
        !body.content.trim()
      ) {
        return Response.json({ error: "Invalid message payload" }, { status: 400 });
      }

      const timestamp = typeof body.timestamp === "number" ? body.timestamp : Date.now();
      await this.appendMessage(body.role, body.content, timestamp);
      return Response.json({ ok: true });
    }

    if (request.method === "GET" && url.pathname === "/mode") {
      return Response.json(this.getMode());
    }

    if (request.method === "POST" && url.pathname === "/pause") {
      let durationMs = DEFAULT_HANDOFF_PAUSE_MS;
      try {
        const body = (await request.json()) as { durationMs?: number };
        if (
          typeof body.durationMs === "number" &&
          Number.isFinite(body.durationMs) &&
          body.durationMs > 0
        ) {
          durationMs = body.durationMs;
        }
      } catch {
        // Empty or invalid body uses default duration
      }

      const pausedUntil = Date.now() + durationMs;
      this.setMeta("mode", "human");
      this.setMeta("paused_until", String(pausedUntil));
      await this.ctx.storage.setAlarm(
        Date.now() + Math.max(SESSION_TTL_MS, durationMs)
      );

      return Response.json({
        ok: true,
        mode: "human" as SessionMode,
        pausedUntil,
      });
    }

    if (request.method === "POST" && url.pathname === "/resume") {
      this.setMeta("mode", "bot");
      this.setMeta("paused_until", "0");
      return Response.json({ ok: true, mode: "bot" as SessionMode });
    }

    if (request.method === "DELETE" && url.pathname === "/clear") {
      this.clearAll();
      return Response.json({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  }

  async alarm(): Promise<void> {
    this.clearAll();
  }

  private getMeta(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
      .toArray();
    return rows.length > 0 ? rows[0].value : null;
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value
    );
  }

  private getMode(): { mode: SessionMode; pausedUntil: number | null } {
    const mode = this.getMeta("mode");
    if (mode !== "human") {
      return { mode: "bot", pausedUntil: null };
    }

    const rawPausedUntil = this.getMeta("paused_until");
    const pausedUntil = rawPausedUntil ? Number(rawPausedUntil) : 0;

    if (!pausedUntil || Number.isNaN(pausedUntil) || Date.now() >= pausedUntil) {
      this.setMeta("mode", "bot");
      this.setMeta("paused_until", "0");
      return { mode: "bot", pausedUntil: null };
    }

    return { mode: "human", pausedUntil };
  }

  private checkAndIncrementRateLimit(): RateLimitResult {
    const now = Date.now();
    const rawStart = this.getMeta("rate_window_start");
    const rawCount = this.getMeta("rate_count");

    const windowStart = rawStart ? Number(rawStart) : 0;
    const count = rawCount ? Number(rawCount) : 0;

    if (!windowStart || now - windowStart >= RATE_LIMIT_WINDOW_MS) {
      this.setMeta("rate_window_start", String(now));
      this.setMeta("rate_count", "1");
      return { allowed: true };
    }

    if (count >= RATE_LIMIT_MAX_MESSAGES) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000)
      );
      return { allowed: false, retryAfterSeconds };
    }

    this.setMeta("rate_count", String(count + 1));
    return { allowed: true };
  }

  private getHistory(): ChatMessage[] {
    const rows = this.ctx.storage.sql
      .exec<{ role: ChatRole; content: string; timestamp: number }>(
        "SELECT role, content, timestamp FROM messages ORDER BY id DESC LIMIT ?",
        HISTORY_FETCH_LIMIT
      )
      .toArray();

    return rows.reverse();
  }

  private async appendMessage(
    role: ChatRole,
    content: string,
    timestamp: number
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO messages (role, content, timestamp) VALUES (?, ?, ?)",
      role,
      content,
      timestamp
    );

    this.ctx.storage.sql.exec(
      "DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY id DESC LIMIT ?)",
      HISTORY_MAX_STORED
    );

    await this.ctx.storage.setAlarm(Date.now() + SESSION_TTL_MS);
  }

  private clearAll(): void {
    this.ctx.storage.sql.exec("DELETE FROM messages; DELETE FROM meta;");
  }
}
