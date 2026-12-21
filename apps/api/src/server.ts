import { createApp } from "./app.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { createDb } from "./db.ts";
import { log } from "./log.ts";
import { chromiumPdf } from "./modules/invoices/pdf.ts";
import { nbpLookup } from "./modules/invoices/nbp.ts";
import { createEnableBankingClient, enableBankingFromEnv } from "./modules/bank/enable-banking.ts";

let config;
let bank;
try {
  config = loadConfig();
  bank = enableBankingFromEnv(process.env);
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`config error: ${e.message}`);
    process.exit(2);
  }
  throw e;
}

const db = createDb(config.databaseUrl);
const pdf = chromiumPdf();
const app = createApp({ db, config, pdf, fx: nbpLookup(), bankApi: bank ? createEnableBankingClient(bank) : undefined });

const server = Bun.serve({
  port: config.port,
  hostname: process.env.HOST ?? "0.0.0.0",
  maxRequestBodySize: 1024 * 1024,
  fetch: (req, srv) => app.fetch(req, srv),
});
log("info", "listening", { event: "start", port: server.port, ai: !!config.ai, ksef: config.ksefEnvironment, bankSync: !!bank });

const shutdown = async () => {
  server.stop();
  await pdf.close();
  await db.close({ timeout: 5 });
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
