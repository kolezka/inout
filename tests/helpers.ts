import { SQL } from "bun";
import { createApp } from "../apps/api/src/app.ts";
import type { PdfRenderer } from "../apps/api/src/modules/invoices/pdf.ts";
import type { FxLookup } from "../apps/api/src/modules/invoices/nbp.ts";
import { createDb, type Db } from "../apps/api/src/db.ts";
import type { AppConfig, Deps } from "../apps/api/src/context.ts";
import { migrate } from "../scripts/migrate.ts";
import { hashPassword } from "../apps/api/src/modules/auth/tokens.ts";

export const ORIGIN = "http://inout.test";
export const OWNER = { username: "owner", password: "correct horse battery staple" };

let counter = 0;

async function adminUrl(): Promise<{ admin: string; base: (db: string) => string }> {
  if (process.env.TEST_DATABASE_ADMIN_URL) {
    const u = new URL(process.env.TEST_DATABASE_ADMIN_URL);
    return { admin: u.toString(), base: (db) => Object.assign(new URL(u), { pathname: "/" + db }).toString() };
  }
  const pg = await globalThis.__inoutPg!;
  return { admin: pg.url("postgres"), base: pg.url };
}

export interface TestCtx {
  db: Db;
  url: string;
  app: ReturnType<typeof createApp>;
  config: AppConfig;
  close: () => Promise<void>;
}

export async function freshDb(): Promise<{ db: Db; url: string; drop: () => Promise<void> }> {
  const { admin, base } = await adminUrl();
  const name = `t_${process.pid}_${Date.now()}_${counter++}`;
  const a = new SQL(admin);
  await a.unsafe(`create database ${name}`);
  await a.close();
  const url = base(name);
  const db = createDb(url, { max: 20 });
  return {
    db,
    url,
    drop: async () => {
      await db.close();
      const a2 = new SQL(admin);
      await a2.unsafe(`drop database if exists ${name} with (force)`);
      await a2.close();
    },
  };
}

/** Fixed NBP answer for tests, so they never touch the network. */
export const TEST_FX: FxLookup = async (_currency, beforeDate) => ({ rate: "3.9876", tableNo: "231/A/NBP/2026", date: beforeDate === "2026-12-01" ? "2026-11-30" : "2026-11-27" });

export async function setup(
  overrides: Partial<AppConfig> = {},
  extra: { pdf?: PdfRenderer; fx?: FxLookup; aiFactory?: Deps["aiFactory"]; pdfText?: Deps["pdfText"]; bankApi?: Deps["bankApi"] } = {},
): Promise<TestCtx> {
  const { db, url, drop } = await freshDb();
  await migrate(db);
  await db`insert into owner (id, username, password_hash) values (1, ${OWNER.username}, ${await hashPassword(OWNER.password)})`;
  const config: AppConfig = { publicOrigin: ORIGIN, sessionTtlHours: 24, trustProxy: false, ksefEnvironment: "test", ai: null, ...overrides };
  const app = createApp({ db, config, pdf: extra.pdf, fx: extra.fx ?? TEST_FX, aiFactory: extra.aiFactory, pdfText: extra.pdfText, bankApi: extra.bankApi });
  return { db, url, app, config, close: drop };
}

/** Minimal cookie-jar client against app.fetch, sending the same-origin header a browser would. */
export class Client {
  cookie = "";
  constructor(
    private ctx: TestCtx,
    public origin: string | null = ORIGIN,
  ) {}
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (this.origin && method !== "GET" && !("origin" in h)) h.origin = this.origin;
    if (body !== undefined) h["content-type"] = "application/json";
    const res = await this.ctx.app.fetch(new Request(`${ORIGIN}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }));
    const set = res.headers.get("set-cookie");
    if (set) {
      const m = /^([^=]+)=([^;]*)/.exec(set);
      if (m) this.cookie = m[2] ? `${m[1]}=${m[2]}` : "";
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
  get = (p: string) => this.req("GET", p);
  post = (p: string, b?: unknown) => this.req("POST", p, b ?? {});
  put = (p: string, b?: unknown) => this.req("PUT", p, b);
  del = (p: string) => this.req("DELETE", p);
}

export async function loggedIn(ctx: TestCtx) {
  const c = new Client(ctx);
  const r = await c.post("/api/v1/auth/login", OWNER);
  if (r.status !== 200) throw new Error(`login failed ${r.status} ${JSON.stringify(r.body)}`);
  return c;
}

export async function device(ctx: TestCtx, owner: Client, label = "iPhone") {
  const r = await owner.post("/api/v1/devices", { label });
  if (r.status !== 201) throw new Error("device create failed");
  return { id: r.body.device.id as string, token: r.body.token as string };
}

export async function deviceReq(ctx: TestCtx, token: string, body: unknown, path = "/api/v1/shortcuts/transactions"): Promise<{ status: number; body: any }> {
  const r = await ctx.app.fetch(
    new Request(`${ORIGIN}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }),
  );
  return { status: r.status, body: await r.json().catch(() => null) };
}
