// Amount in words for the "Słownie" / "In words" line: whole units in words, minor units as NN/100.

const PL_ONES = ["", "jeden", "dwa", "trzy", "cztery", "pięć", "sześć", "siedem", "osiem", "dziewięć"];
const PL_TEENS = ["dziesięć", "jedenaście", "dwanaście", "trzynaście", "czternaście", "piętnaście", "szesnaście", "siedemnaście", "osiemnaście", "dziewiętnaście"];
const PL_TENS = ["", "", "dwadzieścia", "trzydzieści", "czterdzieści", "pięćdziesiąt", "sześćdziesiąt", "siedemdziesiąt", "osiemdziesiąt", "dziewięćdziesiąt"];
const PL_HUNDREDS = ["", "sto", "dwieście", "trzysta", "czterysta", "pięćset", "sześćset", "siedemset", "osiemset", "dziewięćset"];
// [one, few (2-4), many]
const PL_SCALES: [string, string, string][] = [
  ["", "", ""],
  ["tysiąc", "tysiące", "tysięcy"],
  ["milion", "miliony", "milionów"],
  ["miliard", "miliardy", "miliardów"],
  ["bilion", "biliony", "bilionów"],
];

const EN_ONES = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const EN_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const EN_SCALES = ["", "thousand", "million", "billion", "trillion"];

function plTriple(n: number): string[] {
  const h = Math.floor(n / 100);
  const t = Math.floor((n % 100) / 10);
  const o = n % 10;
  const out = [PL_HUNDREDS[h]!];
  if (t === 1) out.push(PL_TEENS[o]!);
  else out.push(PL_TENS[t]!, PL_ONES[o]!);
  return out.filter(Boolean);
}

function plForm(n: number, forms: [string, string, string]): string {
  if (n === 1) return forms[0];
  const lastTwo = n % 100;
  const last = n % 10;
  return last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14) ? forms[1] : forms[2];
}

function enTriple(n: number): string[] {
  const h = Math.floor(n / 100);
  const rest = n % 100;
  const out: string[] = [];
  if (h) out.push(EN_ONES[h]!, "hundred");
  if (rest >= 20) out.push(EN_TENS[Math.floor(rest / 10)]! + (rest % 10 ? `-${EN_ONES[rest % 10]}` : ""));
  else if (rest) out.push(EN_ONES[rest]!);
  return out;
}

function groups(n: bigint): number[] {
  const g: number[] = [];
  do {
    g.push(Number(n % 1000n));
    n /= 1000n;
  } while (n > 0n);
  if (g.length > PL_SCALES.length) throw new RangeError("Amount too large to write in words");
  return g;
}

function wholeInWords(n: bigint, lang: "pl" | "en"): string {
  if (n === 0n) return "zero";
  const words: string[] = [];
  const g = groups(n);
  for (let i = g.length - 1; i >= 0; i--) {
    const v = g[i]!;
    if (!v) continue;
    if (lang === "pl") {
      // "tysiąc", not "jeden tysiąc".
      if (i > 0 && v === 1) words.push(PL_SCALES[i]![0]);
      else words.push(...plTriple(v), ...(i > 0 ? [plForm(v, PL_SCALES[i]!)] : []));
    } else {
      words.push(...enTriple(v), ...(i > 0 ? [EN_SCALES[i]!] : []));
    }
  }
  return words.join(" ");
}

/** 916666, "USD", "pl" gives "dziewięć tysięcy sto sześćdziesiąt sześć USD 66/100". Negative amounts start with "minus". */
export function amountInWords(minor: number, currency: string, lang: "pl" | "en"): string {
  if (!Number.isSafeInteger(minor)) throw new RangeError("Amount must be an integer number of minor units");
  const m = BigInt(minor);
  const abs = m < 0n ? -m : m;
  const text = `${wholeInWords(abs / 100n, lang)} ${currency} ${(abs % 100n).toString().padStart(2, "0")}/100`;
  return m < 0n ? `minus ${text}` : text;
}
