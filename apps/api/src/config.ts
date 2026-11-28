import { join } from "node:path";
import type { AppConfig } from "./context.ts";
import { openAiCompatibleProvider } from "../../../integrations/ai/openai-compatible.ts";

export class ConfigError extends Error {}

/** Validates the environment at startup and fails loudly with the variable name, never its value. */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig & { databaseUrl: string; port: number } {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new ConfigError(`Missing required environment variable ${k}`);
    return v;
  };
  const databaseUrl = need("DATABASE_URL");
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) throw new ConfigError("DATABASE_URL must be a postgres:// URL");
  const publicOrigin = need("PUBLIC_ORIGIN").replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(publicOrigin);
  } catch {
    throw new ConfigError("PUBLIC_ORIGIN must be a URL");
  }
  const prod = env.NODE_ENV === "production";
  if (prod && u.protocol !== "https:") throw new ConfigError("PUBLIC_ORIGIN must use https in production");
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("PORT is invalid");
  const ksef = (env.KSEF_ENV ?? "test") as AppConfig["ksefEnvironment"];
  if (!["test", "demo", "prod"].includes(ksef)) throw new ConfigError("KSEF_ENV must be test, demo or prod");
  if (ksef === "prod" && env.KSEF_ALLOW_PRODUCTION !== "true") throw new ConfigError("KSEF_ENV=prod requires KSEF_ALLOW_PRODUCTION=true");

  let ai: AppConfig["ai"] = null;
  if (env.AI_PROVIDER) {
    if (env.AI_PROVIDER !== "openai-compatible") throw new ConfigError("AI_PROVIDER must be openai-compatible or empty");
    ai = {
      provider: openAiCompatibleProvider({ baseUrl: need("AI_BASE_URL"), apiKey: need("AI_API_KEY"), model: need("AI_MODEL") }),
      monthlyLimit: Number(env.AI_MONTHLY_REQUEST_LIMIT ?? 50),
      timeoutMs: Number(env.AI_TIMEOUT_MS ?? 15000),
    };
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
  };
}
