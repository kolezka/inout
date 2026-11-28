// Docker-free check of the production image layout: copies exactly what the Dockerfile copies, installs
// production dependencies only, then runs migrate, api, worker and backup from that tree against a throwaway DB.
// Catches missing COPY lines and dev-only imports. Usage: PG_BIN_DIR=... bun run tests/ops/image-layout.ts
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startDevPg } from "../../scripts/dev-db.ts";

const root = join(import.meta.dir, "..", "..");
const stage = mkdtempSync(join(tmpdir(), "inout-image-"));
const step = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed++;
};
let failed = 0;

function sh(cmd: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const r = Bun.spawnSync(cmd, { cwd: opts.cwd ?? stage, env: { ...process.env, ...opts.env }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

// 1. Build stage: manifests + lockfile, production install, then sources and web build.
const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
const build = join(stage, "build");
const copies = [...dockerfile.matchAll(/^COPY (?!--from)(.+) (\S+)$/gm)].map((m) => ({ srcs: m[1]!.split(/\s+/), dest: m[2]! }));
mkdirSync(build, { recursive: true });
for (const { srcs, dest } of copies) {
  for (const s of srcs) {
    if (s === ".") {
      cpSync(root, build, { recursive: true, filter: (p) => !/\/(node_modules|dist|\.git|\.data|\.design|\.worktrees|backups)(\/|$)/.test(p.slice(root.length)) && !/\.env$/.test(p) });
    } else {
      const to = dest.endsWith("/") ? join(build, dest, s.split("/").pop()!) : join(build, dest === "./" ? s : dest);
      mkdirSync(dirname(to), { recursive: true });
      cpSync(join(root, s), to);
    }
  }
}
let r = sh(["bun", "install", "--frozen-lockfile", "--production", "--ignore-scripts"], { cwd: build });
step("bun install --frozen-lockfile --production", r.code === 0, r.code ? r.out.slice(-400) : "");
r = sh(["bun", "run", "scripts/build-web.ts"], { cwd: build });
step("web build in build stage", r.code === 0, r.code ? r.out.slice(-400) : "");

// 2. Runtime stage: only the paths copied --from=build.
const app = join(stage, "app");
mkdirSync(app, { recursive: true });
for (const m of dockerfile.matchAll(/^COPY --from=build \S+ (.+) (\S+)$/gm)) {
  const srcs = m[1]!.split(/\s+/);
  const dest = m[2]!;
  for (const s of srcs) {
    const rel = s.replace(/^\/app\//, "");
    const to = dest.endsWith("/") && srcs.length > 1 ? join(app, dest, rel.split("/").pop()!) : join(app, dest === "./" ? rel : dest);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(build, rel), to, { recursive: true });
  }
}
step("no devDependencies in runtime tree", !Bun.file(join(app, "node_modules", "typescript", "package.json")).size);

// 3. Run the runtime tree against a throwaway database.
const pg = await startDevPg({ dir: join(stage, "pg"), port: 58000 + (process.pid % 1000), password: "layout-check-only", persistent: false });
await pg.createDatabase("inout");
const env = { DATABASE_URL: pg.url("inout"), NODE_ENV: "development", PUBLIC_ORIGIN: "http://localhost", PORT: String(59000 + (process.pid % 1000)), KSEF_ENV: "test" };
try {
  r = sh(["bun", "run", "scripts/migrate.ts"], { cwd: app, env });
  step("migrate from image tree", r.code === 0, r.out.trim().split("\n").pop());
  r = sh(["bun", "run", "scripts/owner.ts", "create", "owner"], { cwd: app, env: { ...env, INOUT_OWNER_PASSWORD: "layout check password" } });
  step("owner create from image tree", r.code === 0, r.code ? r.out.slice(-300) : "");

  const api = Bun.spawn(["bun", "run", "apps/api/src/server.ts"], { cwd: app, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  let ready = 0;
  let html = "";
  for (let i = 0; i < 50 && ready !== 200; i++) {
    await Bun.sleep(200);
    ready = await fetch(`http://127.0.0.1:${env.PORT}/health/ready`).then((x) => x.status).catch(() => 0);
  }
  html = await fetch(`http://127.0.0.1:${env.PORT}/`).then((x) => x.text()).catch(() => "");
  const js = html.match(/src="\/?([^"]+\.js)"/)?.[1];
  const jsStatus = js ? await fetch(`http://127.0.0.1:${env.PORT}/${js}`).then((x) => x.status) : 0;
  api.kill();
  step("api /health/ready from image tree", ready === 200, String(ready));
  step("SPA and bundle served from image tree", html.includes("<title>") && jsStatus === 200, `${js} ${jsStatus}`);

  const worker = Bun.spawn(["bun", "run", "apps/worker/src/ksef.ts"], { cwd: app, env: { ...process.env, ...env, KSEF_SECRETS_DIR: join(stage, "no-secrets") }, stdout: "pipe", stderr: "pipe" });
  const exited = await Promise.race([worker.exited, Bun.sleep(3000).then(() => null)]);
  const wout = exited === null ? "" : (await new Response(worker.stderr).text()) + (await new Response(worker.stdout).text());
  worker.kill();
  // Without secrets the worker must stop with a clear message and exit 2, not crash on a missing module.
  step("worker resolves modules and refuses to run without KSeF secrets", exited === 2 && /KSeF credentials missing/.test(wout), exited === null ? "running" : `exit ${exited}: ${wout.trim().split("\n").pop()}`);

  r = sh(["bun", "run", "ops/backup/cli.ts", "keygen", join(stage, "keys")], { cwd: app });
  const bdir = join(stage, "bk");
  const r2 = sh(["bun", "run", "ops/backup/cli.ts", "create"], { cwd: app, env: { ...env, BACKUP_PUBLIC_KEY: join(stage, "keys", "backup-public.pem"), BACKUP_DIR: bdir } });
  step("backup create from image tree", r.code === 0 && r2.code === 0, r2.out.trim().split("\n").pop());
} finally {
  await pg.stop();
  rmSync(stage, { recursive: true, force: true });
}
console.log(failed ? `${failed} image layout checks failed` : "image layout checks passed");
process.exit(failed ? 1 : 0);
