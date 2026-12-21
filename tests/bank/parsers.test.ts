import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BankParseError, decodeBankText, parseBankFile, parseSignedMinor, withExternalIds } from "../../packages/domain/src/bank/index.ts";
import { parseMt940 } from "../../packages/domain/src/bank/mt940.ts";

const fx = (name: string) => new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", name)));
const pick = (r: { bookedOn: string; amountMinor: number; currency: string; counterparty: string; title: string; externalId: string | null }) => ({
  bookedOn: r.bookedOn,
  amountMinor: r.amountMinor,
  currency: r.currency,
  counterparty: r.counterparty,
  title: r.title,
  externalId: r.externalId,
});

describe("signed amounts", () => {
  test("dot and comma decimals, thousands, signs", () => {
    expect(parseSignedMinor("-1,234.56")).toBe(-123456);
    expect(parseSignedMinor("1 234,5")).toBe(123450);
    expect(parseSignedMinor("1500,00")).toBe(150000);
    expect(parseSignedMinor("+0.01")).toBe(1);
    expect(parseSignedMinor("0.00")).toBe(0);
    expect(() => parseSignedMinor("12.345")).toThrow();
    expect(() => parseSignedMinor("abc")).toThrow();
  });
});

describe("Revolut", () => {
  test("personal export: completed rows only, fee included, no bank id", () => {
    const f = parseBankFile(fx("revolut-personal.csv"));
    expect(f.format).toBe("revolut_personal");
    expect(f.rows.map(pick)).toEqual([
      { bookedOn: "2026-11-02", amountMinor: 100000, currency: "PLN", counterparty: "", title: "Top-Up by *0000", externalId: null },
      { bookedOn: "2026-11-04", amountMinor: -2000, currency: "PLN", counterparty: "", title: "Example Coffee", externalId: null },
      { bookedOn: "2026-11-05", amountMinor: -500, currency: "PLN", counterparty: "", title: "Example Parking", externalId: null },
      { bookedOn: "2026-11-05", amountMinor: -500, currency: "PLN", counterparty: "", title: "Example Parking", externalId: null },
      { bookedOn: "2026-11-06", amountMinor: -30100, currency: "PLN", counterparty: "", title: "To Anna Testowa", externalId: null },
    ]);
    expect(f.rows[1]!.line).toBe(3);
    expect(f.rows[1]!.raw.Description).toBe("Example Coffee");
  });

  test("business export: total amount, payer, reference, bank id", () => {
    const f = parseBankFile(fx("revolut-business.csv"));
    expect(f.format).toBe("revolut_business");
    expect(f.rows.map(pick)).toEqual([
      { bookedOn: "2026-11-10", amountMinor: 50000, currency: "EUR", counterparty: "Acme Example Ltd", title: "Payment from Acme Example Ltd FV/1/11/2026", externalId: "00000000-0000-4000-8000-000000000001" },
      { bookedOn: "2026-11-11", amountMinor: -2550, currency: "EUR", counterparty: "", title: "Example Cloud Hosting", externalId: "00000000-0000-4000-8000-000000000002" },
    ]);
  });
});

describe("Wise", () => {
  test("statement: DD-MM-YYYY dates, payer or payee or merchant, transfer id", () => {
    const f = parseBankFile(fx("wise.csv"));
    expect(f.format).toBe("wise");
    expect(f.rows.map(pick)).toEqual([
      { bookedOn: "2026-11-02", amountMinor: 20000, currency: "EUR", counterparty: "Example Client GmbH", title: "Received money from Example Client GmbH with reference INV-7", externalId: "TRANSFER-100000001" },
      { bookedOn: "2026-11-03", amountMinor: -1250, currency: "EUR", counterparty: "Example Train", title: "Card transaction of 12.50 EUR issued by Example Train", externalId: "CARD-100000002" },
      { bookedOn: "2026-11-04", amountMinor: -10000, currency: "EUR", counterparty: "Anna Testowa", title: "Sent money to Anna Testowa", externalId: "TRANSFER-100000003" },
    ]);
  });
});

describe("Millennium CSV", () => {
  test("Uznania and Obciążenia columns, settlement date, account number", () => {
    const f = parseBankFile(fx("millennium.csv"));
    expect(f.format).toBe("millennium_csv");
    expect(f.iban).toBe("PL35111111110000000000000001");
    expect(f.rows.map(pick)).toEqual([
      { bookedOn: "2026-11-02", amountMinor: 123000, currency: "PLN", counterparty: "Firma Przykładowa Sp. z o.o.", title: "Zapłata FV/2026/11/0001", externalId: null },
      { bookedOn: "2026-11-04", amountMinor: -4560, currency: "PLN", counterparty: "Przykładowy Sklep Żabka", title: "Zakupy spożywcze", externalId: null },
      { bookedOn: "2026-11-05", amountMinor: -10000, currency: "PLN", counterparty: "Anna Testowa", title: "Zwrot za bilety", externalId: null },
    ]);
  });

  test("a windows-1250 copy decodes to the same rows", () => {
    const f = parseBankFile(fx("millennium-cp1250.csv"));
    expect(f.encoding).toBe("windows-1250");
    expect(f.rows.map(pick)).toEqual(parseBankFile(fx("millennium.csv")).rows.map(pick));
  });
});

describe("MT940", () => {
  const expected = [
    { bookedOn: "2026-11-02", amountMinor: 150000, currency: "PLN", counterparty: "FIRMA PRZYKŁADOWA SPÓŁKA Z O.O.", title: "Zapłata za FV/2026/11/0001 usługi programistyczne listopad", externalId: "2611020000001" },
    { bookedOn: "2026-11-04", amountMinor: -25050, currency: "PLN", counterparty: "ANNA TESTOWA", title: "Czynsz za grudzień", externalId: "2611040000002" },
    { bookedOn: "2026-11-05", amountMinor: -10000, currency: "PLN", counterparty: "JAN ŻÓŁTY", title: "Zwrot błędnego uznania", externalId: "2611050000003" },
    { bookedOn: "2026-11-06", amountMinor: 4000, currency: "PLN", counterparty: "BANK", title: "Storno opłaty", externalId: "2611060000004" },
    { bookedOn: "2026-11-07", amountMinor: -999, currency: "PLN", counterparty: "", title: "Opłata za kartę", externalId: null },
  ];

  test("UTF-8: :61:/:86: pairs, C/D/RC/RD, comma decimal, multi-line :86:, ~ subfields", () => {
    const f = parseBankFile(fx("mt940-utf8.sta"));
    expect(f.format).toBe("mt940");
    expect(f.encoding).toBe("utf-8");
    expect(f.iban).toBe("PL35111111110000000000000001");
    expect(f.rows.map(pick)).toEqual(expected);
  });

  test("windows-1250 file gives the same rows", () => {
    const f = parseBankFile(fx("mt940-cp1250.sta"));
    expect(f.encoding).toBe("windows-1250");
    expect(f.rows.map(pick)).toEqual(expected);
  });

  test("a :61: with a bad amount names its line", () => {
    const text = ":20:X\n:25:/PL35111111110000000000000001\n:60F:C261031PLN0,00\n:61:2611020102CXX,00NTRFNONREF\n:86:~20x\n";
    let err: unknown;
    try {
      parseMt940(text);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BankParseError);
    expect((err as BankParseError).line).toBe(4);
  });
});

describe("encoding and layout", () => {
  test("UTF-8 wins when valid, windows-1250 otherwise, BOM stripped", () => {
    expect(decodeBankText(new Uint8Array([0xef, 0xbb, 0xbf, 0xc5, 0xbc]))).toEqual({ text: "ż", encoding: "utf-8" });
    expect(decodeBankText(new Uint8Array([0xbf, 0xb3]))).toEqual({ text: "żł", encoding: "windows-1250" });
  });

  test("an unknown header is an error naming line 1, not a best guess", () => {
    const bytes = new TextEncoder().encode("Date,Amount,Memo\n2026-11-01,10.00,x\n");
    expect(() => parseBankFile(bytes)).toThrow(BankParseError);
    try {
      parseBankFile(bytes);
    } catch (e) {
      expect((e as BankParseError).line).toBe(1);
    }
  });

  test("a bad date in a known layout names its line", () => {
    const bytes = new TextEncoder().encode("Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\nCARD_PAYMENT,Current,x,2026-13-45 10:00:00,Bad,-1.00,0.00,PLN,COMPLETED,0\n");
    try {
      parseBankFile(bytes);
      throw new Error("no error");
    } catch (e) {
      expect(e).toBeInstanceOf(BankParseError);
      expect((e as BankParseError).line).toBe(2);
    }
  });
});

describe("external ids", () => {
  test("bank ids kept; others get a stable hash with an ordinal for identical same-day rows", () => {
    const f = parseBankFile(fx("revolut-personal.csv"));
    const a = withExternalIds("acc-1", f.rows);
    const b = withExternalIds("acc-1", parseBankFile(fx("revolut-personal.csv")).rows);
    expect(a.length).toBe(5);
    expect(a.map((r) => r.externalId)).toEqual(b.map((r) => r.externalId));
    expect(new Set(a.map((r) => r.externalId)).size).toBe(a.length);
    expect(a[2]!.externalId).toMatch(/^h:[0-9a-f]{64}$/);
    expect(a[2]!.externalId).not.toBe(a[3]!.externalId);
    expect(withExternalIds("acc-2", f.rows)[0]!.externalId).not.toBe(a[0]!.externalId);
    const business = withExternalIds("acc-1", parseBankFile(fx("revolut-business.csv")).rows);
    expect(business[0]!.externalId).toBe("00000000-0000-4000-8000-000000000001");
  });

  test("the ordinal counts within the file, so an overlapping file gives the same ids", () => {
    const rows = parseBankFile(fx("revolut-personal.csv")).rows;
    const tail = withExternalIds("acc-1", rows.slice(2));
    const full = withExternalIds("acc-1", rows);
    expect(tail.length).toBe(3);
    expect(tail[0]!.externalId).toMatch(/^h:/);
    expect(tail.map((r) => r.externalId)).toEqual(full.slice(2).map((r) => r.externalId));
  });
});
