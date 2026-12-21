import type { Db } from "../../db.ts";
import { fail } from "../../../../../packages/contracts/src/index.ts";
import { formatInvoiceNumber, NUMBERING_RESETS, numberingPeriod, validateNumberFormat, type NumberingReset, type SeriesFormat } from "../../../../../packages/domain/src/invoices.ts";
import { lockNumbering, rule, seriesFor, type Env3 } from "./service.ts";

export type SeriesKind = "vat" | "correction";
export const SERIES_KINDS: readonly SeriesKind[] = ["vat", "correction"];
export const NEXT_NUMBER_MAX = 999_999_999;
const SCAN = 1000;
const NO_FREE = `No free number among the next ${SCAN} from the next number; set a higher next number or another format`;

/** First number from `from` on that no invoice of the environment holds yet, or null; the issue step skips the same way. */
async function firstFree(db: Db, env: Env3, s: SeriesFormat, date: string, from: number): Promise<string | null> {
  for (let n = from; n < from + SCAN; n++) {
    const number = formatInvoiceNumber(s, date, n);
    const [taken] = await db`select 1 from invoices where environment = ${env} and number = ${number}`;
    if (!taken) return number;
  }
  return null;
}

async function nextOf(db: Db, seriesId: string, period: string): Promise<number> {
  const [ctr] = await db`select last_value from numbering_counters where series_id = ${seriesId} and period = ${period}`;
  return (ctr ? Number(ctr.last_value) : 0) + 1;
}

async function seriesView(db: Db, env: Env3, kind: SeriesKind, today: string) {
  const s = await seriesFor(db, kind, env);
  const period = numberingPeriod(s, today);
  const nextNumber = await nextOf(db, s.id, period);
  // Reading the settings never fails on the scan, so the owner can still open the page and fix it.
  const preview = await firstFree(db, env, s, today, nextNumber);
  return { kind, code: s.code as string, format: s.format as string, reset: s.reset as NumberingReset, period, nextNumber, preview, previewError: preview ? null : NO_FREE };
}

export async function numberingView(db: Db, env: Env3, today: string) {
  return { environment: env, today, series: await Promise.all(SERIES_KINDS.map((k) => seriesView(db, env, k, today))) };
}

export interface NumberingInput {
  format: string;
  reset: NumberingReset;
  /** Sequence value the next invoice of today's period gets. Omitted keeps the counter. */
  nextNumber?: number;
}

export function parseNumberingInput(o: Record<string, unknown>): NumberingInput {
  if (typeof o.format !== "string") throw fail("validation_failed", "format is required", 400, { field: "format" });
  if (typeof o.reset !== "string" || !NUMBERING_RESETS.includes(o.reset as NumberingReset)) throw fail("validation_failed", "reset must be yearly, monthly or never", 400, { field: "reset" });
  const format = o.format.trim();
  const reset = o.reset as NumberingReset;
  rule(() => validateNumberFormat(format, reset));
  const next = o.nextNumber;
  if (next !== undefined && next !== null && (typeof next !== "number" || !Number.isInteger(next) || next < 1 || next > NEXT_NUMBER_MAX))
    throw fail("validation_failed", `nextNumber must be a whole number from 1 to ${NEXT_NUMBER_MAX}`, 400, { field: "nextNumber" });
  return { format, reset, ...(typeof next === "number" ? { nextNumber: next } : {}) };
}

/** Issued invoices keep their numbers: only the series template and the counter of today's period change. */
export async function updateNumbering(db: Db, env: Env3, kind: SeriesKind, input: NumberingInput, today: string) {
  await db.begin(async (tx) => {
    await lockNumbering(tx, env);
    const s = await seriesFor(tx, kind, env);
    await tx`update numbering_series set format = ${input.format}, reset = ${input.reset} where id = ${s.id}`;
    const period = numberingPeriod(input, today);
    if (input.nextNumber !== undefined) {
      await tx`insert into numbering_counters (series_id, period, last_value) values (${s.id}, ${period}, ${input.nextNumber - 1})
        on conflict (series_id, period) do update set last_value = excluded.last_value`;
    }
    // Checked before commit: a change that leaves no number to issue is not saved.
    if (!(await firstFree(tx, env, input, today, input.nextNumber ?? (await nextOf(tx, s.id, period))))) throw fail("conflict", NO_FREE, 409, { field: "nextNumber" });
  });
  return numberingView(db, env, today);
}
