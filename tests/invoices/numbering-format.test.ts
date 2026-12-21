import { describe, expect, test } from "bun:test";
import { formatInvoiceNumber, InvoiceRuleError, legacyNumberFormat, numberingPeriod, parseNumberFormat, validateNumberFormat } from "../../packages/domain/src/invoices.ts";

// The fixed output of formatInvoiceNumber before formats existed.
const oldFormat = (prefix: string, reset: "yearly" | "monthly", issueDate: string, seq: number) =>
  reset === "monthly" ? `${prefix}/${seq}/${issueDate.slice(5, 7)}/${issueDate.slice(0, 4)}` : `${prefix}/${seq}/${issueDate.slice(0, 4)}`;

const rejects = (f: () => unknown, field: string, message: RegExp) => {
  let err: unknown;
  try {
    f();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(InvoiceRuleError);
  expect((err as InvoiceRuleError).field).toBe(field);
  expect((err as InvoiceRuleError).message).toMatch(message);
};

describe("invoice number format", () => {
  test("migrated formats give the same numbers as before, yearly and monthly", () => {
    for (const prefix of ["FV", "KOR", "TEST-FV", "TEST-KOR", "A_b-9/X"]) {
      for (const reset of ["yearly", "monthly"] as const) {
        const format = legacyNumberFormat(prefix, reset);
        expect(() => validateNumberFormat(format, reset)).not.toThrow();
        for (const [date, seq] of [["2026-01-05", 1], ["2026-03-31", 7], ["2027-12-01", 1234]] as const) {
          expect(formatInvoiceNumber({ format, reset }, date, seq)).toBe(oldFormat(prefix, reset, date, seq));
        }
      }
    }
    expect(legacyNumberFormat("FV", "yearly")).toBe("FV/{NR}/{RRRR}");
    expect(legacyNumberFormat("FV", "monthly")).toBe("FV/{NR}/{MM}/{RRRR}");
  });

  test("tokens and zero padding", () => {
    const s = (format: string) => ({ format, reset: "yearly" as const });
    expect(formatInvoiceNumber(s("FV/{NR:4}/{MM}/{RR}"), "2026-03-09", 7)).toBe("FV/0007/03/26");
    expect(formatInvoiceNumber(s("{RRRR}.{MM}.{NR:1}"), "2026-11-09", 42)).toBe("2026.11.42");
    expect(formatInvoiceNumber(s("{NR:9}_{RRRR}"), "2026-11-09", 5)).toBe("000000005_2026");
    // Padding is a minimum width, never a truncation.
    expect(formatInvoiceNumber(s("{NR:2}/{RRRR}"), "2026-11-09", 12345)).toBe("12345/2026");
    expect(formatInvoiceNumber({ format: "F-{NR}", reset: "never" }, "2026-11-09", 3)).toBe("F-3");
  });

  test("periods: yearly, monthly and never", () => {
    expect(numberingPeriod({ reset: "yearly" }, "2026-03-09")).toBe("2026");
    expect(numberingPeriod({ reset: "monthly" }, "2026-03-09")).toBe("2026-03");
    expect(numberingPeriod({ reset: "never" }, "2026-03-09")).toBe("all");
    expect(numberingPeriod({ reset: "never" }, "2031-12-31")).toBe("all");
  });

  test("parse splits literals and tokens", () => {
    expect(parseNumberFormat("FV/{NR:3}-{RR}")).toEqual([{ literal: "FV/" }, { token: "NR", pad: 3 }, { literal: "-" }, { token: "RR" }]);
  });

  test("rejects unknown tokens, bad characters, bad padding and length", () => {
    rejects(() => validateNumberFormat("FV/{NR}/{DD}/{RRRR}", "yearly"), "format", /Unknown token \{DD\}/);
    rejects(() => validateNumberFormat("FV/{nr}/{RRRR}", "yearly"), "format", /Unknown token/);
    rejects(() => validateNumberFormat("FV/{NR:0}/{RRRR}", "yearly"), "format", /Unknown token/);
    rejects(() => validateNumberFormat("FV/{NR:10}/{RRRR}", "yearly"), "format", /Unknown token/);
    rejects(() => validateNumberFormat("FV {NR}/{RRRR}", "yearly"), "format", /not allowed/);
    rejects(() => validateNumberFormat("FV/{NR}/{RRRR}#", "yearly"), "format", /not allowed/);
    rejects(() => validateNumberFormat("FV/{NR/{RRRR}", "yearly"), "format", /Unknown token/);
    rejects(() => validateNumberFormat("FV/{NR}/{RRRR", "yearly"), "format", /Unclosed/);
    rejects(() => validateNumberFormat("FV}/{NR}/{RRRR}", "yearly"), "format", /not allowed/);
    rejects(() => validateNumberFormat("", "yearly"), "format", /required/);
    rejects(() => validateNumberFormat(`${"A".repeat(55)}/{NR}/{RR}`, "yearly"), "format", /at most 64/);
    expect(() => validateNumberFormat(`${"A".repeat(54)}/{NR}/{RR}`, "yearly")).not.toThrow();
  });

  test("requires exactly one NR token", () => {
    rejects(() => validateNumberFormat("FV/{RRRR}", "yearly"), "format", /exactly one \{NR\}/);
    rejects(() => validateNumberFormat("FV/{NR}/{NR:3}/{RRRR}", "yearly"), "format", /exactly one \{NR\}/);
  });

  test("the reset decides which date tokens are required", () => {
    rejects(() => validateNumberFormat("FV/{NR}", "yearly"), "format", /yearly series/);
    rejects(() => validateNumberFormat("FV/{NR}/{MM}", "yearly"), "format", /yearly series/);
    expect(() => validateNumberFormat("FV/{NR}/{RR}", "yearly")).not.toThrow();
    rejects(() => validateNumberFormat("FV/{NR}/{RRRR}", "monthly"), "format", /monthly series/);
    rejects(() => validateNumberFormat("FV/{NR}/{MM}", "monthly"), "format", /monthly series/);
    expect(() => validateNumberFormat("FV/{NR}/{MM}/{RR}", "monthly")).not.toThrow();
    expect(() => validateNumberFormat("FV/{NR}", "never")).not.toThrow();
    expect(() => validateNumberFormat("FV/{NR}/{RRRR}", "never")).not.toThrow();
    rejects(() => validateNumberFormat("FV/{NR}", "weekly" as any), "reset", /reset/);
  });

  test("sequence must be a positive integer", () => {
    expect(() => formatInvoiceNumber({ format: "{NR}", reset: "never" }, "2026-01-01", 0)).toThrow(InvoiceRuleError);
    expect(() => formatInvoiceNumber({ format: "{NR}", reset: "never" }, "2026-01-01", 1.5)).toThrow(InvoiceRuleError);
  });
});
