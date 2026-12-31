import { join } from "node:path";
import { createHash } from "node:crypto";
import type { AppConfig } from "./context.ts";
import { openAiCompatibleProvider } from "../../../integrations/ai/openai-compatible.ts";

export class ConfigError extends Error {}

export const IOS_SHORTCUT_RE = /^https:\/\/www\.icloud\.com\/shortcuts\/[0-9a-f]{32}$/i;

/** Validates the environment at startup and fails loudly with the variable name, never its value. */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig & { databaseUrl: string; port: number } {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new ConfigError(`Missing required environment variable ${k}`);
    return v;
  };
  const databaseUrl = need("DATABASE_URL");
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) throw new ConfigError("DATABASE_URL must be a postgres:// URL");
  // INOUT_PUBLIC_ORIGIN wins over PUBLIC_ORIGIN: on Coolify PUBLIC_ORIGIN is the generated service URL, which is
  // http when TLS ends in front of Coolify (Cloudflare tunnel or proxy), while browsers use the https address.
  const originVar = env.INOUT_PUBLIC_ORIGIN ? "INOUT_PUBLIC_ORIGIN" : "PUBLIC_ORIGIN";
  const raw = need(originVar).trim().replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`${originVar} must be a URL`);
  }
  if (u.pathname !== "/" || u.search || u.hash) throw new ConfigError(`${originVar} must be an origin without a path, got ${u.origin}${u.pathname}`);
  const publicOrigin = u.origin;
  const prod = env.NODE_ENV === "production";
  // http is allowed (owner decision); the warning keeps the trade-off visible in the logs.
  if (prod && u.protocol !== "https:") {
    console.warn(JSON.stringify({ level: "warn", msg: `serving over plain http (${u.origin}); login and session are not encrypted` }));
  }
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("PORT is invalid");
  const ksef = (env.KSEF_ENV ?? "test") as AppConfig["ksefEnvironment"];
  if (!["test", "demo", "prod"].includes(ksef)) throw new ConfigError("KSEF_ENV must be test, demo or prod");
  if (ksef === "prod" && env.KSEF_ALLOW_PRODUCTION !== "true") throw new ConfigError("KSEF_ENV=prod requires KSEF_ALLOW_PRODUCTION=true");

  const pinName = `KSEF_UPO_SIGNER_SHA256_${ksef.toUpperCase()}`;
  const ksefUpoSignerSha256 = env[pinName]?.trim().toLowerCase() || undefined;
  if (ksefUpoSignerSha256 && !/^[a-f0-9]{64}$/.test(ksefUpoSignerSha256)) throw new ConfigError(`${pinName} must be 64 hex digits`);

  let ai: AppConfig["ai"] = null;
  let aiServer: AppConfig["aiServer"] = null;
  if (env.AI_PROVIDER) {
    if (env.AI_PROVIDER !== "openai-compatible") throw new ConfigError("AI_PROVIDER must be openai-compatible or empty");
    ai = {
      provider: openAiCompatibleProvider({ baseUrl: need("AI_BASE_URL"), apiKey: need("AI_API_KEY"), model: need("AI_MODEL") }),
      monthlyLimit: Number(env.AI_MONTHLY_REQUEST_LIMIT ?? 50),
      timeoutMs: Number(env.AI_TIMEOUT_MS ?? 15000),
    };
    aiServer = { baseUrl: need("AI_BASE_URL"), model: need("AI_MODEL") };
  }
  const rawSecret = env.INOUT_SECRET_KEY ?? "";
  if (rawSecret && rawSecret.length < 32) throw new ConfigError("INOUT_SECRET_KEY must be at least 32 characters");
  const secretKey = rawSecret ? createHash("sha256").update(rawSecret).digest() : null;
  const iosShortcutUrl = env.IOS_SHORTCUT_URL?.trim() || null;
  if (iosShortcutUrl && !IOS_SHORTCUT_RE.test(iosShortcutUrl)) {
    throw new ConfigError("IOS_SHORTCUT_URL must be an https://www.icloud.com/shortcuts/<id> link");
  }
  return {
    databaseUrl,
    port,
    publicOrigin,
    sessionTtlHours: Number(env.SESSION_TTL_HOURS ?? 24 * 14),
    trustProxy: env.TRUST_PROXY === "true",
    staticDir: env.STATIC_DIR ?? join(import.meta.dir, "..", "..", "..", "dist", "web"),
    ai,
    ksefEnvironment: ksef,
    ksefUpoSignerSha256,
    allowKsefProduction: env.KSEF_ALLOW_PRODUCTION === "true",
    iosShortcutUrl,
    aiServer,
    secretKey,
  };
}
