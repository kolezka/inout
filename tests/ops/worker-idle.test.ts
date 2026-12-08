import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function cpuClock(pid: number): () => number {
  if (process.platform === "linux") {
    const hz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
    if (!(hz > 0)) throw new Error(`Invalid CLK_TCK: ${hz}`);
    return () => {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command in parentheses may contain spaces. utime and stime are fields 14 and 15.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return (Number(fields[11]) + Number(fields[12])) * 1000 / hz;
    };
  }
  return () => {
    const time = execFileSync("ps", ["-p", String(pid), "-o", "time="], { encoding: "utf8" }).trim();
    const match = /^(\d+):(\d+\.\d+)$/.exec(time);
    if (!match) throw new Error(`Unexpected ps CPU time: ${time}`);
    return (Number(match[1]) * 60 + Number(match[2])) * 1000;
  };
}

const supported = process.platform === "linux" || process.platform === "darwin";
test.skipIf(!supported)(`disabled worker idles below 10% of a core and exits on SIGTERM${supported ? "" : ` (no child CPU clock for ${process.platform})`}`, async () => {
  const worker = Bun.spawn([process.execPath, "--no-env-file", "run", join(import.meta.dir, "../../apps/worker/src/ksef.ts")], {
    env: { DATABASE_URL: "postgres://127.0.0.1:1/unused" }, stdout: "pipe", stderr: "inherit",
  });
  try {
    await Bun.sleep(1000);
    expect(worker.exitCode).toBeNull();
    const cpuMs = cpuClock(worker.pid);
    const start = performance.now();
    const before = cpuMs();
    await Bun.sleep(2000);
    const used = cpuMs() - before;
    const percent = 100 * used / (performance.now() - start);
    expect(percent).toBeGreaterThanOrEqual(0);
    expect(percent).toBeLessThan(10);

    worker.kill("SIGTERM");
    expect(await Promise.race([worker.exited, Bun.sleep(2000).then(() => "timeout")])).toBe(0);
    expect(await new Response(worker.stdout).text()).toContain('"event":"worker_disabled"');
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await worker.exited;
  }
});
