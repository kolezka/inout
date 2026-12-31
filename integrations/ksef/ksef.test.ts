// Offline unit tests (no network). Run: bun test integrations/ksef
import { describe, expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import { createHash, createPublicKey, createVerify, privateDecrypt, constants, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyFetchFailure, classifyHttpStatus, createKsefClient, isInvoiceStatusTerminal, KsefError } from "./client.ts";
import { aesDecrypt, encryptInvoice, generateSessionKey, rsaOaepSha256Encrypt } from "./crypto.ts";
import { buildFa3Xml, sha256Base64, type Fa3Input } from "./fa3.ts";
import { generateSyntheticNip, generateTestSealCertificate, isValidNip } from "./selfsigned.ts";
import { parseUpo } from "./upo.ts";
import { findXmllint, structuralCheckFa3, validateFa3, validateWithXsd, UPO_XSD } from "./validate.ts";
import { buildAuthTokenRequestXml, signEnveloped } from "./xades.ts";

const FIX = join(import.meta.dir, "fixtures");

const baseInput = (): Fa3Input => ({
  seller: { nip: "9256116092", name: "Syntetyczny Sprzedawca sp. z o.o.", address: { countryCode: "PL", line1: "ul. Fikcyjna 1", line2: "00-001 Warszawa" } },
  buyer: { nip: "5265877635", name: "Syntetyczny Nabywca & Syn S.A.", address: { countryCode: "PL", line1: "ul. <Wymyslona> 2" } },
  invoiceNumber: "SYN/1",
  issueDate: "2026-11-28",
  currency: "PLN",
  createdAt: new Date("2026-11-28T10:00:00Z"),
  lines: [{ name: "Usluga testowa", unit: "szt.", quantity: "2", unitNetPrice: "100.00", netAmount: "200.00", vatRate: "23" }],
  totals: [{ vatRate: "23", net: "200.00", vat: "46.00" }],
  grossTotal: "246.00",
});

describe("NIP", () => {
  test("checksum", () => {
    expect(isValidNip("5265877635")).toBe(true);
    expect(isValidNip("5265877636")).toBe(false);
    expect(isValidNip("123")).toBe(false);
  });
  test("synthetic NIPs satisfy FA(3) TNrNIP as well as the checksum", async () => {
    const invoice = baseInput();
    // 9009132044 has a valid checksum but fails TNrNIP; 904913204 gives a remainder of 10.
    const candidates = ["900913204", "904913204", "901913204", "910913204"];
    const bytes = spyOn(crypto, "randomBytes").mockImplementation(() => {
      const digits = candidates.shift();
      if (!digits) throw new Error("Unexpected extra NIP draw");
      return Buffer.from(Array.from(digits, Number));
    });
    try {
      invoice.seller.nip = generateSyntheticNip();
      invoice.buyer.nip = generateSyntheticNip();
    } finally {
      bytes.mockRestore();
    }
    expect(invoice.seller.nip).toBe("9019132040");
    expect(invoice.buyer.nip).toBe("9109132049");
    expect((await validateFa3(buildFa3Xml(invoice))).errors).toEqual([]);
  });
  test("synthetic NIPs are valid", () => {
    for (let i = 0; i < 200; i++) expect(isValidNip(generateSyntheticNip())).toBe(true);
  });
});

describe("FA(3) builder", () => {
  test("emits expected amounts and escapes text", () => {
    const xml = buildFa3Xml(baseInput());
    expect(xml).toContain("<P_13_1>200.00</P_13_1><P_14_1>46.00</P_14_1><P_15>246.00</P_15>");
    expect(xml).toContain("<P_8B>2</P_8B><P_9A>100.00</P_9A><P_11>200.00</P_11><P_12>23</P_12>");
    expect(xml).toContain("Nabywca &amp; Syn");
    expect(xml).toContain("ul. &lt;Wymyslona&gt; 2");
    expect(xml).toContain("<DataWytworzeniaFa>2026-11-28T10:00:00Z</DataWytworzeniaFa>");
  });
  test("deterministic for fixed input", () => {
    expect(sha256Base64(buildFa3Xml(baseInput()))).toBe(sha256Base64(buildFa3Xml(baseInput())));
  });
  test("rejects totals that do not add up", () => {
    expect(() => buildFa3Xml({ ...baseInput(), grossTotal: "246.01" })).toThrow(/grossTotal/);
    expect(() => buildFa3Xml({ ...baseInput(), totals: [{ vatRate: "23", net: "199.99", vat: "46.00" }], grossTotal: "245.99" })).toThrow(/does not match lines/);
    expect(() => buildFa3Xml({ ...baseInput(), totals: [] })).toThrow(/missing total|grossTotal/);
  });
  test("rejects inexact decimals", () => {
    expect(() => buildFa3Xml({ ...baseInput(), grossTotal: "246.000" })).toThrow(/invalid amount/);
    expect(() => buildFa3Xml({ ...baseInput(), lines: [{ ...baseInput().lines[0]!, netAmount: "2e2" }] })).toThrow();
  });
  test("rejects a conversion rate on PLN and invalid foreign exchange rates", () => {
    const base = baseInput();
    expect(() => buildFa3Xml({ ...base, exchangeRate: "3.9876" })).toThrow(/exchangeRate/);
    const usd: Fa3Input = {
      ...base, currency: "USD", lines: [{ ...base.lines[0]!, vatRate: "np I" }],
      totals: [{ vatRate: "np I", net: "200.00" }], grossTotal: "200.00",
    };
    expect(() => buildFa3Xml(usd)).toThrow(/explicit reverseCharge/);
    for (const exchangeRate of ["0", "-3", "4,1234", "3.1234567", "03.9876"]) {
      expect(() => buildFa3Xml({ ...usd, reverseCharge: false, exchangeRate })).toThrow(/exchangeRate/);
    }
  });
  test("multi-rate summary is ordered per schema", () => {
    const xml = buildFa3Xml({
      ...baseInput(),
      lines: [
        { name: "A", quantity: "1", unitNetPrice: "10.00", netAmount: "10.00", vatRate: "8" },
        { name: "B", quantity: "1", unitNetPrice: "100.00", netAmount: "100.00", vatRate: "23" },
      ],
      totals: [
        { vatRate: "8", net: "10.00", vat: "0.80" },
        { vatRate: "23", net: "100.00", vat: "23.00" },
      ],
      grossTotal: "133.80",
    });
    expect(xml.indexOf("<P_13_1>")).toBeLessThan(xml.indexOf("<P_13_2>"));
  });
  test("passes official XSD (xmllint) or structural fallback", async () => {
    const r = await validateFa3(buildFa3Xml(baseInput()));
    expect(r.errors).toEqual([]);
    expect(r.valid).toBe(true);
    expect(structuralCheckFa3(buildFa3Xml(baseInput())).valid).toBe(true);
  });
  test.skipIf(!findXmllint())("XSD catches an invalid document", async () => {
    const bad = buildFa3Xml(baseInput()).replace("<RodzajFaktury>VAT</RodzajFaktury>", "<RodzajFaktury>XYZ</RodzajFaktury>");
    const r = await validateFa3(bad);
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toContain("RodzajFaktury");
  });
  test("structural fallback catches broken order", () => {
    const bad = buildFa3Xml(baseInput()).replace(/<Podmiot2>[\s\S]*<\/Podmiot2>/, "");
    expect(structuralCheckFa3(bad).valid).toBe(false);
  });
  test("saved round-trip invoice hash matches the UPO", () => {
    const xml = readFileSync(join(FIX, "fa3-roundtrip-invoice.xml"));
    const upo = parseUpo(readFileSync(join(FIX, "upo-invoice-test.xml"), "utf8"));
    expect(sha256Base64(new Uint8Array(xml))).toBe(upo.documents[0]!.invoiceHash);
  });
});

describe("crypto", () => {
  test("AES-256-CBC round trip and hashes", () => {
    const k = generateSessionKey();
    expect(k.key.length).toBe(32);
    expect(k.iv.length).toBe(16);
    const xml = buildFa3Xml(baseInput());
    const e = encryptInvoice(xml, k);
    const cipher = Buffer.from(e.encryptedInvoiceContent, "base64");
    expect(cipher.length).toBe(e.encryptedInvoiceSize);
    expect(cipher.length % 16).toBe(0);
    expect(sha256Base64(new Uint8Array(cipher))).toBe(e.encryptedInvoiceHash);
    expect(Buffer.from(aesDecrypt(new Uint8Array(cipher), k)).toString("utf8")).toBe(xml);
    expect(e.invoiceHash).toBe(createHash("sha256").update(xml, "utf8").digest("base64"));
    expect(e.invoiceSize).toBe(Buffer.byteLength(xml));
  });
  test("RSA-OAEP-SHA256 key wrap decrypts with the matching private key", () => {
    const cert = generateTestSealCertificate({ nip: "9256116092", organizationName: "Wrap Test" });
    const k = generateSessionKey();
    const wrapped = rsaOaepSha256Encrypt(cert.certDerB64, k.key);
    const plain = privateDecrypt({ key: cert.keyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, wrapped);
    expect(Buffer.from(plain).equals(Buffer.from(k.key))).toBe(true);
  });
});

describe("self-signed seal + XAdES", () => {
  const nip = "9256116092";
  const cert = generateTestSealCertificate({ nip, organizationName: "Syntetyczna Spolka sp. z o.o." });
  test("certificate subject carries VATPL-<NIP>", () => {
    const x = new X509Certificate(cert.certPem);
    expect(x.subject).toMatch(new RegExp(`(organizationIdentifier|2\\.5\\.4\\.97)=VATPL-${nip}`));
    expect(x.subject).not.toContain("GN=");
    expect(x.verify(x.publicKey)).toBe(true);
  });
  test("signature: document digest, SignedProperties digest and SignatureValue verify", () => {
    const unsigned = buildAuthTokenRequestXml({ challenge: "20250604-CR-461EA5B000-537A6BA15D-D7", context: { type: "Nip", value: nip } });
    const signed = signEnveloped(unsigned, cert);
    const d = (s: string) => createHash("sha256").update(s).digest("base64");
    const digests = [...signed.matchAll(/<ds:DigestValue>([^<]+)<\/ds:DigestValue><\/ds:Reference>/g)].map((m) => m[1]);
    // Enveloped transform removes the Signature, leaving exactly the canonical unsigned document.
    expect(digests[0]).toBe(d(unsigned));
    const sp = signed.match(/<xades:SignedProperties[\s\S]*<\/xades:SignedProperties>/)![0];
    // In the document SignedProperties inherits xmlns:xades from QualifyingProperties; exc-c14n re-renders it on SignedProperties
    // and moves ds declarations to the first visibly-using element, which is exactly how we hashed it.
    expect(sp.startsWith('<xades:SignedProperties xmlns:xades="http://uri.etsi.org/01903/v1.3.2#" Id="SignedProperties">')).toBe(true);
    expect(digests[1]).toBe(d(sp));
    const si = signed.match(/<ds:SignedInfo[\s\S]*<\/ds:SignedInfo>/)![0];
    const sv = signed.match(/<ds:SignatureValue>([^<]+)</)![1]!;
    const v = createVerify("RSA-SHA256");
    v.update(si);
    expect(v.verify(createPublicKey(cert.certPem), Buffer.from(sv, "base64"))).toBe(true);
  });
  test("rejects input with XML declaration", () => {
    expect(() => signEnveloped('<?xml version="1.0"?><a/>', cert)).toThrow();
  });
});

describe("UPO parser (fixture from live TEST run)", () => {
  const xml = readFileSync(join(FIX, "upo-invoice-test.xml"), "utf8");
  test("extracts KSeF number, hash, timestamps", () => {
    const u = parseUpo(xml);
    expect(u.schemaNamespace).toBe("http://upo.schematy.mf.gov.pl/KSeF/v4-3");
    expect(u.sessionReferenceNumber).toBe("20261128-SO-39ADFE6000-9A9350A19A-7E");
    expect(u.documents).toHaveLength(1);
    const d = u.documents[0]!;
    expect(d.ksefNumber).toBe("9134338650-20261128-7D28BC400001-AE");
    expect(d.invoiceHash).toBe("XqlOOjkOYowZZJTmK5qGz9eZXjPa0tkHzlmRdW+LctM=");
    expect(d.ksefNumberAssignedAt).toBe("2026-11-28T17:48:01.782+01:00");
    expect(d.submittedAt).toBe("2026-11-28T17:48:01.568+01:00");
    expect(d.sellerNip).toBe("9134338650");
    expect(d.sendingMode).toBe("Online");
    expect(u.receiverName).toBe("Ministerstwo Finansów - środowisko testowe (TE)");
    expect(u.signed).toBe(true);
  });
  test("session UPO parses too", () => {
    const u = parseUpo(readFileSync(join(FIX, "upo-session-test.xml"), "utf8"));
    expect(u.documents[0]!.ksefNumber).toBe("9134338650-20261128-7D28BC400001-AE");
  });
  test("prefixed namespaces and entities", () => {
    const p = xml.replace(/<(\/?)(?=[A-Z])/g, "<$1u:").replace('xmlns="http://upo', 'xmlns:u="http://upo').replace("Ministerstwo Finansów", "A &amp; B");
    const u = parseUpo(p);
    expect(u.documents[0]!.ksefNumber).toBe("9134338650-20261128-7D28BC400001-AE");
  });
  test("rejects non-UPO", () => {
    expect(() => parseUpo("<Faktura/>")).toThrow(/Potwierdzenie/);
  });
  test.skipIf(!findXmllint())("TEST UPO deviates from the published XSD in known ways only", async () => {
    const r = await validateWithXsd(xml, UPO_XSD);
    const unexpected = r.errors.filter((e) => !/NazwaPodmiotuPrzyjmujacego.*fixed value|Signature': This element is not expected|fails to validate/.test(e));
    expect(unexpected).toEqual([]);
  });
});

describe("error classification", () => {
  test("status codes", () => {
    expect(classifyHttpStatus(200)).toBeNull();
    expect(classifyHttpStatus(202)).toBeNull();
    expect(classifyHttpStatus(400)).toBe("rejected");
    expect(classifyHttpStatus(401)).toBe("unauthorized");
    expect(classifyHttpStatus(403)).toBe("unauthorized");
    expect(classifyHttpStatus(429)).toBe("rate_limited");
    expect(classifyHttpStatus(500)).toBe("server");
    expect(classifyHttpStatus(503)).toBe("server");
  });
  test("fetch failures", () => {
    expect(classifyFetchFailure(new DOMException("t", "TimeoutError"))).toBe("timeout");
    expect(classifyFetchFailure(new TypeError("fetch failed"))).toBe("network");
  });
  test("invoice terminal states", () => {
    expect(isInvoiceStatusTerminal(100)).toBe(false);
    expect(isInvoiceStatusTerminal(150)).toBe(false);
    for (const c of [200, 405, 410, 415, 430, 435, 440, 450, 500, 550]) expect(isInvoiceStatusTerminal(c)).toBe(true);
  });

  const mk = (impl: (u: URL) => Response | Promise<Response>) =>
    createKsefClient({ environment: "test", fetch: (async (u: URL) => impl(u)) as unknown as typeof fetch, timeoutMs: 200 });
  const session = { referenceNumber: "S", validUntil: "", sessionKey: generateSessionKey() };
  const catchErr = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as KsefError;
    }
    throw new Error("expected rejection");
  };

  test("400 business rejection is definite and carries exception codes", async () => {
    const body = { exception: { exceptionDetailList: [{ exceptionCode: 21405, exceptionDescription: "Błąd walidacji danych wejściowych." }] } };
    const e = await catchErr(mk(() => Response.json(body, { status: 400 })).sendInvoice("t", session, "<x/>"));
    expect(e).toBeInstanceOf(KsefError);
    expect(e.kind).toBe("rejected");
    expect(e.definiteRejection).toBe(true);
    expect(e.ambiguous).toBe(false);
    expect(e.exceptionCodes).toEqual([21405]);
  });
  test("5xx is ambiguous", async () => {
    const e = await catchErr(mk(() => new Response("oops", { status: 502 })).sendInvoice("t", session, "<x/>"));
    expect(e.kind).toBe("server");
    expect(e.ambiguous).toBe(true);
  });
  test("network failure is ambiguous", async () => {
    const e = await catchErr(mk(() => { throw new TypeError("fetch failed"); }).sendInvoice("t", session, "<x/>"));
    expect(e.kind).toBe("network");
    expect(e.ambiguous).toBe(true);
  });
  test("timeout is ambiguous", async () => {
    const slow = createKsefClient({
      environment: "test",
      timeoutMs: 50,
      fetch: ((_u: URL, init: RequestInit) =>
        new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))) as unknown as typeof fetch,
    });
    const e = await catchErr(slow.sendInvoice("t", session, "<x/>"));
    expect(e.kind).toBe("timeout");
    expect(e.ambiguous).toBe(true);
  });
  test("429 carries retry-after", async () => {
    const e = await catchErr(mk(() => new Response("{}", { status: 429, headers: { "retry-after": "7" } })).authChallenge());
    expect(e.kind).toBe("rate_limited");
    expect(e.retryAfterSec).toBe(7);
  });
  test("sendInvoice posts encrypted payload and returns hash", async () => {
    let sent: any;
    const c = createKsefClient({
      environment: "test",
      fetch: (async (u: URL, init: RequestInit) => {
        sent = { url: String(u), body: JSON.parse(String(init.body)), auth: (init.headers as any).Authorization };
        return Response.json({ referenceNumber: "INV-1" }, { status: 202 });
      }) as unknown as typeof fetch,
    });
    const r = await c.sendInvoice("tok", session, "<x/>");
    expect(r).toEqual({ invoiceReferenceNumber: "INV-1", invoiceHashB64: sha256Base64("<x/>") });
    expect(sent.url).toBe("https://api-test.ksef.mf.gov.pl/v2/sessions/online/S/invoices");
    expect(sent.auth).toBe("Bearer tok");
    expect(sent.body.offlineMode).toBe(false);
    const offline = await c.sendInvoice("tok", session, "<x/>", true);
    expect(sent.body.offlineMode).toBe(true);
    expect(offline.invoiceHashB64).toBe(r.invoiceHashB64);
    expect(Buffer.from(aesDecrypt(new Uint8Array(Buffer.from(sent.body.encryptedInvoiceContent, "base64")), session.sessionKey)).toString()).toBe("<x/>");
  });
  test("findSessionInvoiceByHash", async () => {
    const c = mk(() => Response.json({ invoices: [{ referenceNumber: "I1", invoiceHash: "h1", status: { code: 200 } }] }));
    expect((await c.findSessionInvoiceByHash("t", "S", "h1"))?.referenceNumber).toBe("I1");
    expect(await c.findSessionInvoiceByHash("t", "S", "nope")).toBeNull();
  });
});

describe("production guard", () => {
  test("prod requires allowProduction", () => {
    expect(() => createKsefClient({ environment: "prod" })).toThrow(/allowProduction/);
    expect(() => createKsefClient({ environment: "test", baseUrl: "https://api.ksef.mf.gov.pl/v2" })).toThrow();
    expect(createKsefClient({ environment: "prod", allowProduction: true }).baseUrl).toBe("https://api.ksef.mf.gov.pl/v2");
    expect(createKsefClient({ environment: "demo" }).baseUrl).toBe("https://api-demo.ksef.mf.gov.pl/v2");
  });
});


describe("FA(3) correction (KOR)", () => {
  // Original 2×100 @23%; correction lowers quantity to 1 → difference −100.00 net, −23.00 VAT.
  const korInput = (ksef?: string): Fa3Input => ({
    ...baseInput(),
    invoiceNumber: "SYN-KOR/1",
    lines: [{ name: "Usluga testowa", unit: "szt.", quantity: "1", unitNetPrice: "100.00", netAmount: "100.00", vatRate: "23" }],
    totals: [{ vatRate: "23", net: "-100.00", vat: "-23.00" }],
    grossTotal: "-123.00",
    correction: {
      reason: "Zmiana ilosci",
      originalNumber: "SYN/1",
      originalIssueDate: "2026-11-28",
      originalKsefNumber: ksef,
      linesBefore: baseInput().lines,
    },
  });

  test("before lines carry StanPrzed and totals are the difference", () => {
    const xml = buildFa3Xml(korInput("9256116092-20261128-7D963C400000-4E"));
    expect(xml).toContain("<P_13_1>-100.00</P_13_1><P_14_1>-23.00</P_14_1><P_15>-123.00</P_15>");
    expect(xml).toContain("<RodzajFaktury>KOR</RodzajFaktury><PrzyczynaKorekty>Zmiana ilosci</PrzyczynaKorekty>");
    expect(xml).toContain("<NrKSeF>1</NrKSeF><NrKSeFFaKorygowanej>9256116092-20261128-7D963C400000-4E</NrKSeFFaKorygowanej>");
    expect(xml).toContain("<P_11>200.00</P_11><P_12>23</P_12><StanPrzed>1</StanPrzed></FaWiersz>");
    expect(xml.match(/<StanPrzed>/g)?.length).toBe(1);
    expect(buildFa3Xml(korInput())).toContain("<NrKSeFN>1</NrKSeFN>");
  });

  test("difference totals must match after minus before", () => {
    expect(() => buildFa3Xml({ ...korInput(), totals: [{ vatRate: "23", net: "100.00", vat: "23.00" }], grossTotal: "123.00" })).toThrow(/does not match lines/);
    expect(() => buildFa3Xml({ ...korInput(), correction: { ...korInput().correction!, originalKsefNumber: "bad" } })).toThrow(/originalKsefNumber/);
  });

  test.skipIf(!findXmllint())("validates against the FA(3) XSD", async () => {
    for (const k of ["9256116092-20261128-7D963C400000-4E", undefined]) {
      const r = await validateFa3(buildFa3Xml(korInput(k)));
      expect(r.errors).toEqual([]);
      expect(r.valid).toBe(true);
    }
  });
});
