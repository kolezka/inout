// Backup CLI.
//   keygen <dir>                         writes backup-public.pem + backup-private.pem (move the private key OFF the server)
//   create                               DATABASE_URL, BACKUP_PUBLIC_KEY, BACKUP_DIR, optional BACKUP_OFFHOST_DIR / BACKUP_KEEP
//   verify <file> <scratchAdminUrl>      BACKUP_PRIVATE_KEY; restores into a throwaway DB and compares with DATABASE_URL (if set)
//   restore <file> <targetUrl>           BACKUP_PRIVATE_KEY; restores into an EMPTY target database
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync, renameSync } from "node:fs";
import { basename, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { SQL } from "bun";
import { decryptBackup, diffDigests, encryptBackup, generateBackupKeyPair, pgDump, pgRestore, readHeader, tableDigests } from "./lib.ts";

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`${name} is required`);
    process.exit(2);
  }
  return v;
}
const log = (o: Record<string, unknown>) => console.log(JSON.stringify(o));

export async function createBackup(opts: { databaseUrl: string; publicPem: string; dir: string; offhostDir?: string; keep?: number; now?: Date }) {
  const now = opts.now ?? new Date();
  const dump = await pgDump(opts.databaseUrl);
  const enc = encryptBackup(dump, opts.publicPem, now);
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  const name = `inout-${now.toISOString().replace(/[:.]/g, "-")}.inoutbak`;
  const tmp = join(opts.dir, `.${name}.tmp`);
  writeFileSync(tmp, enc, { mode: 0o600 });
  renameSync(tmp, join(opts.dir, name));
  const sha256 = createHash("sha256").update(enc).digest("hex");
  let offhost: string | null = null;
  if (opts.offhostDir) {
    mkdirSync(opts.offhostDir, { recursive: true, mode: 0o700 });
    copyFileSync(join(opts.dir, name), join(opts.offhostDir, name));
    const copied = createHash("sha256").update(readFileSync(join(opts.offhostDir, name))).digest("hex");
    if (copied !== sha256) throw new Error("off-host copy checksum mismatch");
    offhost = join(opts.offhostDir, name);
  }
  if (opts.keep && opts.keep > 0) {
    const all = readdirSync(opts.dir).filter((f) => f.endsWith(".inoutbak")).sort();
    for (const f of all.slice(0, Math.max(0, all.length - opts.keep))) rmSync(join(opts.dir, f));
  }
  const db = new SQL(opts.databaseUrl);
  await db`insert into backup_runs (file_name, sha256, bytes, verified) values (${name}, ${sha256}, ${enc.length}, false)`.catch(() => {});
  await db.close();
  return { file: join(opts.dir, name), sha256, bytes: enc.length, dumpBytes: dump.length, offhost };
}

/** Restores into a fresh scratch database, compares every table with the source, then drops the scratch DB. */
export async function verifyBackup(opts: { file: string; privatePem: string; scratchAdminUrl: string; sourceUrl?: string }) {
  const plain = decryptBackup(readFileSync(opts.file), opts.privatePem);
  const name = `inout_restore_check_${randomBytes(4).toString("hex")}`;
  const admin = new SQL(opts.scratchAdminUrl);
  await admin.unsafe(`create database ${name}`);
  const target = Object.assign(new URL(opts.scratchAdminUrl), { pathname: `/${name}` }).toString();
  try {
    await pgRestore(plain, target);
    const restored = await tableDigests(target);
    const diffs = opts.sourceUrl ? diffDigests(await tableDigests(opts.sourceUrl), restored) : [];
    if (opts.sourceUrl && diffs.length === 0) {
      const src = new SQL(opts.sourceUrl);
      await src`update backup_runs set verified = true where file_name = ${basename(opts.file)}`.catch(() => {});
      await src.close();
    }
    return { ok: diffs.length === 0, tables: Object.keys(restored).length, rows: Object.values(restored).reduce((a, t) => a + t.rows, 0), diffs, restored };
  } finally {
    await admin.unsafe(`drop database if exists ${name} with (force)`);
    await admin.close();
  }
}

if (import.meta.main) {
  const [cmd, a1, a2] = process.argv.slice(2);
  if (cmd === "keygen") {
    if (!a1) throw new Error("usage: keygen <dir>");
    mkdirSync(a1, { recursive: true, mode: 0o700 });
    const k = generateBackupKeyPair();
    writeFileSync(join(a1, "backup-public.pem"), k.publicPem, { mode: 0o644 });
    writeFileSync(join(a1, "backup-private.pem"), k.privatePem, { mode: 0o600 });
    log({ event: "keygen", dir: a1, note: "Keep backup-private.pem off the server (password manager / offline)." });
  } else if (cmd === "create") {
    const r = await createBackup({
      databaseUrl: need("DATABASE_URL"),
      publicPem: readFileSync(need("BACKUP_PUBLIC_KEY"), "utf8"),
      dir: need("BACKUP_DIR"),
      offhostDir: process.env.BACKUP_OFFHOST_DIR,
      keep: Number(process.env.BACKUP_KEEP ?? 14),
    });
    log({ event: "backup", file: basename(r.file), sha256: r.sha256, bytes: r.bytes, offhost: !!r.offhost });
  } else if (cmd === "verify") {
    if (!a1 || !a2) throw new Error("usage: verify <file> <scratchAdminUrl>");
    const r = await verifyBackup({ file: a1, privatePem: readFileSync(need("BACKUP_PRIVATE_KEY"), "utf8"), scratchAdminUrl: a2, sourceUrl: process.env.DATABASE_URL });
    log({ event: "verify", file: basename(a1), createdAt: readHeader(readFileSync(a1)).header.createdAt, ok: r.ok, tables: r.tables, rows: r.rows, diffs: r.diffs });
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "restore") {
    if (!a1 || !a2) throw new Error("usage: restore <file> <targetUrl>");
    const plain = decryptBackup(readFileSync(a1), readFileSync(need("BACKUP_PRIVATE_KEY"), "utf8"));
    await pgRestore(plain, a2);
    log({ event: "restore", file: basename(a1), target: new URL(a2).pathname });
  } else {
    console.error("usage: cli.ts keygen|create|verify|restore ...");
    process.exit(2);
  }
}
