import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../helpers.ts";
import { migrate } from "../../scripts/migrate.ts";

test("027 rolls back conflicting numbers and preserves queued, in-flight and accepted rows on retry", async () => {
  const { db, drop } = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), "inout-upgrade-"));
  try {
    const all = join(import.meta.dir, "../../db/migrations");
    // Install 027 on top of the migrations already on main, including seller review, periodic FX and buyer tax.
    for (const f of readdirSync(all).filter(f => !f.startsWith("027_"))) copyFileSync(join(all, f), join(dir, f));
    await migrate(db, dir);
    const [buyer] = await db`insert into buyers (name, nip, tax_id, address_line1) values ('Synthetic', '7422265291', '7422265291', 'Test 2') returning id`;
    const [series] = await db`select id from numbering_series where code = 'FV-TEST'`;
    let n = 0;
    for (const state of ["queued", "submitted", "accepted", "accepted"]) {
      const [inv] = await db`insert into invoices (kind, environment, series_id, buyer_id, issue_date, sale_date, due_date)
        values ('vat', 'test', ${series.id}, ${buyer.id}, '2026-05-10', '2026-05-10', '2026-05-10') returning id`;
      await db`update invoices set status = 'issued', number = ${`TEST-FV/${++n}/2026`}, number_format = 'TEST-FV/{NR}/{RRRR}', number_reset = 'yearly',
        seller_snapshot = '{}', buyer_snapshot = '{}', totals_snapshot = '{}', amount_due_minor = 0, document_sha256 = 'abc', issued_at = now() where id = ${inv.id}`;
      const [sub] = await db`insert into ksef_submissions (invoice_id, environment, state, schema_code, xml, xml_sha256_b64, session_reference, invoice_reference, ksef_number)
        values (${inv.id}, 'test', ${state}, 'FA (3) 1-0E', ${`<test n="${n}"/>`}, 'test', ${state === "queued" ? null : `S${n}`},
          ${state === "queued" ? null : `I${n}`}, ${state === "accepted" ? "duplicate" : null}) returning id`;
      if (state !== "accepted") await db`insert into jobs (queue, payload, dedupe_key, attempts) values ('ksef', ${{ submissionId: sub.id }}, ${`ksef:${sub.id}`}, ${n - 1})`;
    }
    const snapshot = () => db`select to_jsonb(s) - 'delivery_method' - 'manual_submitted_at' as submission, to_jsonb(j) as job from ksef_submissions s
      left join jobs j on j.dedupe_key = 'ksef:' || s.id order by s.id`;
    await db`update jobs set seller_blocked_at = now() where queue = 'ksef' and attempts = 0`;
    const conflicted = await snapshot();
    await expect(migrate(db)).rejects.toThrow(/ksef_accepted_number/);
    expect(await db`select 1 from information_schema.columns where table_name = 'ksef_submissions' and column_name = 'delivery_method'`).toHaveLength(0);
    expect(await snapshot()).toEqual(conflicted);
    await db`update ksef_submissions set ksef_number = 'other' where invoice_reference = 'I4'`;
    const before = await snapshot();
    expect((await migrate(db)).applied).toEqual(["027_manual_ksef_confirmation.sql"]);
    expect(await snapshot()).toEqual(before);
    expect(await db`select 1 from ksef_submissions where delivery_method = 'automatic' and manual_submitted_at is null`).toHaveLength(4);
    expect((await migrate(db)).applied).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await drop();
  }
});
