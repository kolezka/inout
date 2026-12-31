// Only the worker opens the KSeF credential bundle. The API never receives the token or signing secrets.
import { checkValidity, CredentialError, prepareCredentials, workerCredentials, type KsefCredentials } from "./ksef-credentials.ts";
export { credentialsFromEnv, loadCredentials } from "./ksef-credentials.ts";
import { createDb } from "../../api/src/db.ts";
import { log } from "../../api/src/log.ts";
import { createKsefClient, KsefError, type KsefClient, type OnlineSession } from "../../../integrations/ksef/client.ts";
import { AuthenticationPause, runOnce, type KsefGateway } from "./ksef-process.ts";
import { createEnableBankingClient, enableBankingFromEnv, type EnableBankingConfig } from "../../api/src/modules/bank/enable-banking.ts";
import { syncDue } from "../../api/src/modules/bank/sync.ts";
import { nbpLookup } from "../../api/src/modules/invoices/nbp.ts";

/** How often the loop looks for bank connections due a sync; each one is synced every SYNC_EVERY_MS. */
const BANK_CHECK_MS = 10 * 60_000;

/** Adapts the KSeF client to the worker gateway. Session keys live only in this process. */
export function createGateway(client: KsefClient, creds: KsefCredentials): KsefGateway {
  const credential = prepareCredentials(creds, client.environment);
  const { nip } = credential;
  let token: { value: string; until: number } | null = null;
  let pause: AuthenticationPause | undefined;
  const sessions = new Map<string, { session: OnlineSession; access: string }>();

  async function accessToken(): Promise<string> {
    if (pause && Date.now() < pause.until) throw pause;
    try {
      if (credential.method === "certificate") checkValidity(credential.cert);
      if (token && token.until - Date.now() > 60_000) return token.value;
      const auth = credential.method === "token"
        ? await client.authenticateWithKsefToken(credential.ksefToken, nip)
        : await client.authenticateXades(credential.cert.toString(), credential.key, nip, {
            subjectIdentifierType: credential.subjectIdentifierType, verifyCertificateChain: client.environment !== "test",
          });
      await client.waitForAuth(auth);
      const t = await client.redeemToken(auth);
      token = { value: t.accessToken.token, until: Date.parse(t.accessToken.validUntil) };
      return token.value;
    } catch (e) {
      // A server or transport error can include authentication material. Never persist it in job diagnostics.
      const error = e instanceof KsefError ? e : undefined;
      const retryAfter = error?.retryAfterSec ?? 0;
      const delayMs = Math.max(300_000, Number.isSafeInteger(retryAfter * 1000) ? retryAfter * 1000 : 0);
      // One login serves every job on this worker, so the cooldown must be shared too.
      pause = new AuthenticationPause(Date.now() + delayMs, error?.kind, error?.status);
      log("warn", pause.message, { event: "ksef_auth_wait", status: pause.status, kind: pause.kind, delayMs });
      throw pause;
    }
  }

  return {
    environment: client.environment,
    nip,
    async openSession() {
      const at = await accessToken();
      const s = await client.openOnlineSession(at);
      // Finish authentication before the worker takes its final seller lock and commits the send claim.
      sessions.set(s.referenceNumber, { session: s, access: at });
      return { sessionRef: s.referenceNumber };
    },
    async send(session, xml, offlineMode) {
      const s = sessions.get(session.sessionRef);
      if (!s) throw new Error("session key not in memory");
      sessions.delete(session.sessionRef);
      const r = await client.sendInvoice(s.access, s.session, xml, offlineMode);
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
  const env = process.env.KSEF_ENV ?? "test";
  if (env !== "test" && env !== "demo" && env !== "prod") {
    console.error("KSEF_ENV must be test, demo or prod");
    process.exit(2);
  }
  const allowProduction = process.env.KSEF_ALLOW_PRODUCTION === "true";
  if (env === "prod" && !allowProduction) {
    console.error("KSEF_ENV=prod requires KSEF_ALLOW_PRODUCTION=true");
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is required");
    process.exit(2);
  }
  let bank: EnableBankingConfig | null = null;
  try {
    bank = enableBankingFromEnv(process.env);
  } catch (e) {
    console.error(`Enable Banking config: ${(e as Error).message}`);
    process.exit(2);
  }
  let gw: KsefGateway | null = null;
  try {
    const creds = workerCredentials(process.env);
    if (creds) gw = createGateway(createKsefClient({ environment: env, allowProduction }), creds);
  } catch (e) {
    console.error(`KSeF credentials missing, incomplete or invalid: ${e instanceof CredentialError ? e.message : "configuration error"}`);
    if (!bank) process.exit(2);
  }
  if (!gw) log("warn", "KSeF delivery disabled: no usable credentials", { event: "worker_disabled" });
  if (!gw && !bank) {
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
