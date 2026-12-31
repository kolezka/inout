// Unlike parseUpo (for responses fetched by our authenticated worker), this boundary takes untrusted files.
import { X509Certificate } from "node:crypto";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { SignedXml } from "xml-crypto";
import type { KsefEnvironment } from "./client.ts";
import { sha256Base64 } from "./crypto.ts";
import { UPO_XSD, validateWithXsd } from "./validate.ts";

const UPO = "http://upo.schematy.mf.gov.pl/KSeF/v4-3";
const DS = "http://www.w3.org/2000/09/xmldsig#";
const XADES = "http://uri.etsi.org/01903/v1.3.2#";
const SHA256 = "http://www.w3.org/2001/04/xmlenc#sha256";
const C14N = ["http://www.w3.org/TR/2001/REC-xml-c14n-20010315", "http://www.w3.org/2001/10/xml-exc-c14n#"];
const RECEIVER = {
  test: "Ministerstwo Finansów - środowisko testowe (TE)",
  demo: "Ministerstwo Finansów - środowisko przedprodukcyjne (TR)",
  prod: "Ministerstwo Finansów",
};

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid UPO");
}

function parse(xml: string) {
  requireValid(!/<!DOCTYPE|<!ENTITY|\0/i.test(xml));
  const doc = new DOMParser({ errorHandler: () => { throw new Error("Malformed XML"); } }).parseFromString(xml, "application/xml");
  requireValid(doc.documentElement && !doc.doctype);
  return doc.documentElement;
}

function only(parent: Element, ns: string, name: string) {
  const nodes = parent.getElementsByTagNameNS(ns, name);
  requireValid(nodes.length === 1);
  return nodes[0]!;
}

function value(parent: Element, name: string) {
  const el = only(parent, UPO, name);
  requireValid(el.parentNode === parent && el.textContent);
  return el.textContent;
}

function instant(text: string) {
  requireValid(/(?:Z|[+-]\d\d:\d\d)$/.test(text));
  const time = new Date(text);
  requireValid(Number.isFinite(time.getTime()));
  return time;
}

function authenticate(xml: string, environment: KsefEnvironment, signerSha256: string) {
  const root = parse(xml);
  const signature = only(root, DS, "Signature");
  requireValid(signature.parentNode === root);
  const cert = new X509Certificate(Buffer.from(only(signature, DS, "X509Certificate").textContent!, "base64"));
  requireValid(cert.fingerprint256.replaceAll(":", "").toLowerCase() === signerSha256);
  const verifier = new SignedXml({ publicCert: cert.toString(), getCertFromKeyInfo: () => null });
  verifier.loadSignature(signature);
  requireValid(verifier.signatureAlgorithm === "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256" && C14N.includes(verifier.canonicalizationAlgorithm!));
  const refs = verifier.getReferences();
  const [whole, props] = refs;
  requireValid(refs.length === 2 && whole?.uri === "" && props?.uri === "#SignedProperties");
  requireValid(whole.digestAlgorithm === SHA256 && props.digestAlgorithm === SHA256);
  requireValid(whole.transforms.length === 2 && whole.transforms[0] === DS + "enveloped-signature" && C14N.includes(whole.transforms[1]!));
  requireValid(props.transforms.length === 1 && C14N.includes(props.transforms[0]!));
  requireValid(verifier.checkSignature(xml));

  // Read only the authenticated references, never invoice fields from the input DOM or KeyInfo.
  const [receipt, properties] = verifier.getSignedReferences();
  const signed = parse(properties!);
  requireValid(signed.namespaceURI === XADES && signed.localName === "SignedProperties");
  const digest = only(signed, XADES, "CertDigest");
  requireValid(only(digest, DS, "DigestMethod").getAttribute("Algorithm") === SHA256 && only(digest, DS, "DigestValue").textContent === sha256Base64(cert.raw));
  const signedAt = instant(only(signed, XADES, "SigningTime").textContent!);
  requireValid(+signedAt >= Date.parse(cert.validFrom) && +signedAt <= Date.parse(cert.validTo) && +signedAt <= Date.now() + 300_000);

  const upo = parse(receipt!);
  requireValid(upo.namespaceURI === UPO && upo.localName === "Potwierdzenie");
  requireValid(value(upo, "NazwaPodmiotuPrzyjmujacego") === RECEIVER[environment]);
  requireValid(value(upo, "KodFormularza") === "FA (3)" && value(upo, "NazwaStrukturyLogicznej") === "Schemat_FA(3)_v1-0E.xsd");
  const doc = only(upo, UPO, "Dokument");
  requireValid(doc.parentNode === upo);
  const sellerNip = value(doc, "NipSprzedawcy");
  // UPO v4-3 permits one optional separator; FA(3) and the API use a single 12-digit hex group.
  const ksefNumber = value(doc, "NumerKSeFDokumentu").replace(/^(.{26})-([A-F0-9]{6}-[A-F0-9]{2})$/, "$1$2");
  requireValid(ksefNumber.startsWith(sellerNip + "-") && /^\d{10}-\d{8}-[A-F0-9]{12}-[A-F0-9]{2}$/.test(ksefNumber));
  const submittedAt = instant(value(doc, "DataPrzeslaniaDokumentu"));
  const acceptedAt = instant(value(doc, "DataNadaniaNumeruKSeF"));
  requireValid(submittedAt <= acceptedAt && +acceptedAt <= +signedAt + 1000);
  const evidence = {
    sellerNip, ksefNumber, submittedAt, acceptedAt,
    sessionReference: value(upo, "NumerReferencyjnySesji"),
    invoiceNumber: value(doc, "NumerFaktury"),
    issueDate: value(doc, "DataWystawieniaFaktury"),
    xmlSha256: value(doc, "SkrotDokumentu"),
  };
  // The published v4-3 XSD fixes the production name even for TE/TR. Only adapt the validation copy,
  // after checking the exact signed name. The enveloped signature is already outside the signed reference.
  only(upo, UPO, "NazwaPodmiotuPrzyjmujacego").textContent = RECEIVER.prod;
  return { evidence, payload: new XMLSerializer().serializeToString(upo) };
}

/** A single-invoice XAdES receipt, authenticated by an independently configured MF leaf certificate pin. */
export async function verifyUpo(xml: string, environment: KsefEnvironment, signerSha256: string) {
  let result;
  try {
    result = authenticate(xml, environment, signerSha256);
  } catch {
    // Do not surface untrusted parser or signature diagnostics to clients or logs.
    return null;
  }
  return (await validateWithXsd(result.payload, UPO_XSD)).valid ? result.evidence : null;
}
