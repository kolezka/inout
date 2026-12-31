// KSeF worker process, which also runs the periodic Enable Banking sync. Credentials come from KSEF_SECRETS_DIR (seal-cert.pem, seal-key.pem, nip); never from the database or the repo.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createDb } from "../../api/src/db.ts";
import { log } from "../../api/src/log.ts";
import { createKsefClient, type KsefClient, type KsefEnvironment, type OnlineSession, type PublicKeyCertificate } from "../../../integrations/ksef/client.ts";
import { runOnce, type KsefGateway } from "./ksef-process.ts";
import { createEnableBankingClient, enableBankingFromEnv, type EnableBankingConfig } from "../../api/src/modules/bank/enable-banking.ts";
import { syncDue } from "../../api/src/modules/bank/sync.ts";
import { nbpLookup } from "../../api/src/modules/invoices/nbp.ts";

/** How often the loop looks for bank connections due a sync; each one is synced every SYNC_EVERY_MS. */
const BANK_CHECK_MS = 10 * 60_000;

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
    environment: client.environment,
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
  let bank: EnableBankingConfig | null = null;
  try {
    bank = enableBankingFromEnv(process.env);
  } catch (e) {
    console.error(`Enable Banking config: ${(e as Error).message}`);
    process.exit(2);
  }
  if (!creds) log("warn", "KSeF delivery disabled: no credentials configured", { event: "worker_disabled" });
  if (!creds && !bank) {
    // Nothing configured at all: stay up and say so, instead of crash-looping under a restart policy.
    // Bun spins at 100% CPU when only signal listeners keep the loop alive.
    const keepAlive = setInterval(() => {}, 1 << 30);
    await new Promise<void>((resolve) => {
      process.once("SIGTERM", resolve);
      process.once("SIGINT", resolve);
    });
    clearInterval(keepAlive);
    process.exit(0);
  }
  const db = createDb(url, { max: 2 });
  const gw = creds ? createGateway(createKsefClient({ environment: env, allowProduction }), creds) : null;
  const bankDeps = bank ? { db, fx: nbpLookup(), bankApi: createEnableBankingClient(bank) } : null;
  let nextBankCheck = 0;
  const id = `ksef-${process.pid}`;
  let stop = false;
  process.on("SIGTERM", () => (stop = true));
  process.on("SIGINT", () => (stop = true));
  log("info", "worker started", { event: "worker_start", env, ksef: !!gw, bankSync: !!bankDeps });
  while (!stop) {
    try {
      if (bankDeps && Date.now() >= nextBankCheck) {
        nextBankCheck = Date.now() + BANK_CHECK_MS;
        for (const r of await syncDue(bankDeps, new Date())) {
          log(r.ok ? "info" : "warn", "bank sync", { event: "bank_sync", connection: r.connectionId, ok: r.ok, error: r.error });
        }
      }
      if (!gw || !(await runOnce(db, gw, id))) await Bun.sleep(2000);
    } catch (e) {
      log("error", "worker loop error", { error: String((e as Error)?.message ?? e).slice(0, 200) });
      await Bun.sleep(5000);
    }
  }
  await db.close({ timeout: 5 });
  process.exit(0);
}
