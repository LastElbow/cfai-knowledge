export type ChatRole = "user" | "assistant";

export type ChatChannel = "web" | "messenger";

export type SessionMode = "bot" | "human";

export interface ChatMessage {
  role: ChatRole;
  content: string;
  timestamp: number;
}

export interface ChatInput {
  channel: ChatChannel;
  sessionId: string;
  message: string;
}

export interface ChatResponse {
  sessionId: string;
  reply: string;
  quickReplies?: string[];
  timestamp: number;
  handoff?: boolean;
  paused?: boolean;
}

export interface NormalizedDoc {
  id: string;
  title: string;
  content: string;
}

export interface NormalizedSheet {
  id: string;
  title: string;
  tabs: Array<{
    name: string;
    headers: string[];
    rows: Array<Record<string, string>>;
  }>;
}

export interface KnowledgeBase {
  syncedAt: string;
  docs: NormalizedDoc[];
  sheets: NormalizedSheet[];
}

export interface PublicConfig {
  companyName: string;
  turnstileEnabled: boolean;
  turnstileSiteKey: string;
}

export interface Env {
  ASSETS: Fetcher;
  AI: Ai;
  KNOWLEDGE_KV: KVNamespace;
  CHAT_SESSION: DurableObjectNamespace;

  // Public vars from wrangler.toml
  AI_MODEL: string;
  GOOGLE_DOC_IDS: string;
  GOOGLE_SHEET_IDS: string;
  TURNSTILE_ENABLED?: string;
  TURNSTILE_SITE_KEY: string;
  COMPANY_NAME: string;
  ALLOWED_ORIGINS: string;
  HANDOFF_PAUSE_MINUTES?: string;

  // Secrets from .dev.vars / wrangler secret put
  TURNSTILE_SECRET_KEY?: string;
  GOOGLE_API_KEY?: string;
  SYNC_SECRET?: string;
  META_VERIFY_TOKEN?: string;
  META_PAGE_ACCESS_TOKEN?: string;
  META_APP_SECRET?: string;
  HANDOFF_WEBHOOK_URL?: string;
}
