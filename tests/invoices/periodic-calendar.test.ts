import { expect, test } from "bun:test";
import { tableDay } from "../../apps/api/src/modules/invoices/periodic-fx.ts";

test("expected NBP publication day skips weekends, floating holidays and Christmas Eve from 2025", () => {
  expect(tableDay("2025-03-31")).toBe("2025-03-28");
  expect(tableDay("2025-04-22")).toBe("2025-04-18");
  expect(tableDay("2025-06-20")).toBe("2025-06-18");
  expect(tableDay("2024-12-27")).toBe("2024-12-24");
  expect(tableDay("2025-12-29")).toBe("2025-12-23");
  expect(tableDay("2026-01-02")).toBe("2025-12-31");
  expect(tableDay("2026-11-12")).toBe("2026-11-10");
});
