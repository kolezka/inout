// KSeF worker process. Credentials come from KSEF_SECRETS_DIR (seal-cert.pem, seal-key.pem, nip); never from the database or the repo.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createDb } from "../../api/src/db.ts";
import { log } from "../../api/src/log.ts";
import { createKsefClient, type KsefClient, type KsefEnvironment, type OnlineSession, type PublicKeyCertificate } from "../../../integrations/ksef/client.ts";
import { runOnce, type KsefGateway } from "./ksef-process.ts";

export interface KsefCredentials {
  nip: string;
  certPem: string;
  keyPem: string;
}

/** Credentials from env (KSEF_NIP, KSEF_SEAL_CERT_PEM, KSEF_SEAL_KEY_PEM), for platforms without secret files. null when none is set. */
export function credentialsFromEnv(env: Record<string, string | undefined>): KsefCredentials | null {
  const nip = env.KSEF_NIP?.trim();
  const certPem = env.KSEF_SEAL_CERT_PEM?.trim();
  const keyPem = env.KSEF_SEAL_KEY_PEM?.trim();
  if (!nip && !certPem && !keyPem) return null;
  if (!nip || !certPem || !keyPem) throw new Error("set all of KSEF_NIP, KSEF_SEAL_CERT_PEM and KSEF_SEAL_KEY_PEM, or none");
  return { nip, certPem, keyPem };
}

export function loadCredentials(dir: string): KsefCredentials {
  const read = (f: string) => readFileSync(join(dir, f), "utf8").trim();
  return { nip: read("nip"), certPem: read("seal-cert.pem"), keyPem: read("seal-key.pem") };
}

/** Adapts the KSeF client to the worker gateway. Session keys live only in this process. */
export function createGateway(client: KsefClient, creds: KsefCredentials): KsefGateway {
  let token: { value: string; until: number } | null = null;
  let keys: PublicKeyCertificate[] | null = null;
  const sessions = new Map<string, OnlineSession>();

  async function accessToken(): Promise<string> {
    if (token && token.until - Date.now() > 60_000) return token.value;
    const auth = await client.authenticateXades(creds.certPem, creds.keyPem, creds.nip, { verifyCertificateChain: client.environment === "prod" });
    await client.waitForAuth(auth);
    const t = await client.redeemToken(auth);
    token = { value: t.accessToken.token, until: Date.parse(t.accessToken.validUntil) };
    return token.value;
  }

  return {
    async openSession() {
      const at = await accessToken();
      keys ??= await client.getPublicKeys();
      const s = await client.openOnlineSession(at, { publicKeys: keys });
      sessions.set(s.referenceNumber, s);
      return { sessionRef: s.referenceNumber };
    },
    async send(session, xml) {
      const s = sessions.get(session.sessionRef);
      if (!s) throw new Error("session key not in memory");
      const r = await client.sendInvoice(await accessToken(), s, xml);
      return { invoiceRef: r.invoiceReferenceNumber, hashB64: r.invoiceHashB64 };
    },
    async status(sessionRef, invoiceRef) {
      return client.getInvoiceStatus(await accessToken(), sessionRef, invoiceRef);
    },
    async findByHash(sessionRef, hash) {
      return client.findSessionInvoiceByHash(await accessToken(), sessionRef, hash);
    },
    async close(sessionRef) {
      sessions.delete(sessionRef);
      await client.closeSession(await accessToken(), sessionRef);
    },
    async upo(sessionRef, ksefNumber) {
      return client.getUpo(await accessToken(), sessionRef, ksefNumber);
    },
  };
}

if (import.meta.main) {
  const env = (process.env.KSEF_ENV ?? "test") as KsefEnvironment;
  const allowProduction = process.env.KSEF_ALLOW_PRODUCTION === "true";
  if (env === "prod" && !allowProduction) {
    console.error("KSEF_ENV=prod requires KSEF_ALLOW_PRODUCTION=true");
    process.exit(2);
  }
  const dir = process.env.KSEF_SECRETS_DIR;
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is required");
    process.exit(2);
  }
  let creds: KsefCredentials | null = null;
  try {
    creds = credentialsFromEnv(process.env) ?? (dir ? loadCredentials(dir) : null);
  } catch (e) {
    console.error(`KSeF credentials missing or incomplete${dir ? ` in ${dir}` : ""} (need nip, seal-cert.pem, seal-key.pem): ${(e as Error).message}`);
    process.exit(2);
  }
  if (!creds) {
    // Nothing configured at all: stay up and say so, instead of crash-looping under a restart policy.
    log("warn", "KSeF delivery disabled: no credentials configured", { event: "worker_disabled" });
    await new Promise<void>((resolve) => {
      process.on("SIGTERM", resolve);
      process.on("SIGINT", resolve);
    });
    process.exit(0);
  }
  const db = createDb(url, { max: 2 });
  const gw = createGateway(createKsefClient({ environment: env, allowProduction }), creds);
  const id = `ksef-${process.pid}`;
  let stop = false;
  process.on("SIGTERM", () => (stop = true));
  process.on("SIGINT", () => (stop = true));
  log("info", "worker started", { event: "worker_start", env });
  while (!stop) {
    try {
      if (!(await runOnce(db, gw, id))) await Bun.sleep(2000);
    } catch (e) {
      log("error", "worker loop error", { error: String((e as Error)?.message ?? e).slice(0, 200) });
      await Bun.sleep(5000);
    }
  }
  await db.close({ timeout: 5 });
  process.exit(0);
}
