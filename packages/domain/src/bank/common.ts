// Shared pieces of the bank file parsers. Pure: no I/O, no database.

export class BankParseError extends Error {
  constructor(
    message: string,
    public line: number,
  ) {
    super(`Line ${line}: ${message}`);
    this.name = "BankParseError";
  }
}

export interface BankRow {
  /** 1-based line in the file where the row starts. */
  line: number;
  /** The bank's own id when the file has one; filled with a hash by withExternalIds otherwise. */
  externalId: string | null;
  bookedOn: string;
  /** Signed: income positive, expense negative. */
  amountMinor: number;
  currency: string;
  counterparty: string;
  title: string;
  raw: Record<string, string>;
}

export type BankFormat = "revolut_personal" | "revolut_business" | "wise" | "millennium_csv" | "mt940";

export interface ParsedBankFile {
  format: BankFormat;
  encoding: "utf-8" | "windows-1250";
  /** Account number the file names, when it names one. */
  iban: string | null;
  rows: BankRow[];
}

/** UTF-8 when the bytes are valid UTF-8, else windows-1250 (what Polish banks use for MT940). */
export function decodeBankText(bytes: Uint8Array): { text: string; encoding: "utf-8" | "windows-1250" } {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes), encoding: "utf-8" };
  } catch {
    return { text: new TextDecoder("windows-1250").decode(bytes), encoding: "windows-1250" };
  }
}

/** "-1,234.56", "1 234,56", "+0.01" into signed minor units. More than two decimals is an error, never rounded. */
export function parseSignedMinor(input: string): number {
  let s = input.trim().replace(/[\s  ']/g, "");
  let sign = 1;
  if (s.startsWith("-")) {
    sign = -1;
    s = s.slice(1);
  } else if (s.startsWith("+")) s = s.slice(1);
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    const dec = lastComma > lastDot ? "," : ".";
    s = s.split(dec === "," ? "." : ",").join("").replace(",", ".");
  } else if (lastComma >= 0) s = s.replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error(`Invalid amount: ${input}`);
  const [whole, frac = ""] = s.split(".");
  const minor = BigInt(whole!) * 100n + BigInt((frac + "00").slice(0, 2));
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Amount too large: ${input}`);
  return sign * Number(minor);
}

/** Calendar date check, so "2026-02-30" is refused instead of rolling over. */
export function isoDate(y: string, m: string, d: string): string | null {
  const s = `${y}-${m}-${d}`;
  const t = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === s ? s : null;
}

export function amountAt(text: string, line: number): number {
  try {
    return parseSignedMinor(text);
  } catch (e) {
    throw new BankParseError((e as Error).message, line);
  }
}

export interface CsvTable {
  header: string[];
  /** Data records with the line each starts on. */
  records: { line: number; cells: string[] }[];
}

/** RFC 4180 with the delimiter guessed from the header line (comma or semicolon). */
export function parseCsv(text: string): CsvTable {
  const src = text.replace(/^﻿/, "");
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const delim = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  const out: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let start = 1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else {
        if (ch === "\n") line++;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === "") quoted = true;
    else if (ch === delim) {
      cells.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      cells.push(cell);
      if (cells.some((c) => c.trim() !== "")) out.push({ line: start, cells });
      cells = [];
      cell = "";
      line++;
      start = line;
    } else cell += ch;
  }
  if (quoted) throw new BankParseError("Unclosed quote", start);
  cells.push(cell);
  if (cells.some((c) => c.trim() !== "")) out.push({ line: start, cells });
  const [head, ...records] = out;
  return { header: (head?.cells ?? []).map((h) => h.trim()), records };
}

/** Header name to value for one record; a record with a different cell count is an error. */
export function recordMap(t: CsvTable, r: { line: number; cells: string[] }): Record<string, string> {
  if (r.cells.length !== t.header.length) throw new BankParseError(`Expected ${t.header.length} columns, found ${r.cells.length}`, r.line);
  return Object.fromEntries(t.header.map((h, i) => [h, r.cells[i]!.trim()]));
}

export const hasColumns = (header: string[], need: readonly string[]) => need.every((n) => header.includes(n));

export const joinText = (...parts: (string | undefined)[]) => parts.map((p) => (p ?? "").trim()).filter(Boolean).join(" ");
