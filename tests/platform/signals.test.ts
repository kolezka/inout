// M7 operational signals: stuck KSeF delivery, job age and backup freshness. No financial data in the response.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { setup, type TestCtx } from "../helpers.ts";

let ctx: TestCtx;
let now = new Date("2026-11-28T12:00:00Z");
beforeAll(async () => {
  ctx = await setup({ now: () => now });
});
afterAll(() => ctx.close());

const signals = async () => {
  const r = await ctx.app.fetch(new Request("http://inout.test/health/signals"));
  return { status: r.status, body: (await r.json()) as any };
};

test("no backup yet is reported as stale, not as fine", async () => {
  const s = await signals();
  expect(s.status).toBe(503);
  expect(s.body.backup.lastAt).toBeNull();
  expect(s.body.backup.stale).toBe(true);
  expect(s.body.problems).toContain("backup_stale");
});

test("fresh verified backup and an idle queue are healthy", async () => {
  await ctx.db`insert into backup_runs (file_name, sha256, bytes, verified, at) values ('a.inoutbak', 'x', 1, true, ${new Date("2026-11-28T03:00:00Z")})`;
  const s = await signals();
  expect(s.body.backup.stale).toBe(false);
  expect(s.body.backup.ageHours).toBe(9);
  expect(s.body.jobs.oldestPendingSeconds).toBeNull();
  expect(s.body.problems).toEqual([]);
  expect(s.status).toBe(200);
});

test("old pending job, a held job and a stuck running job are flagged", async () => {
  await ctx.db`insert into jobs (queue, payload, state, run_at, created_at) values ('ksef', '{}', 'pending', ${new Date("2026-11-28T11:00:00Z")}, ${new Date("2026-11-28T11:00:00Z")})`;
  await ctx.db`insert into jobs (queue, payload, state) values ('ksef', '{}', 'held')`;
  await ctx.db`insert into jobs (queue, payload, state, locked_at, locked_by) values ('ksef', '{}', 'running', ${new Date("2026-11-28T11:40:00Z")}, 'w1')`;
  const s = await signals();
  expect(s.body.jobs.oldestPendingSeconds).toBe(3600);
  expect(s.body.jobs.held).toBe(1);
  expect(s.body.jobs.stuckRunning).toBe(1);
  expect(s.body.problems).toEqual(expect.arrayContaining(["jobs_delayed", "jobs_held", "jobs_stuck"]));
  expect(s.status).toBe(503);
  expect(JSON.stringify(s.body)).not.toMatch(/payload|amount|nip/i);
});

test("backup older than 36 hours is stale", async () => {
  await ctx.db`delete from jobs`;
  now = new Date("2026-11-29T16:00:00Z");
  const s = await signals();
  expect(s.body.backup.ageHours).toBe(37);
  expect(s.body.backup.stale).toBe(true);
  expect(s.body.problems).toEqual(["backup_stale"]);
});
