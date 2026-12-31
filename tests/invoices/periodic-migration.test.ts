import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate } from "../../scripts/migrate.ts";
import { freshDb } from "../helpers.ts";
import { invoiceDetail } from "../../apps/api/src/modules/invoices/service.ts";

test("029 does not infer a period, backfill income or rewrite an existing USD invoice or its submission", async () => {
  const { db, drop } = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), "inout-period-"));
  try {
    const all = join(import.meta.dir, "../../db/migrations");
    for (const f of readdirSync(all).filter(f => f < "029_")) copyFileSync(join(all, f), join(dir, f));
    await migrate(db, dir);
    const [buyer] = await db`insert into buyers (kind, name, country_code, address_line1) values ('foreign', 'Example', 'US', 'Test 2') returning id`;
    const [inv] = await db`insert into invoices (kind, environment, series_id, buyer_id, currency, issue_date, sale_date, due_date, notes)
      select 'vat', 'test', id, ${buyer.id}, 'USD', '2025-03-14', '2025-03-31', '2025-04-15', 'Monthly March 2025' from numbering_series where code = 'FV-TEST' returning id`;
    await db`insert into invoice_lines (invoice_id, position, name, unit, quantity, unit_net_price, vat_rate, net_minor, lump_sum_rate)
      values (${inv.id}, 1, 'Monthly service 03/2025', 'h', 1, 1000, 'np I', 100000, '12')`;
    await db`update invoices set status = 'issued', number = 'TEST-FV/1/2025', number_format = 'TEST-FV/{NR}/{RRRR}', number_reset = 'yearly',
      seller_snapshot = '{}'::jsonb, buyer_snapshot = '{}'::jsonb, totals_snapshot = '{"netMinor":100000,"grossMinor":100000,"vatMinor":0}'::jsonb,
      amount_due_minor = 100000, document_html = '<p>Historical</p>', document_sha256 = 'frozen', issued_at = now(),
      fx_rate = 4.1, fx_table_no = '050/A/NBP/2025', fx_date = '2025-03-13' where id = ${inv.id}`;
    await db`insert into ksef_submissions (invoice_id, environment, schema_code, xml, xml_sha256_b64) values (${inv.id}, 'test', 'FA (3)', '<Frozen/>', 'fixture')`;
    const read = async () => (await db`select to_jsonb(i) as invoice, to_jsonb(k) as submission from invoices i join ksef_submissions k on k.invoice_id = i.id where i.id = ${inv.id}`)[0];
    const before = await read();
    expect((await migrate(db)).applied).toContain("029_periodic_service_fx.sql");
    expect(await read()).toEqual({ ...before, invoice: { ...before.invoice, service_from: null, income_method: null, vat_fx_method: null, buyer_accounts_for_tax: null }, submission: { ...before.submission, reviewed_buyer_tax: null, offline_mode: false } });
    expect(await invoiceDetail(db, inv.id)).toMatchObject({ servicePeriod: null, income: null, pln: { netMinor: 410000 }, lumpSumTaxMinor: 49200 });
    expect(await db`select * from invoice_income_fx`).toHaveLength(0);
    expect((await migrate(db)).applied).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await drop();
  }
});
