// Plan M7 "fresh deployment" walk-through with real processes (no Docker on the build host):
// empty DB → migrate → owner CLI → api + worker processes → expense, income, invoice sent to KSeF TEST and settled,
// insights totals → restart api and worker → same reads → encrypted backup → isolated restore compare.
// Synthetic data only. Usage:
//   PG_BIN_DIR=<pg18 bin> KSEF_SECRETS_DIR=<test seal dir> bun run tests/ops/stack-smoke.ts
// Without KSEF_SECRETS_DIR the KSeF steps are reported as "not run".
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevPg } from "../../scripts/dev-db.ts";
import { generateSyntheticNip } from "../../integrations/ksef/selfsigned.ts";
import { createBackup, verifyBackup } from "../../ops/backup/cli.ts";
import { generateBackupKeyPair } from "../../ops/backup/lib.ts";
import { createDb } from "../../apps/api/src/db.ts";

const root = join(import.meta.dir, "..", "..");
const work = mkdtempSync(join(tmpdir(), "inout-stack-"));
const port = 59500 + (process.pid % 400);
const origin = `http://127.0.0.1:${port}`;
const secrets = process.env.KSEF_SECRETS_DIR;
let failed = 0;
const step = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed++;
  return ok;
};

const pg = await startDevPg({ dir: join(work, "pg"), port: 58500 + (process.pid % 400), password: "stack-smoke-only", persistent: false });
await pg.createDatabase("inout");
const env = { ...process.env, DATABASE_URL: pg.url("inout"), NODE_ENV: "development", PUBLIC_ORIGIN: origin, PORT: String(port), HOST: "127.0.0.1", KSEF_ENV: "test", KSEF_SECRETS_DIR: secrets ?? "" };

const run = (args: string[], extra: Record<string, string> = {}) => {
  const r = Bun.spawnSync(["bun", "run", ...args], { cwd: root, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: (r.stdout.toString() + r.stderr.toString()).trim() };
};
let api: ReturnType<typeof Bun.spawn> | null = null;
let worker: ReturnType<typeof Bun.spawn> | null = null;
const startApi = async () => {
  api = Bun.spawn(["bun", "run", "apps/api/src/server.ts"], { cwd: root, env, stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 60; i++) {
    if ((await fetch(`${origin}/health/ready`).then((r) => r.status).catch(() => 0)) === 200) return true;
    await Bun.sleep(200);
  }
  return false;
};
const startWorker = () => {
  if (secrets) worker = Bun.spawn(["bun", "run", "apps/worker/src/ksef.ts"], { cwd: root, env, stdout: "ignore", stderr: "ignore" });
};
const stopAll = async () => {
  for (const p of [api, worker]) {
    if (!p) continue;
    p.kill("SIGTERM");
    await p.exited;
  }
  api = worker = null;
};

let cookie = "";
async function call(method: string, path: string, body?: unknown) {
  const h: Record<string, string> = { origin, "sec-fetch-site": "same-origin" };
  if (cookie) h.cookie = cookie;
  if (body !== undefined) h["content-type"] = "application/json";
  const r = await fetch(`${origin}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const set = r.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0]!;
  const text = await r.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, body: json };
}

const month = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" }).slice(0, 7);
const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" });
const nowIso = new Date().toISOString();

try {
  let r = run(["scripts/migrate.ts"]);
  step("migrate on empty DB", r.code === 0, r.out.split("\n").pop());
  r = run(["scripts/migrate.ts"]);
  step("second migrate is a no-op", r.code === 0 && r.out.includes('"applied":[]'), r.out.split("\n").pop());
  r = run(["scripts/owner.ts", "create", "owner"], { INOUT_OWNER_PASSWORD: "stack smoke password" });
  step("owner created by CLI", r.code === 0);
  r = run(["scripts/build-web.ts"]);
  step("web build", r.code === 0);
  step("api process ready", await startApi());
  startWorker();

  step("login", (await call("POST", "/api/v1/auth/login", { username: "owner", password: "stack smoke password" })).status === 200);
  step("expense 12,34", (await call("POST", "/api/v1/transactions", { direction: "expense", amountMinor: 1234, currency: "PLN", scope: "personal", occurredAt: nowIso, description: "Syntetyczny wydatek" })).status === 201);
  step("income 1000,00", (await call("POST", "/api/v1/transactions", { direction: "income", amountMinor: 100000, currency: "PLN", scope: "personal", occurredAt: nowIso, description: "Syntetyczny wpływ" })).status === 201);

  let invId: string | null = null;
  let ksefNumber: string | null = null;
  if (secrets) {
    const nip = readFileSync(join(secrets, "nip"), "utf8").trim();
    await call("PUT", "/api/v1/invoicing/seller", { name: "Syntetyczny Sprzedawca Testowy sp. z o.o.", nip, addressLine1: "ul. Fikcyjna 1, 00-001 Warszawa", vatStatus: "vat" });
    const buyer = (await call("POST", "/api/v1/invoicing/buyers", { name: "Syntetyczny Nabywca Testowy S.A.", nip: generateSyntheticNip(), addressLine1: "ul. Wymyślona 2, 00-002 Warszawa" })).body.id;
    const draft = await call("POST", "/api/v1/invoicing/invoices", { buyerId: buyer, issueDate: today, saleDate: today, dueDate: today, lines: [{ name: "Usługa testowa (dane syntetyczne)", unit: "szt.", quantity: "2", unitNetPrice: "100.00", vatRate: "23" }] });
    // KSeF TEST remembers earlier numbers for this seller; start the TEST series at a random value.
    const db = createDb(env.DATABASE_URL, { max: 1 });
    await db`insert into numbering_counters (series_id, period, last_value) select id, ${today.slice(0, 4)}, ${1000 + Math.floor(Math.random() * 1_000_000)} from numbering_series where code = 'FV-TEST'`;
    await db.close();
    const issued = await call("POST", `/api/v1/invoicing/invoices/${draft.body.id}/issue`, {});
    invId = issued.body.invoice?.id ?? null;
    step("invoice issued 246,00", issued.body.invoice?.totals?.grossMinor === 24600, issued.body.invoice?.number);
    step("issuing leaves cash unchanged", (await call("GET", `/api/v1/summary?month=${month}`)).body.incomeMinor === 100000);
    step("KSeF send queued", (await call("POST", `/api/v1/invoicing/invoices/${invId}/ksef`, {})).status === 202);
    let k: any = null;
    for (let t = Date.now(); Date.now() - t < 240_000; await Bun.sleep(3000)) {
      k = (await call("GET", `/api/v1/invoicing/invoices/${invId}/ksef`)).body;
      if (k.upoAvailable || ["rejected", "needs_reconciliation"].includes(k.state)) break;
    }
    ksefNumber = k?.ksefNumber ?? null;
    step("KSeF TEST accepted by the worker process, UPO stored", k?.state === "accepted" && k?.upoAvailable === true, `${k?.state} ${ksefNumber} status ${k?.statusCode}`);
    step("settle 246,00", (await call("POST", `/api/v1/invoicing/invoices/${invId}/payments`, { newTransaction: { amountMinor: 24600, occurredAt: nowIso } })).status === 201);
  } else {
    console.log("not run: KSeF and invoice settlement steps (set KSEF_SECRETS_DIR to a TEST seal)");
  }

  const expectIncome = secrets ? 124600 : 100000;
  const readAll = async () => {
    const s = (await call("GET", `/api/v1/summary?month=${month}`)).body;
    const ins = (await call("GET", `/api/v1/insights/context?month=${month}`)).body;
    const inv = invId ? (await call("GET", `/api/v1/invoicing/invoices/${invId}`)).body : null;
    const k = invId ? (await call("GET", `/api/v1/invoicing/invoices/${invId}/ksef`)).body : null;
    return { income: s.incomeMinor, expense: s.expenseMinor, net: s.netCashFlowMinor, insightsIncome: ins.metrics?.find((m: any) => m.id === "total.income")?.currentMinor, settlement: inv?.settlement?.status ?? inv?.invoice?.settlement?.status ?? null, ksef: k?.ksefNumber ?? null };
  };
  const before = await readAll();
  step("month totals", before.income === expectIncome && before.expense === 1234 && before.net === expectIncome - 1234, JSON.stringify(before));
  step("insights totals come from the same numbers", before.insightsIncome === expectIncome);

  await stopAll();
  step("api process ready after restart", await startApi());
  startWorker();
  const after = await readAll();
  step("same reads after restarting api and worker", JSON.stringify(after) === JSON.stringify(before), JSON.stringify(after));
  const sig = (await fetch(`${origin}/health/signals`).then((x) => x.json())) as any;
  step("signals before first backup", sig.problems.includes("backup_stale") && !sig.problems.some((p: string) => p.startsWith("jobs_") || p.startsWith("ksef_")), sig.problems.join(","));

  const keys = generateBackupKeyPair();
  const b = await createBackup({ databaseUrl: env.DATABASE_URL, publicPem: keys.publicPem, dir: join(work, "bk"), offhostDir: join(work, "offhost") });
  const v = await verifyBackup({ file: b.offhost!, privatePem: keys.privatePem, scratchAdminUrl: pg.url("postgres"), sourceUrl: env.DATABASE_URL });
  step("encrypted backup restored into an isolated DB matches every table", v.ok, `${v.tables} tables, ${v.rows} rows${v.diffs.length ? `, diffs ${v.diffs.join("; ")}` : ""}`);
  if (invId) {
    const x = v.restored.ksef_submissions;
    step("restored copy includes the KSeF submission with XML and UPO", !!x && x.rows === 1);
  }
  const sig2 = (await fetch(`${origin}/health/signals`).then((x) => x.json())) as any;
  step("signals clean after a verified backup", sig2.ok === true, sig2.problems.join(","));
} finally {
  await stopAll();
  await pg.stop();
  rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `${failed} stack smoke checks failed` : "stack smoke passed");
process.exit(failed ? 1 : 0);
