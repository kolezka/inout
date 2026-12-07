import { BankParseError, isoDate } from "./common.ts";

/** "2026-11-04", "2026-11-04 10:00:00", "04-11-2026" or "04.11.2026"; the time part is ignored. */
export function dateAt(text: string, line: number, field: string): string {
  const s = text.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$/.exec(s);
  let d = m ? isoDate(m[1]!, m[2]!, m[3]!) : null;
  if (!m) {
    m = /^(\d{2})[-.](\d{2})[-.](\d{4})(?:[ T].*)?$/.exec(s);
    d = m ? isoDate(m[3]!, m[2]!, m[1]!) : null;
  }
  if (!d) throw new BankParseError(`${field} is not a date: ${JSON.stringify(s)}`, line);
  return d;
}
