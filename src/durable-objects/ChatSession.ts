import { DurableObject } from "cloudflare:workers";
import {
  isResumeBotCommand,
  MAX_MESSAGE_LENGTH,
  processChatMessage,
  RateLimitError,
  type SessionStore,
} from "../services/chat-engine";
import {
  ATTACHMENT_ONLY_FALLBACK_REPLY,
  MESSENGER_ERROR_FALLBACK_REPLY,
  sendMessengerReply,
  sendTypingIndicator,
} from "../services/messenger-api";
import type { ChatMessage, ChatRole, Env, SessionMode } from "../types";

const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_MESSAGES = 20;
const HISTORY_FETCH_LIMIT = 12;
const HISTORY_MAX_STORED = 24;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HANDOFF_PAUSE_MS = 4 * 60 * 60 * 1000;

const DEBOUNCE_QUIET_MS = 2800;
const DEBOUNCE_MAX_WAIT_MS = 9000;
const MAX_PENDING_BURST = 10;
const STALE_LOCK_MS = 60 * 1000;
const SEEN_MIDS_TTL_MS = 24 * 60 * 60 * 1000;
const ATTACHMENT_CONTEXT_NOTE = "[User also sent an attachment I cannot view]";

interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds?: number;
}

type PendingMessageRow = {
  id: number;
  text: string;
  has_attachment: number;
  created_at: number;
};

interface MessengerEnqueuePayload {
  senderPsid?: string;
  mid?: string;
  text?: string;
  hasAttachment?: boolean;
  immediate?: boolean;
  timestamp?: number;
}

/**
 * SQLite-backed Durable Object storing temporary per-visitor chat history,
 * per-session rate-limit counters, Messenger message debouncing/coalescing,
 * webhook retry deduplication, and multiplexed alarm-based TTL cleanup.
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
      CREATE TABLE IF NOT EXISTS seen_mids (
        mid TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        text TEXT NOT NULL,
        has_attachment INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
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
      let mid: string | undefined;
      try {
        const body = (await request.json()) as {
          durationMs?: number;
          mid?: string;
        };
        if (
          typeof body.durationMs === "number" &&
          Number.isFinite(body.durationMs) &&
          body.durationMs > 0
        ) {
          durationMs = body.durationMs;
        }
        if (typeof body.mid === "string" && body.mid.trim()) {
          mid = body.mid.trim();
        }
      } catch {
        // Empty or invalid body uses default duration
      }

      const now = Date.now();
      this.pruneSeenMids(now);
      if (mid && !this.recordMid(mid, now)) {
        const currentMode = this.getMode();
        return Response.json({
          ok: true,
          mode: currentMode.mode,
          pausedUntil: currentMode.pausedUntil,
          duplicate: true,
        });
      }

      const pausedUntil = await this.pauseSession(durationMs, now);
      return Response.json({
        ok: true,
        mode: "human" as SessionMode,
        pausedUntil,
      });
    }

    if (request.method === "POST" && url.pathname === "/resume") {
      let mid: string | undefined;
      try {
        const body = (await request.json()) as { mid?: string };
        if (typeof body.mid === "string" && body.mid.trim()) {
          mid = body.mid.trim();
        }
      } catch {
        // Empty body is valid
      }

      const now = Date.now();
      this.pruneSeenMids(now);
      if (mid && !this.recordMid(mid, now)) {
        const currentMode = this.getMode();
        return Response.json({
          ok: true,
          mode: currentMode.mode,
          duplicate: true,
        });
      }

      this.setMeta("mode", "bot");
      this.setMeta("paused_until", "0");
      return Response.json({ ok: true, mode: "bot" as SessionMode });
    }

    if (request.method === "POST" && url.pathname === "/messenger/enqueue") {
      const body = (await request.json()) as MessengerEnqueuePayload;
      return this.handleMessengerEnqueue(body);
    }

    if (request.method === "DELETE" && url.pathname === "/clear") {
      this.clearAll();
      await this.ctx.storage.deleteAlarm();
      return Response.json({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.pruneSeenMids(now);

    if (this.isProcessingActive(now)) {
      await this.rescheduleAlarm(now);
      return;
    }

    if (this.getMeta("is_processing") === "1") {
      this.setMeta("is_processing", "0");
      this.setMeta("processing_started_at", "0");
    }

    const flushAt = this.getMetaNumber("flush_at");
    const ttlExpiresAt = this.getMetaNumber("ttl_expires_at");
    const hasPending = this.getPendingCount() > 0;

    // Legacy pre-upgrade guard: old TTL alarms had no flush_at / ttl_expires_at meta
    if (flushAt === 0 && ttlExpiresAt === 0 && !hasPending) {
      this.clearAll();
      await this.ctx.storage.deleteAlarm();
      return;
    }

    if (flushAt > 0 && flushAt <= now && hasPending) {
      await this.flushPending();
    }

    const afterNow = Date.now();
    const afterTtl = this.getMetaNumber("ttl_expires_at");
    if (
      afterTtl > 0 &&
      afterTtl <= afterNow &&
      this.getPendingCount() === 0 &&
      !this.isProcessingActive(afterNow)
    ) {
      this.clearAll();
      await this.ctx.storage.deleteAlarm();
      return;
    }

    await this.rescheduleAlarm(afterNow);
  }

  private async handleMessengerEnqueue(
    body: MessengerEnqueuePayload
  ): Promise<Response> {
    const senderPsid =
      typeof body.senderPsid === "string" ? body.senderPsid.trim() : "";
    if (!senderPsid) {
      return Response.json({ error: "senderPsid is required" }, { status: 400 });
    }

    const mid = typeof body.mid === "string" ? body.mid.trim() : "";
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const hasAttachment = Boolean(body.hasAttachment);
    const immediate = Boolean(body.immediate);
    const now = Date.now();
    const eventTimestamp =
      typeof body.timestamp === "number" ? body.timestamp : now;

    // Synchronous critical section (no awaits) so concurrent DO fetch calls
    // cannot race on seen_mids, wasEmpty, or pending_messages.
    this.pruneSeenMids(now);

    if (mid && !this.recordMid(mid, now)) {
      return Response.json({ ok: true, status: "duplicate" });
    }

    this.setMeta("messenger_psid", senderPsid);
    this.extendTtl(now + SESSION_TTL_MS);

    const modeData = this.getMode();
    if (modeData.mode === "human") {
      if (!text) {
        await this.rescheduleAlarm(now);
        return Response.json({ ok: true, status: "ignored" });
      }

      if (isResumeBotCommand(text)) {
        const result = await processChatMessage(
          this.env,
          {
            channel: "messenger",
            sessionId: senderPsid,
            message: text.slice(0, MAX_MESSAGE_LENGTH),
          },
          this.createDirectStore()
        );
        const pageAccessToken = this.env.META_PAGE_ACCESS_TOKEN?.trim();
        if (pageAccessToken && result.reply) {
          await sendMessengerReply(
            senderPsid,
            pageAccessToken,
            result.reply,
            result.quickReplies
          );
        }
        await this.rescheduleAlarm(Date.now());
        return Response.json({ ok: true, status: "resumed" });
      }

      await this.appendMessage(
        "user",
        text.slice(0, MAX_MESSAGE_LENGTH),
        eventTimestamp
      );
      return Response.json({ ok: true, status: "paused" });
    }

    if (!text && !hasAttachment) {
      await this.rescheduleAlarm(now);
      return Response.json({ ok: true, status: "ignored" });
    }

    const wasEmpty = this.getPendingCount() === 0;
    const processing = this.isProcessingActive(now);

    this.ctx.storage.sql.exec(
      "INSERT INTO pending_messages (text, has_attachment, created_at) VALUES (?, ?, ?)",
      text,
      hasAttachment ? 1 : 0,
      eventTimestamp
    );

    const pendingCount = this.getPendingCount();
    const shouldFlushNow = immediate || pendingCount >= MAX_PENDING_BURST;

    let firstPendingAt = this.getMetaNumber("first_pending_at");
    if (wasEmpty || firstPendingAt === 0) {
      firstPendingAt = now;
      this.setMeta("first_pending_at", String(firstPendingAt));
    }

    const flushAt = shouldFlushNow
      ? now
      : Math.min(now + DEBOUNCE_QUIET_MS, firstPendingAt + DEBOUNCE_MAX_WAIT_MS);
    this.setMeta("flush_at", String(flushAt));

    const shouldSendTyping = wasEmpty && !processing;
    if (shouldSendTyping) {
      this.setMeta("typing_sent", "1");
    }

    // Async section
    const pageAccessToken = this.env.META_PAGE_ACCESS_TOKEN?.trim();
    if (shouldSendTyping && pageAccessToken) {
      try {
        await sendTypingIndicator(senderPsid, pageAccessToken, "typing_on");
      } catch (err) {
        console.error("Failed to send Messenger typing indicator:", err);
      }
    }

    if (shouldFlushNow && !processing) {
      await this.flushPending();
      await this.rescheduleAlarm(Date.now());
      return Response.json({ ok: true, status: "flushed" });
    }

    await this.rescheduleAlarm(now);
    return Response.json({ ok: true, status: "buffered", flushAt });
  }

  private async flushPending(): Promise<void> {
    const now = Date.now();
    if (this.isProcessingActive(now)) {
      return;
    }

    const rows = this.ctx.storage.sql
      .exec<PendingMessageRow>(
        "SELECT id, text, has_attachment, created_at FROM pending_messages ORDER BY id ASC"
      )
      .toArray();
    this.ctx.storage.sql.exec("DELETE FROM pending_messages");
    this.setMeta("flush_at", "0");
    this.setMeta("first_pending_at", "0");

    const typingAlreadySent = this.getMeta("typing_sent") === "1";
    this.setMeta("typing_sent", "0");

    if (rows.length === 0) {
      this.setMeta("is_processing", "0");
      this.setMeta("processing_started_at", "0");
      return;
    }

    const psid = this.getMeta("messenger_psid");
    const pageAccessToken = this.env.META_PAGE_ACCESS_TOKEN?.trim();
    if (!psid || !pageAccessToken) {
      this.setMeta("is_processing", "0");
      this.setMeta("processing_started_at", "0");
      return;
    }

    this.setMeta("is_processing", "1");
    this.setMeta("processing_started_at", String(now));
    await this.rescheduleAlarm(now);

    try {
      const texts = rows.map((r) => r.text.trim()).filter(Boolean);
      const hasAttachment = rows.some((r) => r.has_attachment === 1);

      if (texts.length === 0 && hasAttachment) {
        await sendMessengerReply(
          psid,
          pageAccessToken,
          ATTACHMENT_ONLY_FALLBACK_REPLY
        );
        return;
      }

      if (texts.length === 0) {
        return;
      }

      let combinedMessage = texts.join("\n");
      if (hasAttachment) {
        const suffix = `\n${ATTACHMENT_CONTEXT_NOTE}`;
        const maxTextLen = Math.max(0, MAX_MESSAGE_LENGTH - suffix.length);
        combinedMessage = `${combinedMessage.slice(0, maxTextLen)}${suffix}`;
      } else {
        combinedMessage = combinedMessage.slice(0, MAX_MESSAGE_LENGTH);
      }

      if (!typingAlreadySent) {
        try {
          await sendTypingIndicator(psid, pageAccessToken, "typing_on");
        } catch (err) {
          console.error("Failed to send follow-up typing indicator:", err);
        }
      }

      const result = await processChatMessage(
        this.env,
        {
          channel: "messenger",
          sessionId: psid,
          message: combinedMessage,
        },
        this.createDirectStore()
      );

      if (!result.paused && result.reply) {
        await sendMessengerReply(
          psid,
          pageAccessToken,
          result.reply,
          result.quickReplies
        );
      }
    } catch (err) {
      if (err instanceof RateLimitError) {
        await sendMessengerReply(psid, pageAccessToken, err.message);
        return;
      }

      console.error("Messenger chat processing failed:", err);
      await sendMessengerReply(
        psid,
        pageAccessToken,
        MESSENGER_ERROR_FALLBACK_REPLY
      );
    } finally {
      this.setMeta("is_processing", "0");
      this.setMeta("processing_started_at", "0");
      await this.rescheduleAlarm(Date.now());
    }
  }

  private async pauseSession(durationMs: number, now: number): Promise<number> {
    const pausedUntil = now + durationMs;
    this.setMeta("mode", "human");
    this.setMeta("paused_until", String(pausedUntil));

    const pendingRows = this.ctx.storage.sql
      .exec<PendingMessageRow>(
        "SELECT id, text, has_attachment, created_at FROM pending_messages ORDER BY id ASC"
      )
      .toArray();
    this.ctx.storage.sql.exec("DELETE FROM pending_messages");
    this.setMeta("flush_at", "0");
    this.setMeta("first_pending_at", "0");
    this.setMeta("typing_sent", "0");

    const pendingTexts = pendingRows.map((r) => r.text.trim()).filter(Boolean);
    if (pendingTexts.length > 0) {
      const combined = pendingTexts.join("\n").slice(0, MAX_MESSAGE_LENGTH);
      this.insertMessageRow("user", combined, now);
    }

    this.extendTtl(now + Math.max(SESSION_TTL_MS, durationMs));
    await this.rescheduleAlarm(now);
    return pausedUntil;
  }

  private createDirectStore(): SessionStore {
    return {
      getMode: async () => this.getMode(),
      resume: async () => {
        this.setMeta("mode", "bot");
        this.setMeta("paused_until", "0");
      },
      pause: async (durationMs: number) => {
        await this.pauseSession(durationMs, Date.now());
      },
      checkAndIncrementRateLimit: async () => this.checkAndIncrementRateLimit(),
      appendMessage: async (role: ChatRole, content: string, timestamp: number) => {
        await this.appendMessage(role, content, timestamp);
      },
      getHistory: async () => this.getHistory(),
    };
  }

  private isProcessingActive(now: number): boolean {
    if (this.getMeta("is_processing") !== "1") {
      return false;
    }
    const startedAt = this.getMetaNumber("processing_started_at");
    return startedAt > 0 && now - startedAt < STALE_LOCK_MS;
  }

  private pruneSeenMids(now: number): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM seen_mids WHERE created_at < ?",
      now - SEEN_MIDS_TTL_MS
    );
  }

  private recordMid(mid: string, now: number): boolean {
    const existing = this.ctx.storage.sql
      .exec<{ mid: string }>("SELECT mid FROM seen_mids WHERE mid = ?", mid)
      .toArray();
    if (existing.length > 0) {
      return false;
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO seen_mids (mid, created_at) VALUES (?, ?)",
      mid,
      now
    );
    return true;
  }

  private getPendingCount(): number {
    const rows = this.ctx.storage.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM pending_messages")
      .toArray();
    return rows.length > 0 ? Number(rows[0].count) : 0;
  }

  private extendTtl(candidateTimestamp: number): void {
    const existing = this.getMetaNumber("ttl_expires_at");
    this.setMeta("ttl_expires_at", String(Math.max(existing, candidateTimestamp)));
  }

  private async rescheduleAlarm(now: number): Promise<void> {
    if (this.isProcessingActive(now)) {
      const startedAt = this.getMetaNumber("processing_started_at");
      await this.ctx.storage.setAlarm(Math.max(startedAt + STALE_LOCK_MS, now));
      return;
    }

    const candidates: number[] = [];
    const flushAt = this.getMetaNumber("flush_at");
    if (flushAt > 0 && this.getPendingCount() > 0) {
      candidates.push(Math.max(flushAt, now));
    }

    const ttlExpiresAt = this.getMetaNumber("ttl_expires_at");
    if (ttlExpiresAt > 0) {
      candidates.push(ttlExpiresAt);
    }

    if (candidates.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    await this.ctx.storage.setAlarm(Math.min(...candidates));
  }

  private getMeta(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
      .toArray();
    return rows.length > 0 ? rows[0].value : null;
  }

  private getMetaNumber(key: string): number {
    const raw = this.getMeta(key);
    const num = raw ? Number(raw) : 0;
    return Number.isFinite(num) ? num : 0;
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

  private insertMessageRow(
    role: ChatRole,
    content: string,
    timestamp: number
  ): void {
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
  }

  private async appendMessage(
    role: ChatRole,
    content: string,
    timestamp: number
  ): Promise<void> {
    this.insertMessageRow(role, content, timestamp);
    this.extendTtl(Date.now() + SESSION_TTL_MS);
    await this.rescheduleAlarm(Date.now());
  }

  private clearAll(): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM messages; DELETE FROM meta; DELETE FROM seen_mids; DELETE FROM pending_messages;"
    );
  }
}
