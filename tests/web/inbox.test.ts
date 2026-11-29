import { describe, expect, test } from "bun:test";
import { buildTodos } from "../../apps/web/src/features/home/todo.ts";
import { parseHash, byDay, dayLabel } from "../../apps/web/src/lib/route.ts";

const money = (m: number) => `${(m / 100).toFixed(2)} zł`;
const TODAY = "2026-11-28";
const inv = (o: any) => ({ id: "i", status: "issued", kind: "vat", number: "FV/1", buyerName: "Kowalski", dueDate: "2026-12-10", remainingMinor: 0, ksefState: "accepted", ...o });

describe("Pulpit queue", () => {
  test("nothing to do yields an empty queue", () => {
    expect(buildTodos([], [inv({})], money, TODAY)).toEqual([]);
  });

  test("uncategorised entries link to the filtered Wpisy view and name the first three", () => {
    const u = ["Żabka", "Allegro", "Lidl", "Orlen"].map((m, i) => ({ id: String(i), merchant: m }));
    const [t] = buildTodos(u, [], money, TODAY);
    expect(t).toMatchObject({ id: "uncategorized", count: 4, href: "entries?f=uncategorized" });
    expect(t!.detail).toBe("Żabka, Allegro, Lidl i 1 inne");
  });

  test("overdue means issued, money still due and due date before today, not on it", () => {
    const list = [
      inv({ id: "a", number: "FV/A", dueDate: "2026-11-27", remainingMinor: 100 }),
      inv({ id: "b", dueDate: TODAY, remainingMinor: 100 }),
      inv({ id: "c", dueDate: "2026-11-01", remainingMinor: 0 }),
      inv({ id: "d", status: "draft", dueDate: "2026-11-01", remainingMinor: null }),
    ];
    const overdue = buildTodos([], list, money, TODAY).find((t) => t.id === "overdue");
    expect(overdue).toMatchObject({ count: 1, href: "invoices/a", tone: "bad" });
  });

  test("several overdue invoices link to the overdue filter with their sum", () => {
    const list = [inv({ id: "a", dueDate: "2026-11-01", remainingMinor: 100 }), inv({ id: "b", dueDate: "2026-11-02", remainingMinor: 250 })];
    const t = buildTodos([], list, money, TODAY).find((x) => x.id === "overdue")!;
    expect(t.href).toBe("invoices?f=overdue");
    expect(t.detail).toContain("3.50 zł");
  });

  test("drafts and KSeF problems are listed; queued or accepted KSeF is not", () => {
    const list = [
      inv({ id: "d", status: "draft", buyerName: "Nordic" }),
      inv({ id: "r", ksefState: "rejected", number: "FV/R" }),
      inv({ id: "n", ksefState: "needs_reconciliation", number: "FV/N" }),
      inv({ id: "q", ksefState: "queued" }),
    ];
    const ids = buildTodos([], list, money, TODAY).map((t) => t.id);
    expect(ids).toEqual(["drafts", "ksef"]);
    expect(buildTodos([], list, money, TODAY)[1]).toMatchObject({ count: 2, detail: "FV/R, FV/N", href: "invoices/r" });
  });
});

describe("hash routes", () => {
  test("tab, sub-path and query", () => {
    expect(parseHash("#invoices/abc/edit")).toEqual({ tab: "invoices", parts: ["abc", "edit"], query: {} });
    expect(parseHash("#entries?f=uncategorized")).toEqual({ tab: "entries", parts: [], query: { f: "uncategorized" } });
  });

  test("empty, unknown and the old #month link land on Pulpit without stray parts", () => {
    expect(parseHash("").tab).toBe("home");
    expect(parseHash("#nope/x")).toEqual({ tab: "home", parts: [], query: {} });
    expect(parseHash("#month").tab).toBe("home");
  });
});

describe("day grouping", () => {
  test("groups by the Warsaw day, not the UTC day", () => {
    // 23:30 UTC on 27 Nov is 00:30 on 28 Nov in Warsaw.
    const g = byDay([{ at: "2026-11-27T23:30:00Z" }, { at: "2026-11-27T22:30:00Z" }], (x) => x.at);
    expect(g.map((d) => [d.day, d.items.length])).toEqual([["2026-11-28", 1], ["2026-11-27", 1]]);
  });

  test("labels today and yesterday", () => {
    expect(dayLabel("2026-11-28", TODAY)).toBe("Dziś, 28 listopada");
    expect(dayLabel("2026-11-27", TODAY)).toBe("Wczoraj, 27 listopada");
    expect(dayLabel("2026-11-24", TODAY)).toBe("Wtorek, 24 listopada");
  });
});
