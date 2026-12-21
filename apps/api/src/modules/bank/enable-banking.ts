// Enable Banking AIS client. Fields and claims follow https://enablebanking.com/docs/api/reference/ (see
// docs/design/bank-import.md, Phase B). The private key and the JWTs never reach logs or the database.
import { createPrivateKey, createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { ConfigError } from "../../config.ts";
import type { EbTransaction } from "../../../../../packages/domain/src/bank/enable-banking.ts";

export interface EnableBankingConfig {
  appId: string;
  privateKeyPem: string;
}

export interface EbAspsp {
  name: string;
  country: string;
  psu_types?: string[];
  maximum_consent_validity?: number;
  beta?: boolean;
}

export interface EbAccount {
  uid?: string | null;
  identification_hash: string;
  account_id?: { iban?: string | null } | null;
  name?: string | null;
  currency: string;
}

export interface EbSession {
  session_id: string;
  accounts: EbAccount[];
  aspsp: { name: string; country: string };
  access: { valid_until: string };
}

export interface EnableBankingApi {
  aspsps(country: string): Promise<EbAspsp[]>;
  startAuth(body: { access: { valid_until: string }; aspsp: { name: string; country: string }; state: string; redirect_url: string; psu_type: "personal" | "business" }): Promise<{ url: string }>;
  createSession(code: string): Promise<EbSession>;
  transactions(accountUid: string, q: { dateFrom: string; dateTo: string; continuationKey?: string }): Promise<{ transactions: EbTransaction[]; continuation_key?: string | null }>;
}

/** An error answer from Enable Banking: HTTP status plus its text ErrorCode when it sent one. */
export class EnableBankingError extends Error {
  constructor(
    public status: number,
    public code: string | null,
    message: string,
  ) {
    super(message);
  }
}

/** null when nothing is set. Half a config or a key that does not parse fails start-up instead of a later sync. */
export function enableBankingFromEnv(env: Record<string, string | undefined>): EnableBankingConfig | null {
  const appId = env.ENABLE_BANKING_APP_ID?.trim();
  const inline = env.ENABLE_BANKING_PRIVATE_KEY?.trim();
  const path = env.ENABLE_BANKING_PRIVATE_KEY_PATH?.trim();
  if (!appId && !inline && !path) return null;
  if (!appId) throw new ConfigError("ENABLE_BANKING_APP_ID is required when an Enable Banking key is set");
  if (!inline && !path) throw new ConfigError("ENABLE_BANKING_PRIVATE_KEY or ENABLE_BANKING_PRIVATE_KEY_PATH is required with ENABLE_BANKING_APP_ID");
  let privateKeyPem = inline;
  if (!privateKeyPem) {
    try {
      privateKeyPem = readFileSync(path!, "utf8").trim();
    } catch {
      throw new ConfigError("ENABLE_BANKING_PRIVATE_KEY_PATH cannot be read");
    }
  }
  try {
    const key = createPrivateKey(privateKeyPem);
    if (key.asymmetricKeyType !== "rsa") throw new Error("not RSA");
  } catch {
    throw new ConfigError("Enable Banking private key is not an RSA private key in PEM");
  }
  return { appId, privateKeyPem: privateKeyPem.endsWith("\n") ? privateKeyPem : privateKeyPem + "\n" };
}

/** Docs allow up to 86400 s; an hour is plenty for one request and limits a leaked token. */
const JWT_TTL_S = 3600;

export function signJwt(cfg: EnableBankingConfig, now: Date): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const iat = Math.floor(now.getTime() / 1000);
  const input = `${enc({ typ: "JWT", alg: "RS256", kid: cfg.appId })}.${enc({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat, exp: iat + JWT_TTL_S })}`;
  return `${input}.${createSign("RSA-SHA256").update(input).sign(cfg.privateKeyPem).toString("base64url")}`;
}

export const ENABLE_BANKING_URL = "https://api.enablebanking.com";

export function createEnableBankingClient(cfg: EnableBankingConfig, opts: { fetch?: typeof fetch; baseUrl?: string; now?: () => Date } = {}): EnableBankingApi {
  const f = opts.fetch ?? fetch;
  const base = opts.baseUrl ?? ENABLE_BANKING_URL;
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${signJwt(cfg, opts.now?.() ?? new Date())}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await f(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    const json = (await res.json().catch(() => null)) as any;
    if (!res.ok) {
      const code = typeof json?.error === "string" ? json.error : null;
      const msg = typeof json?.message === "string" ? json.message.slice(0, 300) : `HTTP ${res.status}`;
      throw new EnableBankingError(res.status, code, msg);
    }
    if (json === null) throw new EnableBankingError(res.status, null, "Response is not JSON");
    return json as T;
  }
  return {
    async aspsps(country) {
      return (await call<{ aspsps: EbAspsp[] }>("GET", `/aspsps?${new URLSearchParams({ country, service: "AIS" })}`)).aspsps ?? [];
    },
    startAuth: (body) => call("POST", "/auth", body),
    createSession: (code) => call("POST", "/sessions", { code }),
    transactions(uid, q) {
      const p = new URLSearchParams({ date_from: q.dateFrom, date_to: q.dateTo });
      if (q.continuationKey) p.set("continuation_key", q.continuationKey);
      p.set("transaction_status", "BOOK");
      return call("GET", `/accounts/${encodeURIComponent(uid)}/transactions?${p}`);
    },
  };
}
