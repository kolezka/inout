// Built-in category codes. The AI provider sees these as-is; any other code is aliased first.
export const BUILTIN_CATEGORY_CODES: ReadonlySet<string> = new Set([
  "food", "transport", "housing", "utilities", "health", "shopping", "entertainment", "business_costs", "other_expense",
  "salary", "sales", "other_income",
]);

export const CATEGORY_CODE_RE = /^[a-z][a-z0-9_]{1,31}$/;

const PL: Record<string, string> = { ą: "a", ć: "c", ę: "e", ł: "l", ń: "n", ó: "o", ś: "s", ź: "z", ż: "z" };

/** Turns a display name into a code base such as "czynsz_garaz". Always matches CATEGORY_CODE_RE. */
export function categoryCodeBase(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[ąćęłńóśźż]/g, (ch) => PL[ch]!)
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const prefixed = /^[a-z]/.test(s) ? s : `cat_${s}`.replace(/_+$/, "");
  // Leave room for a "_NN" suffix when the base is taken.
  return (prefixed.length < 2 ? "category" : prefixed).slice(0, 28).replace(/_+$/, "");
}
