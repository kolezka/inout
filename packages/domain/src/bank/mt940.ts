// MT940 statement as Polish banks export it: :61: booking lines, each followed by :86: details, with ZBP-style
// ~NN subfields (~20 to ~25 title, ~32 and ~33 counterparty). Built from the SWIFT layout and the common Polish
// subfield convention; Bank Millennium's own specification was not read, so its variant is unconfirmed.
import { amountAt, BankParseError, isoDate, type BankRow } from "./common.ts";

const TAG = /^:(\d{2}[A-Z]?):(.*)$/;
const LINE61 = /^(\d{2})(\d{2})(\d{2})(\d{4})?(RC|RD|C|D)([A-Z])?(\d+,\d{0,2})([A-Z][A-Z0-9]{3})([^/]*)(?:\/\/(.*))?$/;

interface Field {
  tag: string;
  line: number;
  text: string;
}

function fields(text: string): Field[] {
  const out: Field[] = [];
  text.split(/\r?\n/).forEach((l, i) => {
    const m = TAG.exec(l);
    if (m) out.push({ tag: m[1]!, line: i + 1, text: m[2]! });
    else if (l.trim() === "-" || l.startsWith("{") || l.trim() === "") return;
    // Continuation lines are hard wraps of fixed-width subfields, so they are joined without a separator.
    else if (out.length) out[out.length - 1]!.text += out[out.length - 1]!.tag === "61" ? "\n" + l : l;
  });
  return out;
}

const tidy = (s: string) => s.replace(/\s+/g, " ").trim();

/** ~NN subfields of a :86: field; null when the field is free text. */
function subfields(text: string): Map<string, string> | null {
  if (!text.includes("~")) return null;
  const map = new Map<string, string>();
  const re = /~(\d{2})/g;
  const marks = [...text.matchAll(re)];
  marks.forEach((m, i) => map.set(m[1]!, text.slice(m.index! + 3, marks[i + 1]?.index ?? text.length)));
  return map;
}

function details(text: string): { title: string; counterparty: string } {
  const sub = subfields(text);
  if (!sub) return { title: tidy(text), counterparty: "" };
  const join = (keys: string[]) => tidy(keys.map((k) => sub.get(k) ?? "").join(""));
  return { title: join(["20", "21", "22", "23", "24", "25"]), counterparty: join(["32", "33"]) };
}

const realRef = (s: string | undefined) => {
  const v = (s ?? "").trim();
  return v && v.toUpperCase() !== "NONREF" ? v : null;
};

export function parseMt940(text: string): { iban: string | null; rows: BankRow[] } {
  const fs = fields(text);
  if (!fs.some((f) => f.tag === "61") && !fs.some((f) => f.tag === "20")) throw new BankParseError("Not an MT940 statement", 1);
  let iban: string | null = null;
  let currency: string | null = null;
  const rows: BankRow[] = [];
  for (let i = 0; i < fs.length; i++) {
    const f = fs[i]!;
    if (f.tag === "25") iban ??= f.text.replace(/^\//, "").replace(/\s/g, "") || null;
    if (f.tag === "60F" || f.tag === "60M") {
      const m = /^[CD]\d{6}([A-Z]{3})/.exec(f.text);
      if (!m) throw new BankParseError(`Invalid :${f.tag}: opening balance`, f.line);
      currency = m[1]!;
    }
    if (f.tag !== "61") continue;
    const first = f.text.split("\n")[0]!;
    const m = LINE61.exec(first);
    if (!m) throw new BankParseError(`Invalid :61: line: ${JSON.stringify(first)}`, f.line);
    if (!currency) throw new BankParseError(":61: before an opening balance with a currency", f.line);
    const [, yy, vm, vd, entry, mark, , amount, , custRef, bankRef] = m;
    const valueYear = 2000 + Number(yy);
    let bookedOn = isoDate(String(valueYear), vm!, vd!);
    if (entry) {
      const em = entry.slice(0, 2);
      // An entry date across New Year belongs to the neighbouring year.
      const year = vm === "12" && em === "01" ? valueYear + 1 : vm === "01" && em === "12" ? valueYear - 1 : valueYear;
      bookedOn = isoDate(String(year), em, entry.slice(2));
    }
    if (!bookedOn) throw new BankParseError(`Invalid date in :61: ${JSON.stringify(first)}`, f.line);
    const abs = amountAt(amount!, f.line);
    // RC reverses a credit (money leaves), RD reverses a debit (money comes back).
    const amountMinor = mark === "C" || mark === "RD" ? abs : -abs;
    const next = fs[i + 1];
    const info = next?.tag === "86" ? next.text : "";
    if (amountMinor === 0) continue;
    rows.push({
      line: f.line,
      externalId: realRef(bankRef) ?? realRef(custRef),
      bookedOn,
      amountMinor,
      currency,
      ...details(info),
      raw: { "61": f.text, "86": info },
    });
  }
  return { iban, rows };
}
