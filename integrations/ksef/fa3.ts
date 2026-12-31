// FA(3) invoice XML builder (schema http://crd.gov.pl/wzor/2025/06/25/13775/, KodFormularza "FA (3)" 1-0E).
// Scope: VAT invoice (RodzajFaktury VAT) and its correction (KOR, before/after lines), PLN or USD, buyers from Poland, the EU
// or elsewhere, no advances/margin schemes. Non-PLN invoices may only carry rates without VAT (no P_14_xW conversion).
// The caller computes all amounts; this module only checks formats and that per-rate totals add up.
export { sha256Base64 } from "./crypto.ts";

export const FA3_NAMESPACE = "http://crd.gov.pl/wzor/2025/06/25/13775/";
export const FA3_ETD_NAMESPACE = "http://crd.gov.pl/xml/schematy/dziedzinowe/mf/2022/01/05/eD/DefinicjeTypy/";

/** VAT rates allowed in FaWiersz/P_12 for this builder, mapped to the Fa summary fields. */
export type Fa3VatRate = "23" | "22" | "8" | "7" | "5" | "0 KR" | "zw" | "np I" | "np II" | "oo";

const RATE_FIELDS: Record<Fa3VatRate, { net: string; vat?: string }> = {
  "23": { net: "P_13_1", vat: "P_14_1" },
  "22": { net: "P_13_1", vat: "P_14_1" },
  "8": { net: "P_13_2", vat: "P_14_2" },
  "7": { net: "P_13_2", vat: "P_14_2" },
  "5": { net: "P_13_3", vat: "P_14_3" },
  "0 KR": { net: "P_13_6_1" },
  zw: { net: "P_13_7" },
  "np I": { net: "P_13_8" },
  "np II": { net: "P_13_9" },
  oo: { net: "P_13_10" },
};
// Emission order in the Fa sequence.
const SUMMARY_ORDER = ["P_13_1", "P_14_1", "P_13_2", "P_14_2", "P_13_3", "P_14_3", "P_13_6_1", "P_13_7", "P_13_8", "P_13_9", "P_13_10"];

export const FA3_CURRENCIES = ["PLN", "USD"] as const;
export type Fa3Currency = (typeof FA3_CURRENCIES)[number];

// EU member codes as in TKodyKrajowUE (Greece is EL, Northern Ireland XI).
export const EU_VAT_CODES = ["AT", "BE", "BG", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "EL", "HR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PT", "RO", "SK", "SI", "ES", "SE", "XI"] as const;

/** How the buyer is identified in Podmiot2/DaneIdentyfikacyjne. */
export type Fa3BuyerId = { nip: string } | { euCode: string; euVatNumber: string } | { countryCode?: string; id: string } | { noId: true };

export interface Fa3Party {
  nip: string;
  name: string;
  address: { countryCode: string; line1: string; line2?: string };
  email?: string;
  phone?: string;
}

/** A Polish buyer may still be given by `nip` alone; `id` covers every other case. */
export type Fa3Buyer = Omit<Fa3Party, "nip"> & { nip?: string; id?: Fa3BuyerId; jst?: boolean; gv?: boolean };

export interface Fa3Line {
  name: string;
  unit?: string;
  /** Decimal string, up to 6 fraction digits, e.g. "2" or "2.000000". */
  quantity: string;
  /** Net unit price, decimal string up to 8 fraction digits. */
  unitNetPrice: string;
  /** Net line value, decimal string with max 2 fraction digits. */
  netAmount: string;
  vatRate: Fa3VatRate;
}

export interface Fa3RateTotal {
  vatRate: Fa3VatRate;
  net: string;
  /** Required for rates that carry VAT (23/22/8/7/5). */
  vat?: string;
}

export interface Fa3Input {
  seller: Fa3Party;
  buyer: Fa3Buyer;
  invoiceNumber: string;
  /** P_1 issue date YYYY-MM-DD. */
  issueDate: string;
  issuePlace?: string;
  /** P_6 date of supply, YYYY-MM-DD (omit if equal to issue date). */
  saleDate?: string;
  /** OkresFa replaces P_6 for successive service periods (art. 19a(3)). */
  servicePeriod?: { from: string; to: string };
  currency: Fa3Currency;
  /** Frozen PLN per currency unit, shared by all lines including both states of a correction. */
  exchangeRate?: string;
  /** P_18 "odwrotne obciążenie": the buyer accounts for the tax. */
  reverseCharge?: boolean;
  /** P_18A mechanizm podzielonej płatności. */
  splitPayment?: boolean;
  lines: Fa3Line[];
  totals: Fa3RateTotal[];
  /** P_15 gross total, decimal string, 2 fraction digits. */
  grossTotal: string;
  /** DataWytworzeniaFa; defaults to now. */
  createdAt?: Date;
  systemInfo?: string;
  payment?: { dueDate?: string; form?: "1" | "2" | "3" | "4" | "5" | "6" | "7"; bankAccount?: string };
  /** Present for a KOR invoice. `lines` then hold the state after correction and `totals`/`grossTotal` the differences. */
  correction?: Fa3Correction;
}

export interface Fa3Correction {
  reason: string;
  originalNumber: string;
  originalIssueDate: string;
  /** KSeF number of the corrected invoice; omit when it was issued outside KSeF (NrKSeFN). */
  originalKsefNumber?: string;
  /** Lines of the corrected invoice as they stood before this correction (emitted with StanPrzed=1). */
  linesBefore: Fa3Line[];
}

const AMOUNT = /^-?\d{1,16}(\.\d{1,2})?$/;
const EXCHANGE_RATE = /^(?:[1-9]\d{0,15}|0)(?:\.\d{1,6})?$/;
const QTY = /^-?\d{1,16}(\.\d{1,6})?$/;
const PRICE = /^-?\d{1,16}(\.\d{1,8})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const KSEF_NUMBER = /^\d{10}-\d{8}-[0-9A-F]{12}-[0-9A-F]{2}$/;

function xmlText(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Exact decimal to integer of 1/100 units; rejects anything not representable exactly. */
function toCents(s: string): bigint {
  if (!AMOUNT.test(s)) throw new Error(`invalid amount "${s}"`);
  const neg = s.startsWith("-");
  const [i, f = ""] = s.replace("-", "").split(".");
  const v = BigInt(i!) * 100n + BigInt((f + "00").slice(0, 2));
  return neg ? -v : v;
}

function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`Fa3Input: ${msg}`);
}

function idXml(tag: string, id: Fa3BuyerId): string {
  if ("nip" in id) {
    check(/^\d{10}$/.test(id.nip), `${tag} NIP must be 10 digits`);
    return `<NIP>${id.nip}</NIP>`;
  }
  if ("euCode" in id) {
    check((EU_VAT_CODES as readonly string[]).includes(id.euCode), `${tag} unknown EU code ${id.euCode}`);
    check(/^[0-9A-Z+*]{1,12}$/.test(id.euVatNumber), `${tag} EU VAT number format`);
    return `<KodUE>${id.euCode}</KodUE><NrVatUE>${id.euVatNumber}</NrVatUE>`;
  }
  if ("id" in id) {
    check(!id.countryCode || /^[A-Z]{2}$/.test(id.countryCode), `${tag} id country code`);
    check(id.id.trim().length > 0 && id.id.length <= 50, `${tag} tax id length`);
    return (id.countryCode ? `<KodKraju>${id.countryCode}</KodKraju>` : "") + `<NrID>${xmlText(id.id)}</NrID>`;
  }
  return `<BrakID>1</BrakID>`;
}

function party(tag: "Podmiot1" | "Podmiot2", p: Omit<Fa3Party, "nip">, id: Fa3BuyerId, extra = ""): string {
  check(p.name.length > 0 && p.name.length <= 512, `${tag} name length`);
  check(/^[A-Z]{2}$/.test(p.address.countryCode), `${tag} country code`);
  const contact =
    p.email || p.phone
      ? `<DaneKontaktowe>${p.email ? `<Email>${xmlText(p.email)}</Email>` : ""}${p.phone ? `<Telefon>${xmlText(p.phone)}</Telefon>` : ""}</DaneKontaktowe>`
      : "";
  return (
    `<${tag}>` +
    `<DaneIdentyfikacyjne>${idXml(tag, id)}<Nazwa>${xmlText(p.name)}</Nazwa></DaneIdentyfikacyjne>` +
    `<Adres><KodKraju>${p.address.countryCode}</KodKraju><AdresL1>${xmlText(p.address.line1)}</AdresL1>` +
    (p.address.line2 ? `<AdresL2>${xmlText(p.address.line2)}</AdresL2>` : "") +
    `</Adres>` +
    contact +
    extra +
    `</${tag}>`
  );
}

export function buildFa3Xml(inv: Fa3Input): string {
  check((FA3_CURRENCIES as readonly string[]).includes(inv.currency), `unsupported currency ${inv.currency}`);
  if (inv.exchangeRate !== undefined) {
    check(inv.currency !== "PLN" && EXCHANGE_RATE.test(inv.exchangeRate) && Number(inv.exchangeRate) > 0, "invalid exchangeRate");
  }
  check(DATE.test(inv.issueDate), "issueDate format");
  check(!inv.saleDate || DATE.test(inv.saleDate), "saleDate format");
  const period = inv.servicePeriod;
  if (period) check(!inv.saleDate && DATE.test(period.from) && DATE.test(period.to) && period.from <= period.to, "invalid service period or conflicting saleDate");
  check(inv.invoiceNumber.length > 0 && inv.invoiceNumber.length <= 256, "invoiceNumber length");
  check(inv.lines.length > 0, "at least one line");
  const kor = inv.correction;
  if (inv.lines.some((l) => l.vatRate === "np I") || kor?.linesBefore.some((l) => l.vatRate === "np I"))
    check(typeof inv.reverseCharge === "boolean", "np I requires an explicit reverseCharge decision");
  if (kor) {
    check(kor.reason.length > 0 && kor.reason.length <= 256, "correction reason length");
    check(DATE.test(kor.originalIssueDate), "originalIssueDate format");
    check(kor.originalNumber.length > 0 && kor.originalNumber.length <= 256, "originalNumber length");
    check(!kor.originalKsefNumber || KSEF_NUMBER.test(kor.originalKsefNumber), "originalKsefNumber format");
    check(kor.linesBefore.length > 0, "correction needs the lines before");
  }

  // Per-rate totals must match the line nets (after minus before for a correction), and P_15 must equal net + VAT.
  const lineNet = new Map<string, bigint>();
  const addLines = (ls: Fa3Line[], sign: bigint) => {
    for (const l of ls) {
      check(QTY.test(l.quantity), `quantity "${l.quantity}"`);
      check(PRICE.test(l.unitNetPrice), `unitNetPrice "${l.unitNetPrice}"`);
      const f = RATE_FIELDS[l.vatRate];
      check(!!f, `unsupported rate ${l.vatRate}`);
      check(inv.currency === "PLN" || !f.vat, `rate ${l.vatRate} needs VAT in PLN, not supported for ${inv.currency}`);
      lineNet.set(f.net, (lineNet.get(f.net) ?? 0n) + sign * toCents(l.netAmount));
    }
  };
  addLines(inv.lines, 1n);
  if (kor) addLines(kor.linesBefore, -1n);
  const summary = new Map<string, string>();
  let gross = 0n;
  for (const t of inv.totals) {
    const f = RATE_FIELDS[t.vatRate];
    check(!!f, `unsupported rate ${t.vatRate}`);
    check(!summary.has(f.net), `duplicate total for ${f.net}`);
    check(lineNet.get(f.net) === toCents(t.net), `net total for rate ${t.vatRate} does not match lines`);
    summary.set(f.net, t.net);
    gross += toCents(t.net);
    if (f.vat) {
      check(t.vat !== undefined, `vat amount required for rate ${t.vatRate}`);
      summary.set(f.vat, t.vat);
      gross += toCents(t.vat);
    } else check(t.vat === undefined, `rate ${t.vatRate} carries no VAT amount`);
  }
  for (const k of lineNet.keys()) check(summary.has(k), `missing total for ${k}`);
  check(toCents(inv.grossTotal) === gross, "grossTotal != sum of nets and VAT");

  const created = (inv.createdAt ?? new Date()).toISOString().replace(/\.\d{3}Z$/, "Z");
  const sums = SUMMARY_ORDER.filter((k) => summary.has(k))
    .map((k) => `<${k}>${summary.get(k)}</${k}>`)
    .join("");
  const allLines = [...(kor?.linesBefore.map((l) => ({ l, before: true })) ?? []), ...inv.lines.map((l) => ({ l, before: false }))];
  const lines = allLines
    .map(
      ({ l, before }, i) =>
        `<FaWiersz><NrWierszaFa>${i + 1}</NrWierszaFa><P_7>${xmlText(l.name)}</P_7>` +
        (l.unit ? `<P_8A>${xmlText(l.unit)}</P_8A>` : "") +
        `<P_8B>${l.quantity}</P_8B><P_9A>${l.unitNetPrice}</P_9A><P_11>${l.netAmount}</P_11><P_12>${l.vatRate}</P_12>` +
        (inv.exchangeRate ? `<KursWaluty>${inv.exchangeRate}</KursWaluty>` : "") +
        (before ? `<StanPrzed>1</StanPrzed>` : "") +
        `</FaWiersz>`,
    )
    .join("");
  const korXml = kor
    ? `<RodzajFaktury>KOR</RodzajFaktury><PrzyczynaKorekty>${xmlText(kor.reason)}</PrzyczynaKorekty>` +
      `<DaneFaKorygowanej><DataWystFaKorygowanej>${kor.originalIssueDate}</DataWystFaKorygowanej>` +
      `<NrFaKorygowanej>${xmlText(kor.originalNumber)}</NrFaKorygowanej>` +
      (kor.originalKsefNumber ? `<NrKSeF>1</NrKSeF><NrKSeFFaKorygowanej>${kor.originalKsefNumber}</NrKSeFFaKorygowanej>` : `<NrKSeFN>1</NrKSeFN>`) +
      `</DaneFaKorygowanej>`
    : `<RodzajFaktury>VAT</RodzajFaktury>`;
  const pay = inv.payment;
  const payment = pay
    ? `<Platnosc>` +
      (pay.dueDate ? `<TerminPlatnosci><Termin>${pay.dueDate}</Termin></TerminPlatnosci>` : "") +
      (pay.form ? `<FormaPlatnosci>${pay.form}</FormaPlatnosci>` : "") +
      (pay.bankAccount ? `<RachunekBankowy><NrRB>${xmlText(pay.bankAccount)}</NrRB></RachunekBankowy>` : "") +
      `</Platnosc>`
    : "";
  const buyerExtra = `<JST>${inv.buyer.jst ? 1 : 2}</JST><GV>${inv.buyer.gv ? 1 : 2}</GV>`;

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Faktura xmlns="${FA3_NAMESPACE}" xmlns:etd="${FA3_ETD_NAMESPACE}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    `<Naglowek><KodFormularza kodSystemowy="FA (3)" wersjaSchemy="1-0E">FA</KodFormularza><WariantFormularza>3</WariantFormularza>` +
    `<DataWytworzeniaFa>${created}</DataWytworzeniaFa>` +
    (inv.systemInfo ? `<SystemInfo>${xmlText(inv.systemInfo)}</SystemInfo>` : "") +
    `</Naglowek>` +
    party("Podmiot1", inv.seller, { nip: inv.seller.nip }) +
    party("Podmiot2", inv.buyer, inv.buyer.id ?? { nip: inv.buyer.nip ?? "" }, buyerExtra) +
    `<Fa><KodWaluty>${inv.currency}</KodWaluty><P_1>${inv.issueDate}</P_1>` +
    (inv.issuePlace ? `<P_1M>${xmlText(inv.issuePlace)}</P_1M>` : "") +
    `<P_2>${xmlText(inv.invoiceNumber)}</P_2>` +
    (period ? `<OkresFa><P_6_Od>${period.from}</P_6_Od><P_6_Do>${period.to}</P_6_Do></OkresFa>` : "") +
    (inv.saleDate ? `<P_6>${inv.saleDate}</P_6>` : "") +
    sums +
    `<P_15>${inv.grossTotal}</P_15>` +
    `<Adnotacje><P_16>2</P_16><P_17>2</P_17><P_18>${inv.reverseCharge ? 1 : 2}</P_18><P_18A>${inv.splitPayment ? 1 : 2}</P_18A>` +
    `<Zwolnienie><P_19N>1</P_19N></Zwolnienie><NoweSrodkiTransportu><P_22N>1</P_22N></NoweSrodkiTransportu>` +
    `<P_23>2</P_23><PMarzy><P_PMarzyN>1</P_PMarzyN></PMarzy></Adnotacje>` +
    korXml +
    lines +
    payment +
    `</Fa></Faktura>`
  );
}
