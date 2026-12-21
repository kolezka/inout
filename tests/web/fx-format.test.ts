import { describe, expect, test } from "bun:test";
import { fxRateText, plDate } from "../../apps/web/src/lib/api.ts";

describe("exchange-rate formatting in the UI", () => {
  test("Polish decimal comma for the rate and DD.MM.YYYY dates", () => {
    expect(fxRateText("4.0176")).toBe("4,0176");
    expect(plDate("2026-11-27")).toBe("27.11.2026");
  });
});
