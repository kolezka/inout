// Encrypted logical backups. The server holds only the PUBLIC key, so a stolen host cannot read old backups.
// File format (".inoutbak"): magic "INOUTBK1" | u32 header length | header JSON | AES-256-GCM ciphertext | 16-byte tag.
import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes, constants } from "node:crypto";
import { join } from "node:path";
import { SQL } from "bun";

const MAGIC = Buffer.from("INOUTBK1");

export interface BackupHeader {
  v: 1;
  createdAt: string;
  wrappedKey: string; // base64, RSA-OAEP-SHA256
  iv: string; // base64, 12 bytes
  plainSha256: string; // hex of the pg_dump custom-format bytes
  keyFingerprint: string; // sha256 of the public key DER, to pick the right private key
}

export function generateBackupKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 4096 });
  return { publicPem: publicKey.export({ type: "spki", format: "pem" }) as string, privatePem: privateKey.export({ type: "pkcs8", format: "pem" }) as string };
}

function fingerprint(publicPem: string): string {
  const der = Buffer.from(publicPem.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""), "base64");
  return createHash("sha256").update(der).digest("hex");
}

export function encryptBackup(plain: Buffer, publicPem: string, now = new Date()): Buffer {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  const header: BackupHeader = {
    v: 1,
    createdAt: now.toISOString(),
    wrappedKey: publicEncrypt({ key: publicPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key).toString("base64"),
    iv: iv.toString("base64"),
    plainSha256: createHash("sha256").update(plain).digest("hex"),
    keyFingerprint: fingerprint(publicPem),
  };
  const h = Buffer.from(JSON.stringify(header));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(h.length);
  return Buffer.concat([MAGIC, len, h, body, c.getAuthTag()]);
}

export function readHeader(file: Buffer): { header: BackupHeader; bodyStart: number } {
  if (!file.subarray(0, 8).equals(MAGIC)) throw new Error("not an InOut backup file");
  const n = file.readUInt32BE(8);
  return { header: JSON.parse(file.subarray(12, 12 + n).toString("utf8")), bodyStart: 12 + n };
}

/** Decrypts and checks both the GCM tag and the recorded plaintext hash. Throws on any tampering. */
export function decryptBackup(file: Buffer, privatePem: string): Buffer {
  const { header, bodyStart } = readHeader(file);
  const key = privateDecrypt({ key: privatePem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(header.wrappedKey, "base64"));
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
  d.setAuthTag(file.subarray(file.length - 16));
  const plain = Buffer.concat([d.update(file.subarray(bodyStart, file.length - 16)), d.final()]);
  if (createHash("sha256").update(plain).digest("hex") !== header.plainSha256) throw new Error("backup content hash mismatch");
  return plain;
}

export function pgBin(name: string): string {
  return process.env.PG_BIN_DIR ? join(process.env.PG_BIN_DIR, name) : name;
}

async function run(cmd: string[], input?: Buffer): Promise<Buffer> {
  const p = Bun.spawn(cmd, { stdin: input ? new Blob([new Uint8Array(input)]) : "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} exited ${code}: ${err.trim().slice(0, 500)}`);
  return Buffer.from(out);
}

export function pgDump(databaseUrl: string): Promise<Buffer> {
  return run([pgBin("pg_dump"), "--format=custom", "--no-owner", "--no-privileges", "--dbname", databaseUrl]);
}

export async function pgRestore(dump: Buffer, databaseUrl: string): Promise<void> {
  await run([pgBin("pg_restore"), "--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction", "--dbname", databaseUrl], dump);
}

/** Row count and content digest per table: the restore comparison. */
export async function tableDigests(databaseUrl: string): Promise<Record<string, { rows: number; md5: string }>> {
  const db = new SQL(databaseUrl);
  try {
    const tables: { t: string }[] = await db`select tablename as t from pg_tables where schemaname = 'public' order by tablename`;
    const out: Record<string, { rows: number; md5: string }> = {};
    for (const { t } of tables) {
      const q = `select count(*)::int as rows, coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as md5 from "${t.replace(/"/g, '""')}" x`;
      const [r] = await db.unsafe(q);
      out[t] = { rows: r.rows, md5: r.md5 };
    }
    return out;
  } finally {
    await db.close();
  }
}

// backup_runs is written after the dump is taken, so it can never match the restored copy.
const NOT_COMPARED = new Set(["backup_runs"]);

export function diffDigests(a: Record<string, { rows: number; md5: string }>, b: Record<string, { rows: number; md5: string }>): string[] {
  const names = new Set([...Object.keys(a), ...Object.keys(b)].filter((n) => !NOT_COMPARED.has(n)));
  const diffs: string[] = [];
  for (const n of names) {
    const x = a[n];
    const y = b[n];
    if (!x || !y) diffs.push(`${n}: missing on ${x ? "restore" : "source"}`);
    else if (x.rows !== y.rows || x.md5 !== y.md5) diffs.push(`${n}: rows ${x.rows}→${y.rows}${x.md5 !== y.md5 ? ", content differs" : ""}`);
  }
  return diffs;
}
