// Local PostgreSQL without Docker, for development and tests.
// Production and the Compose stack use the official postgres image instead.
import EmbeddedPostgres from "embedded-postgres";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";

export interface DevPg {
  url: (db: string) => string;
  createDatabase: (name: string) => Promise<void>;
  dropDatabase: (name: string) => Promise<void>;
  stop: () => Promise<void>;
  port: number;
}

export async function startDevPg(opts: { dir: string; port: number; password: string; persistent?: boolean }): Promise<DevPg> {
  await mkdir(opts.dir, { recursive: true });
  const pg = new EmbeddedPostgres({
    databaseDir: opts.dir,
    user: "inout",
    password: opts.password,
    port: opts.port,
    persistent: opts.persistent ?? true,
    onLog: () => {},
    onError: () => {},
  });
  const initialised = await Bun.file(join(opts.dir, "PG_VERSION")).exists();
  if (!initialised) await pg.initialise();
  await pg.start();
  // start() can resolve before the server accepts TCP connections; wait so callers never race it.
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const sock = await Bun.connect({ hostname: "127.0.0.1", port: opts.port, socket: { data() {} } });
      sock.end();
      break;
    } catch (e) {
      if (Date.now() > deadline) throw new Error(`embedded postgres on port ${opts.port} did not accept connections: ${(e as Error).message}`);
      await Bun.sleep(100);
    }
  }
  return {
    port: opts.port,
    url: (db) => `postgres://inout:${encodeURIComponent(opts.password)}@127.0.0.1:${opts.port}/${db}`,
    createDatabase: (n) => pg.createDatabase(n),
    dropDatabase: (n) => pg.dropDatabase(n),
    stop: () => pg.stop(),
  };
}

if (import.meta.main) {
  const port = Number(process.env.DEV_PG_PORT ?? 55432);
  const password = process.env.DEV_PG_PASSWORD;
  if (!password) {
    console.error("Set DEV_PG_PASSWORD (any local value) before starting the dev database");
    process.exit(2);
  }
  const dir = join(import.meta.dir, "..", ".data", "pg");
  const pg = await startDevPg({ dir, port, password });
  try {
    await pg.createDatabase("inout");
  } catch {
    // already exists
  }
  console.log(`dev postgres on 127.0.0.1:${port}, database "inout". Ctrl+C to stop.`);
  const stop = async () => {
    await pg.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise(() => {});
}
