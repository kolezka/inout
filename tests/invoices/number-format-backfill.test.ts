import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { freshDb } from "../helpers.ts";
import { migrate } from "../../scripts/migrate.ts";
import type { Db } from "../../apps/api/src/db.ts";
import { formatInvoiceNumber, numberingPeriod } from "../../packages/domain/src/invoices.ts";

const DIR = join(import.meta.dir, "../../db/migrations");
let db: Db;
let drop: () => Promise<void>;
let before: string;

/** An issued row as the app wrote it before 023: a draft, then the issue update. */
async function issuedRow(series: string, number: string, issueDate: string, origin = "app") {
  const [b] = await db`select id from buyers limit 1`;
  const [s] = await db`select id from numbering_series where code = ${series}`;
  const [inv] = await db`insert into invoices (kind, environment, series_id, origin, buyer_id, issue_date, sale_date, due_date)
    values ('vat', ${series.endsWith("TEST") ? "test" : "prod"}, ${origin === "app" ? s.id : null}, ${origin}, ${b.id}, ${issueDate}, ${issueDate}, ${issueDate}) returning id`;
  await db`update invoices set status = 'issued', number = ${number}, seller_snapshot = '{}'::jsonb, buyer_snapshot = '{}'::jsonb, totals_snapshot = '{}'::jsonb,
    amount_due_minor = 0, document_sha256 = 'x', issued_at = now() where id = ${inv.id}`;
  return inv.id as string;
}

beforeAll(async () => {
  ({ db, drop } = await freshDb());
  before = mkdtempSync(join(tmpdir(), "inout-mig-"));
  for (const f of readdirSync(DIR).filter((f) => f < "023_")) copyFileSync(join(DIR, f), join(before, f));
  await migrate(db, before);
  await db`insert into buyers (name, nip, tax_id, address_line1) values ('Nabywca', '7422265291', '7422265291', 'ul. Inna 2')`;
});
afterAll(async () => {
  rmSync(before, { recursive: true, force: true });
  await drop();
});

describe("migration 023 backfills the number format of issued invoices", () => {
  test("yearly and monthly series get their legacy template; drafts and imported invoices stay null", async () => {
    await db`update numbering_series set reset = 'monthly' where code = 'FV'`;
    const yearly = await issuedRow("FV-TEST", "TEST-FV/7/2026", "2026-05-10");
    const monthly = await issuedRow("FV", "FV/3/05/2026", "2026-05-10");
    const imported = await issuedRow("FV-TEST", "OBCA/1/2026", "2026-05-10", "imported");
    const [b] = await db`select id from buyers limit 1`;
    const [s] = await db`select id from numbering_series where code = 'FV-TEST'`;
    const [draft] = await db`insert into invoices (kind, environment, series_id, buyer_id, issue_date, sale_date, due_date) values ('vat', 'test', ${s.id}, ${b.id}, '2026-05-10', '2026-05-10', '2026-05-10') returning id`;

    const r = await migrate(db);
    expect(r.applied.filter((f) => f >= "023_")).toContain("023_invoice_number_format.sql");

    const rows = await db`select id, number, issue_date::text as d, number_format, number_reset from invoices`;
    const by = (id: string) => rows.find((x: any) => x.id === id);
    expect(by(yearly)).toMatchObject({ number_format: "TEST-FV/{NR}/{RRRR}", number_reset: "yearly" });
    expect(by(monthly)).toMatchObject({ number_format: "FV/{NR}/{MM}/{RRRR}", number_reset: "monthly" });
    expect(by(imported)).toMatchObject({ number_format: null, number_reset: null });
    expect(by(draft.id)).toMatchObject({ number_format: null, number_reset: null });
    // The backfilled template reproduces the stored number.
    for (const id of [yearly, monthly]) {
      const x = by(id);
      const seq = Number(String(x.number).split("/")[1]);
      expect(formatInvoiceNumber({ format: x.number_format, reset: x.number_reset }, x.d, seq)).toBe(x.number);
      expect(numberingPeriod({ reset: x.number_reset }, x.d)).toBeTruthy();
    }
    // The freeze is back on after the backfill.
    const err = await db`update invoices set notes = 'x' where id = ${yearly}`.then(() => "ok", (e: any) => String(e.message));
    expect(err).toMatch(/is issued and frozen/);
  });
});
