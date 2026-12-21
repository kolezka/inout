import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Db } from "../../db.ts";
import type { AppConfig, Deps } from "../../context.ts";
import { openAiCompatibleProvider } from "../../../../../integrations/ai/openai-compatible.ts";

export const DEFAULT_AI_LIMIT = 50;
export const DEFAULT_AI_TIMEOUT_MS = 15000;
export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_INVOICE_TEST_MARKING = true;

export type AiMode = "server" | "custom" | "off";

export interface StoredSettings {
  aiMode: AiMode | null;
  aiBaseUrl: string | null;
  aiModel: string | null;
  aiKeyEnc: Uint8Array | null;
  aiKeyHint: string | null;
  aiMonthlyLimit: number | null;
  aiTimeoutMs: number | null;
  sessionTtlHours: number | null;
  assistantRetentionDays: number | null;
  iosShortcutUrl: string | null;
  invoiceTestMarking: boolean | null;
  updatedAt: Date | null;
}

export type AiRuntime = NonNullable<AppConfig["ai"]>;

export interface Effective {
  aiMode: AiMode;
  ai: AiRuntime | null;
  sessionTtlHours: number;
  assistantRetentionDays: number;
  iosShortcutUrl: string | null;
  invoiceTestMarking: boolean;
}

const EMPTY: StoredSettings = {
  aiMode: null,
  aiBaseUrl: null,
  aiModel: null,
  aiKeyEnc: null,
  aiKeyHint: null,
  aiMonthlyLimit: null,
  aiTimeoutMs: null,
  sessionTtlHours: null,
  assistantRetentionDays: null,
  iosShortcutUrl: null,
  invoiceTestMarking: null,
  updatedAt: null,
};

export async function readStored(db: Db): Promise<StoredSettings> {
  const [r] = await db`select * from app_settings where id = 1`;
  if (!r) return EMPTY;
  return {
    aiMode: r.ai_mode,
    aiBaseUrl: r.ai_base_url,
    aiModel: r.ai_model,
    aiKeyEnc: r.ai_api_key_enc,
    aiKeyHint: r.ai_api_key_hint,
    aiMonthlyLimit: r.ai_monthly_limit,
    aiTimeoutMs: r.ai_timeout_ms,
    sessionTtlHours: r.session_ttl_hours,
    assistantRetentionDays: r.assistant_retention_days,
    iosShortcutUrl: r.ios_shortcut_url,
    invoiceTestMarking: r.invoice_test_marking,
    updatedAt: r.updated_at,
  };
}

/** AES-256-GCM; stored as iv (12) | tag (16) | ciphertext. */
export function sealSecret(key: Buffer, plain: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function openSecret(key: Buffer, sealed: Uint8Array): string {
  const b = Buffer.from(sealed);
  const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
}

/**
 * Server config is the default; a stored value wins. A custom AI connection uses only the stored key,
 * never the server's, so changing the address cannot send the server key to another host.
 */
export function resolve(deps: Pick<Deps, "config" | "aiFactory">, s: StoredSettings): Effective {
  const cfg = deps.config;
  const mode: AiMode = s.aiMode ?? (cfg.ai ? "server" : "off");
  let ai: AiRuntime | null = null;
  const monthlyLimit = s.aiMonthlyLimit ?? cfg.ai?.monthlyLimit ?? DEFAULT_AI_LIMIT;
  const timeoutMs = s.aiTimeoutMs ?? cfg.ai?.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
  if (mode === "server" && cfg.ai) {
    ai = { provider: cfg.ai.provider, monthlyLimit, timeoutMs };
  } else if (mode === "custom" && s.aiBaseUrl && s.aiModel) {
    let apiKey = "";
    if (s.aiKeyEnc) {
      // A key sealed with another INOUT_SECRET_KEY cannot be used; the connection stays off until re-entered.
      if (!cfg.secretKey) return { ...base(cfg, s), aiMode: mode, ai: null };
      try {
        apiKey = openSecret(cfg.secretKey, s.aiKeyEnc);
      } catch {
        return { ...base(cfg, s), aiMode: mode, ai: null };
      }
    }
    const make = deps.aiFactory ?? openAiCompatibleProvider;
    ai = { provider: make({ baseUrl: s.aiBaseUrl, apiKey, model: s.aiModel }), monthlyLimit, timeoutMs };
  }
  return { ...base(cfg, s), aiMode: mode, ai };
}

function base(cfg: AppConfig, s: StoredSettings) {
  return {
    sessionTtlHours: s.sessionTtlHours ?? cfg.sessionTtlHours,
    assistantRetentionDays: s.assistantRetentionDays ?? DEFAULT_RETENTION_DAYS,
    iosShortcutUrl: s.iosShortcutUrl ?? cfg.iosShortcutUrl ?? null,
    invoiceTestMarking: s.invoiceTestMarking ?? DEFAULT_INVOICE_TEST_MARKING,
  };
}

/** One small query per call, so a change in Settings applies to the next request without a restart. */
export async function effective(deps: Deps): Promise<Effective> {
  return resolve(deps, await readStored(deps.db));
}

/** True when a stored key exists but cannot be decrypted with the current INOUT_SECRET_KEY. */
export function keyUnreadable(cfg: AppConfig, s: StoredSettings): boolean {
  if (!s.aiKeyEnc) return false;
  if (!cfg.secretKey) return true;
  try {
    openSecret(cfg.secretKey, s.aiKeyEnc);
    return false;
  } catch {
    return true;
  }
}
