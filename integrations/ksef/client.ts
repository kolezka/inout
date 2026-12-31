// KSeF API 2.0 client (TEST/DEMO/PROD). Bun built-ins + node:crypto only.
import type { KeyObject } from "node:crypto";
import { buildAuthTokenRequestXml, prepareSigningKey, signEnveloped, type AuthContextIdentifier } from "./xades.ts";
import { encryptInvoice, generateSessionKey, rsaOaepSha256Encrypt, type SessionKey } from "./crypto.ts";

export type KsefEnvironment = "test" | "demo" | "prod";

export const KSEF_BASE_URLS: Readonly<Record<KsefEnvironment, string>> = Object.freeze({
  test: "https://api-test.ksef.mf.gov.pl/v2",
  demo: "https://api-demo.ksef.mf.gov.pl/v2",
  prod: "https://api.ksef.mf.gov.pl/v2",
});

export const FA3_FORM_CODE = { systemCode: "FA (3)", schemaVersion: "1-0E", value: "FA" } as const;

// ---------- errors ----------
/**
 * kind:
 * - network:  request never got an HTTP response (DNS, TCP reset, TLS). For a send this is AMBIGUOUS.
 * - timeout:  our deadline fired before a response. AMBIGUOUS for non-idempotent calls.
 * - rejected: 4xx (except 401/403/429) business/validation rejection. DEFINITE: the server did not accept it.
 * - unauthorized: 401/403. DEFINITE.
 * - rate_limited: 429. DEFINITE not-accepted; retry after `retryAfterSec`.
 * - server: 5xx. AMBIGUOUS: the server may or may not have processed the request.
 * - protocol: response arrived but was not what the API contract promises.
 */
export type KsefErrorKind = "network" | "timeout" | "rejected" | "unauthorized" | "rate_limited" | "server" | "protocol";

export class KsefError extends Error {
  readonly kind: KsefErrorKind;
  readonly status?: number;
  readonly body?: unknown;
  readonly exceptionCodes: number[];
  readonly retryAfterSec?: number;
  readonly operation: string;
  constructor(args: {
    kind: KsefErrorKind;
    operation: string;
    message: string;
    status?: number;
    body?: unknown;
    retryAfterSec?: number;
    cause?: unknown;
  }) {
    super(args.message, { cause: args.cause });
    this.name = "KsefError";
    this.kind = args.kind;
    this.operation = args.operation;
    this.status = args.status;
    this.body = args.body;
    this.retryAfterSec = args.retryAfterSec;
    this.exceptionCodes = extractExceptionCodes(args.body);
  }
  /** True when the request may have been processed server-side: reconcile before retrying a send. */
  get ambiguous(): boolean {
    return this.kind === "network" || this.kind === "timeout" || this.kind === "server";
  }
  /** True when the server definitely did not accept the request. */
  get definiteRejection(): boolean {
    return this.kind === "rejected" || this.kind === "unauthorized" || this.kind === "rate_limited";
  }
}

function extractExceptionCodes(body: unknown): number[] {
  const b = body as any;
  const details = b?.exception?.exceptionDetailList;
  if (Array.isArray(details)) return details.map((d: any) => Number(d?.exceptionCode)).filter(Number.isFinite);
  if (Array.isArray(b?.errors)) return b.errors.map((e: any) => Number(e?.code)).filter(Number.isFinite);
  return [];
}

export function classifyHttpStatus(status: number): KsefErrorKind | null {
  if (status >= 200 && status < 300) return null;
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 429) return "rate_limited";
  if (status >= 400 && status < 500) return "rejected";
  if (status >= 500) return "server";
  return "protocol";
}

export function classifyFetchFailure(err: unknown): KsefErrorKind {
  const name = (err as any)?.name;
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  return "network";
}

// ---------- types ----------
export interface TokenInfo {
  token: string;
  validUntil: string;
}
export interface AuthChallenge {
  challenge: string;
  timestamp: string;
  timestampMs: number;
  clientIp: string;
}
export interface AuthInit {
  referenceNumber: string;
  authenticationToken: TokenInfo;
}
export interface StatusInfo {
  code: number;
  description: string;
  details?: string[];
  extensions?: Record<string, string>;
}
export interface AuthStatus {
  startDate: string;
  authenticationMethod?: string;
  authenticationMethodInfo?: unknown;
  status: StatusInfo;
  isTokenRedeemed?: boolean;
}
export interface AuthTokens {
  accessToken: TokenInfo;
  refreshToken: TokenInfo;
}
export interface PublicKeyCertificate {
  certificate: string;
  certificateId?: string;
  publicKeyId?: string;
  validFrom: string;
  validTo: string;
  usage: Array<"KsefTokenEncryption" | "SymmetricKeyEncryption" | string>;
}
export interface OnlineSession {
  referenceNumber: string;
  validUntil: string;
  /** Keep in memory only; needed to encrypt every invoice in the session. */
  sessionKey: SessionKey;
}
export interface SendInvoiceResult {
  invoiceReferenceNumber: string;
  invoiceHashB64: string;
}
export interface InvoiceStatus {
  ordinalNumber: number;
  invoiceNumber?: string;
  ksefNumber?: string;
  referenceNumber: string;
  invoiceHash: string;
  acquisitionDate?: string;
  invoicingDate: string;
  permanentStorageDate?: string;
  upoDownloadUrl?: string;
  upoDownloadUrlExpirationDate?: string;
  invoicingMode?: string;
  status: StatusInfo;
}
export interface UpoPage {
  referenceNumber: string;
  downloadUrl: string;
  downloadUrlExpirationDate: string;
}
export interface SessionStatus {
  status: StatusInfo;
  dateCreated: string;
  dateUpdated: string;
  validUntil?: string;
  upo?: { pages: UpoPage[] };
  invoiceCount?: number;
  successfulInvoiceCount?: number;
  failedInvoiceCount?: number;
}

/** Invoice status codes: 100/150 in progress, 200 success (KSeF number assigned), >=400 terminal failure. */
export function isInvoiceStatusTerminal(code: number): boolean {
  return code !== 100 && code !== 150;
}

export interface KsefClientOptions {
  environment: KsefEnvironment;
  /** If supplied, must match the official endpoint of the selected environment. */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Required for environment "prod". */
  allowProduction?: boolean;
  timeoutMs?: number;
}

export interface KsefClient {
  readonly baseUrl: string;
  readonly environment: KsefEnvironment;
  authChallenge(): Promise<AuthChallenge>;
  /** Builds AuthTokenRequest for the challenge, signs it (XAdES-BES) and submits it. Returns the auth operation. */
  authenticateXades(certPem: string, keyPem: string | KeyObject, nip: string, opts?: { passphrase?: string; verifyCertificateChain?: boolean; subjectIdentifierType?: "certificateSubject" | "certificateFingerprint" }): Promise<AuthInit>;
  submitXadesSignedXml(signedXml: string, opts?: { verifyCertificateChain?: boolean }): Promise<AuthInit>;
  authenticateWithKsefToken(ksefToken: string, nip: string): Promise<AuthInit>;
  getAuthStatus(auth: AuthInit): Promise<AuthStatus>;
  /** Polls auth status until terminal; throws KsefError(kind "rejected") on failure codes. */
  waitForAuth(auth: AuthInit, opts?: { intervalMs?: number; timeoutMs?: number }): Promise<AuthStatus>;
  redeemToken(auth: AuthInit): Promise<AuthTokens>;
  refreshAccessToken(refreshToken: string): Promise<TokenInfo>;
  getPublicKeys(): Promise<PublicKeyCertificate[]>;
  openOnlineSession(accessToken: string, opts?: { formCode?: { systemCode: string; schemaVersion: string; value: string }; publicKeys?: PublicKeyCertificate[] }): Promise<OnlineSession>;
  sendInvoice(accessToken: string, session: OnlineSession, xml: string | Uint8Array, offlineMode?: boolean): Promise<SendInvoiceResult>;
  getInvoiceStatus(accessToken: string, sessionRef: string, invoiceRef: string): Promise<InvoiceStatus>;
  waitForInvoice(accessToken: string, sessionRef: string, invoiceRef: string, opts?: { intervalMs?: number; timeoutMs?: number }): Promise<InvoiceStatus>;
  listSessionInvoices(accessToken: string, sessionRef: string): Promise<InvoiceStatus[]>;
  closeSession(accessToken: string, sessionRef: string): Promise<void>;
  getSessionStatus(accessToken: string, sessionRef: string): Promise<SessionStatus>;
  /** UPO of one invoice by KSeF number (XML text). */
  getUpo(accessToken: string, sessionRef: string, ksefNumber: string): Promise<string>;
  getUpoByInvoiceRef(accessToken: string, sessionRef: string, invoiceRef: string): Promise<string>;
  getSessionUpo(accessToken: string, sessionRef: string, upoRef: string): Promise<string>;
  /** Metadata query; used for reconciliation after an ambiguous send (find by date range then match invoiceHash). */
  queryInvoiceMetadata(accessToken: string, body: unknown, opts?: { pageOffset?: number; pageSize?: number }): Promise<any>;
  /**
   * After an ambiguous sendInvoice failure: look the invoice up in the session by its SHA-256 hash.
   * Returns the session invoice entry (with status / ksefNumber) or null if the session has no such invoice,
   * in which case resending is safe (a resend of an accepted invoice is rejected as 440 duplicate anyway).
   */
  findSessionInvoiceByHash(accessToken: string, sessionRef: string, invoiceHashB64: string): Promise<InvoiceStatus | null>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createKsefClient(options: KsefClientOptions): KsefClient {
  const environment = options.environment;
  if (typeof environment !== "string" || !Object.hasOwn(KSEF_BASE_URLS, environment)) throw new Error("Unknown KSeF environment");
  const baseUrl = KSEF_BASE_URLS[environment];
  if (options.baseUrl !== undefined && options.baseUrl.replace(/\/+$/, "") !== baseUrl) {
    throw new Error("KSeF base URL does not match the selected environment");
  }
  if (environment === "prod" && options.allowProduction !== true) {
    throw new Error("KSeF production requires allowProduction: true");
  }
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function call<T>(
    operation: string,
    method: string,
    path: string,
    init: { token?: string; json?: unknown; body?: string; contentType?: string; accept?: "json" | "text"; query?: Record<string, string> } = {},
  ): Promise<T> {
    const url = new URL(baseUrl + path);
    for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { Accept: init.accept === "text" ? "application/xml" : "application/json" };
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.body !== undefined) {
      headers["Content-Type"] = init.contentType ?? "application/xml";
      body = init.body;
    }
    let res: Response;
    try {
      res = await doFetch(url, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch (cause) {
      const kind = classifyFetchFailure(cause);
      throw new KsefError({ kind, operation, message: `${operation}: ${kind} (${(cause as Error)?.message ?? cause})`, cause });
    }
    const text = await res.text().catch((cause) => {
      throw new KsefError({ kind: "network", operation, status: res.status, message: `${operation}: body read failed`, cause });
    });
    const kind = classifyHttpStatus(res.status);
    if (kind) {
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {}
      const ra = res.headers.get("retry-after");
      throw new KsefError({
        kind,
        operation,
        status: res.status,
        body: parsed,
        retryAfterSec: ra && /^\d+$/.test(ra) ? Number(ra) : undefined,
        message: `${operation}: HTTP ${res.status} ${text.slice(0, 500)}`,
      });
    }
    if (init.accept === "text") return text as T;
    if (text === "") return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch (cause) {
      throw new KsefError({ kind: "protocol", operation, status: res.status, body: text, message: `${operation}: invalid JSON`, cause });
    }
  }

  async function poll<T>(fetchOnce: () => Promise<T>, done: (v: T) => boolean, intervalMs: number, limitMs: number, op: string): Promise<T> {
    const deadline = Date.now() + limitMs;
    for (;;) {
      const v = await fetchOnce();
      if (done(v)) return v;
      if (Date.now() > deadline) throw new KsefError({ kind: "timeout", operation: op, message: `${op}: still pending after ${limitMs} ms`, body: v });
      await sleep(intervalMs);
    }
  }

  let cachedKeys: PublicKeyCertificate[] | undefined;
  async function keyFor(usage: string, keys?: PublicKeyCertificate[]): Promise<PublicKeyCertificate> {
    const usable = (c: PublicKeyCertificate) => c.usage.includes(usage) && Date.parse(c.validFrom) <= Date.now() && Date.now() < Date.parse(c.validTo);
    // A long-running worker can outlive the published keys. Never replace a caller-supplied list.
    const k = keys ? keys.find(usable) : cachedKeys?.find(usable) ?? (await client.getPublicKeys()).find(usable);
    if (!k) throw new KsefError({ kind: "protocol", operation: "getPublicKeys", message: `no valid public key for ${usage}` });
    return k;
  }

  const client: KsefClient = {
    baseUrl,
    environment,
    authChallenge() {
      // Reuse key material within a login, but pick up replacements even before validTo on the next one.
      cachedKeys = undefined;
      return call<AuthChallenge>("authChallenge", "POST", "/auth/challenge");
    },

    async authenticateXades(certPem, keyPem, nip, opts) {
      const key = prepareSigningKey({ certPem, keyPem, passphrase: opts?.passphrase });
      const ch = await client.authChallenge();
      const xml = buildAuthTokenRequestXml({ challenge: ch.challenge, context: { type: "Nip", value: nip }, subjectIdentifierType: opts?.subjectIdentifierType });
      return client.submitXadesSignedXml(signEnveloped(xml, { certPem, keyPem: key }), { verifyCertificateChain: opts?.verifyCertificateChain });
    },

    submitXadesSignedXml: (signedXml, opts) =>
      call("authenticateXades", "POST", "/auth/xades-signature", {
        body: signedXml,
        contentType: "application/xml",
        query: { verifyCertificateChain: String(environment !== "test" || opts?.verifyCertificateChain === true) },
      }),

    async authenticateWithKsefToken(ksefToken, nip) {
      const ch = await client.authChallenge();
      const key = await keyFor("KsefTokenEncryption");
      const enc = rsaOaepSha256Encrypt(key.certificate, new TextEncoder().encode(`${ksefToken}|${ch.timestampMs}`));
      return call("authenticateWithKsefToken", "POST", "/auth/ksef-token", {
        json: {
          challenge: ch.challenge,
          contextIdentifier: { type: "Nip", value: nip },
          encryptedToken: Buffer.from(enc).toString("base64"),
          ...(key.publicKeyId ? { publicKeyId: key.publicKeyId } : {}),
        },
      });
    },

    getAuthStatus: (auth) =>
      call("getAuthStatus", "GET", `/auth/rev2/${encodeURIComponent(auth.referenceNumber)}`, { token: auth.authenticationToken.token }),

    async waitForAuth(auth, opts) {
      const st = await poll(() => client.getAuthStatus(auth), (s) => s.status.code !== 100, opts?.intervalMs ?? 1000, opts?.timeoutMs ?? 60_000, "waitForAuth");
      if (st.status.code !== 200) {
        throw new KsefError({ kind: "rejected", operation: "waitForAuth", body: st, message: `auth failed: ${st.status.code} ${st.status.description} ${(st.status.details ?? []).join("; ")}` });
      }
      return st;
    },

    redeemToken: (auth) => call("redeemToken", "POST", "/auth/token/redeem", { token: auth.authenticationToken.token }),

    async refreshAccessToken(refreshToken) {
      const r = await call<{ accessToken: TokenInfo }>("refreshAccessToken", "POST", "/auth/token/refresh", { token: refreshToken });
      return r.accessToken;
    },

    async getPublicKeys() {
      const keys = await call<PublicKeyCertificate[]>("getPublicKeys", "GET", "/security/public-key-certificates");
      if (!Array.isArray(keys) || keys.some((k) => !Array.isArray(k?.usage) || typeof k.certificate !== "string" || !k.certificate))
        throw new KsefError({ kind: "protocol", operation: "getPublicKeys", message: "invalid public key list" });
      cachedKeys = keys;
      return keys;
    },

    async openOnlineSession(accessToken, opts) {
      const key = await keyFor("SymmetricKeyEncryption", opts?.publicKeys);
      const sessionKey = generateSessionKey();
      const wrapped = rsaOaepSha256Encrypt(key.certificate, sessionKey.key);
      const r = await call<{ referenceNumber: string; validUntil: string }>("openOnlineSession", "POST", "/sessions/online", {
        token: accessToken,
        json: {
          formCode: opts?.formCode ?? FA3_FORM_CODE,
          encryption: {
            encryptedSymmetricKey: Buffer.from(wrapped).toString("base64"),
            initializationVector: Buffer.from(sessionKey.iv).toString("base64"),
            ...(key.publicKeyId ? { publicKeyId: key.publicKeyId } : {}),
          },
        },
      });
      return { referenceNumber: r.referenceNumber, validUntil: r.validUntil, sessionKey };
    },

    async sendInvoice(accessToken, session, xml, offlineMode = false) {
      const enc = encryptInvoice(xml, session.sessionKey);
      const r = await call<{ referenceNumber: string }>("sendInvoice", "POST", `/sessions/online/${encodeURIComponent(session.referenceNumber)}/invoices`, {
        token: accessToken,
        json: { ...enc, offlineMode },
      });
      return { invoiceReferenceNumber: r.referenceNumber, invoiceHashB64: enc.invoiceHash };
    },

    getInvoiceStatus: (accessToken, sessionRef, invoiceRef) =>
      call("getInvoiceStatus", "GET", `/sessions/${encodeURIComponent(sessionRef)}/invoices/${encodeURIComponent(invoiceRef)}`, { token: accessToken }),

    waitForInvoice: (accessToken, sessionRef, invoiceRef, opts) =>
      poll(
        () => client.getInvoiceStatus(accessToken, sessionRef, invoiceRef),
        (s) => isInvoiceStatusTerminal(s.status.code),
        opts?.intervalMs ?? 1500,
        opts?.timeoutMs ?? 120_000,
        "waitForInvoice",
      ),

    async listSessionInvoices(accessToken, sessionRef) {
      const r = await call<{ invoices: InvoiceStatus[] }>("listSessionInvoices", "GET", `/sessions/${encodeURIComponent(sessionRef)}/invoices`, { token: accessToken });
      return r?.invoices ?? [];
    },

    async closeSession(accessToken, sessionRef) {
      await call("closeSession", "POST", `/sessions/online/${encodeURIComponent(sessionRef)}/close`, { token: accessToken });
    },

    getSessionStatus: (accessToken, sessionRef) => call("getSessionStatus", "GET", `/sessions/${encodeURIComponent(sessionRef)}`, { token: accessToken }),

    getUpo: (accessToken, sessionRef, ksefNumber) =>
      call("getUpo", "GET", `/sessions/${encodeURIComponent(sessionRef)}/invoices/ksef/${encodeURIComponent(ksefNumber)}/upo`, { token: accessToken, accept: "text" }),

    getUpoByInvoiceRef: (accessToken, sessionRef, invoiceRef) =>
      call("getUpoByInvoiceRef", "GET", `/sessions/${encodeURIComponent(sessionRef)}/invoices/${encodeURIComponent(invoiceRef)}/upo`, { token: accessToken, accept: "text" }),

    getSessionUpo: (accessToken, sessionRef, upoRef) =>
      call("getSessionUpo", "GET", `/sessions/${encodeURIComponent(sessionRef)}/upo/${encodeURIComponent(upoRef)}`, { token: accessToken, accept: "text" }),

    queryInvoiceMetadata: (accessToken, body, opts) =>
      call("queryInvoiceMetadata", "POST", "/invoices/query/metadata", {
        token: accessToken,
        json: body,
        query: { pageOffset: String(opts?.pageOffset ?? 0), pageSize: String(opts?.pageSize ?? 100) },
      }),

    async findSessionInvoiceByHash(accessToken, sessionRef, invoiceHashB64) {
      const list = await client.listSessionInvoices(accessToken, sessionRef);
      return list.find((i) => i.invoiceHash === invoiceHashB64) ?? null;
    },
  };
  return client;
}

export type { AuthContextIdentifier };
