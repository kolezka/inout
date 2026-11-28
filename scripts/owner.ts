// Local owner management. Run on the server host only; there is no HTTP signup.
//   bun run owner create <username>        (password read from stdin or INOUT_OWNER_PASSWORD)
//   bun run owner reset-password           (recovery: sets a new password, revokes all sessions)
//   bun run owner revoke-sessions
//   bun run owner revoke-devices
import { createDb } from "../apps/api/src/db.ts";
import { hashPassword, validateNewPassword } from "../apps/api/src/modules/auth/tokens.ts";

async function readPassword(): Promise<string> {
  const env = process.env.INOUT_OWNER_PASSWORD;
  if (env) return env;
  process.stderr.write("New password (input is read from stdin): ");
  for await (const line of console) return line.trim();
  return "";
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const db = createDb(url, { max: 1 });
  try {
    if (cmd === "create") {
      if (!arg || !/^[a-zA-Z0-9._-]{3,100}$/.test(arg)) throw new Error("usage: owner create <username>");
      const [exists] = await db`select 1 from owner where id = 1`;
      if (exists) throw new Error("Owner already exists; use reset-password");
      const pw = await readPassword();
      const err = validateNewPassword(pw);
      if (err) throw new Error(err);
      await db`insert into owner (id, username, password_hash) values (1, ${arg}, ${await hashPassword(pw)})`;
      console.log(`owner "${arg}" created`);
    } else if (cmd === "ensure") {
      // Idempotent bootstrap for platforms without a shell: creates the owner from env once, then does nothing.
      const [exists] = await db`select username from owner where id = 1`;
      const username = process.env.INOUT_OWNER_USERNAME;
      if (exists) console.log(`owner "${exists.username}" exists; nothing to do`);
      else if (!username || !process.env.INOUT_OWNER_PASSWORD) console.log("no owner yet; set INOUT_OWNER_USERNAME and INOUT_OWNER_PASSWORD to create one");
      else {
        if (!/^[a-zA-Z0-9._-]{3,100}$/.test(username)) throw new Error("INOUT_OWNER_USERNAME is invalid");
        const err = validateNewPassword(process.env.INOUT_OWNER_PASSWORD);
        if (err) throw new Error(err);
        await db`insert into owner (id, username, password_hash) values (1, ${username}, ${await hashPassword(process.env.INOUT_OWNER_PASSWORD)}) on conflict (id) do nothing`;
        console.log(`owner "${username}" created`);
      }
    } else if (cmd === "reset-password") {
      const pw = await readPassword();
      const err = validateNewPassword(pw);
      if (err) throw new Error(err);
      const rows = await db`update owner set password_hash = ${await hashPassword(pw)}, password_changed_at = now() where id = 1 returning username`;
      if (!rows.length) throw new Error("No owner yet; use create");
      const s = await db`update sessions set revoked_at = now() where revoked_at is null returning id`;
      await db`delete from login_attempts`;
      console.log(`password reset; ${s.length} session(s) revoked`);
    } else if (cmd === "revoke-sessions") {
      const s = await db`update sessions set revoked_at = now() where revoked_at is null returning id`;
      console.log(`${s.length} session(s) revoked`);
    } else if (cmd === "revoke-devices") {
      const s = await db`update device_credentials set revoked_at = now() where revoked_at is null returning id`;
      console.log(`${s.length} device credential(s) revoked`);
    } else {
      console.error("usage: owner create <username> | reset-password | revoke-sessions | revoke-devices");
      process.exitCode = 2;
    }
  } finally {
    await db.close();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
