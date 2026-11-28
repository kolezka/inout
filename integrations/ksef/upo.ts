// UPO (Urzędowe Poświadczenie Odbioru) parser, schema upo-v4-3 (namespace http://upo.schematy.mf.gov.pl/KSeF/v4-3).
// Regex-based extraction is safe here because the UPO is a flat, machine-generated document with no mixed
// content; the parser tolerates any namespace prefix and an enveloping XAdES signature.

export interface UpoDocument {
  sellerNip: string;
  ksefNumber: string;
  invoiceNumber: string;
  issueDate: string;
  /** DataPrzeslaniaDokumentu: when the document was received. */
  submittedAt: string;
  /** DataNadaniaNumeruKSeF: acceptance timestamp (KSeF number assigned). */
  ksefNumberAssignedAt: string;
  /** SkrotDokumentu: SHA-256 Base64 of the invoice XML as stored. */
  invoiceHash: string;
  sendingMode?: string;
}

export interface Upo {
  schemaNamespace: string;
  schemaVersion?: string;
  receiverName?: string;
  sessionReferenceNumber: string;
  contextNip?: string;
  authDocumentHash?: string;
  formCode?: { systemCode?: string; schemaVersion?: string; value?: string };
  documents: UpoDocument[];
  signed: boolean;
}

function decode(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

const P = "(?:[A-Za-z_][\\w.-]*:)?";

function first(xml: string, name: string): string | undefined {
  const m = xml.match(new RegExp(`<${P}${name}(?:\\s[^>]*)?>([^<]*)</${P}${name}>`));
  return m ? decode(m[1]!.trim()) : undefined;
}

function req(xml: string, name: string, ctx: string): string {
  const v = first(xml, name);
  if (v === undefined || v === "") throw new Error(`UPO: missing ${name} in ${ctx}`);
  return v;
}

export function parseUpo(xml: string): Upo {
  const root = xml.match(new RegExp(`<(${P})Potwierdzenie\\b([^>]*)>`));
  if (!root) throw new Error("UPO: root Potwierdzenie not found");
  const attrs = root[2]!;
  const nsPrefix = root[1] ? root[1].slice(0, -1) : "";
  const nsAttr = nsPrefix ? `xmlns:${nsPrefix}` : "xmlns";
  const nsMatch = attrs.match(new RegExp(`${nsAttr}="([^"]+)"`)) ?? xml.match(new RegExp(`${nsAttr}="([^"]+)"`));
  const schemaNamespace = nsMatch?.[1] ?? "";
  if (!schemaNamespace.startsWith("http://upo.schematy.mf.gov.pl/KSeF/")) throw new Error(`UPO: unexpected namespace ${schemaNamespace}`);

  const kf = xml.match(new RegExp(`<${P}KodFormularza\\b([^>]*)>([^<]*)<`));
  const kfAttr = (n: string) => kf?.[1]!.match(new RegExp(`${n}="([^"]*)"`))?.[1];

  const auth = xml.match(new RegExp(`<${P}Uwierzytelnienie>([\\s\\S]*?)</${P}Uwierzytelnienie>`))?.[1] ?? "";
  const documents: UpoDocument[] = [];
  for (const m of xml.matchAll(new RegExp(`<${P}Dokument>([\\s\\S]*?)</${P}Dokument>`, "g"))) {
    const d = m[1]!;
    documents.push({
      sellerNip: req(d, "NipSprzedawcy", "Dokument"),
      ksefNumber: req(d, "NumerKSeFDokumentu", "Dokument"),
      invoiceNumber: req(d, "NumerFaktury", "Dokument"),
      issueDate: req(d, "DataWystawieniaFaktury", "Dokument"),
      submittedAt: req(d, "DataPrzeslaniaDokumentu", "Dokument"),
      ksefNumberAssignedAt: req(d, "DataNadaniaNumeruKSeF", "Dokument"),
      invoiceHash: req(d, "SkrotDokumentu", "Dokument"),
      sendingMode: first(d, "TrybWysylki"),
    });
  }
  if (documents.length === 0) throw new Error("UPO: no Dokument entries");

  return {
    schemaNamespace,
    schemaVersion: attrs.match(/wersjaSchemy="([^"]*)"/)?.[1],
    receiverName: first(xml, "NazwaPodmiotuPrzyjmujacego"),
    sessionReferenceNumber: req(xml, "NumerReferencyjnySesji", "Potwierdzenie"),
    contextNip: first(auth, "Nip"),
    authDocumentHash: first(auth, "SkrotDokumentuUwierzytelniajacego"),
    formCode: kf ? { systemCode: kfAttr("kodSystemowy"), schemaVersion: kfAttr("wersjaSchemy"), value: decode(kf[2]!.trim()) } : undefined,
    documents,
    signed: /<(?:[\w-]+:)?Signature\b[^>]*xmldsig#/.test(xml) || /SignatureValue>/.test(xml),
  };
}
