// Enveloped XAdES-BES signer for the KSeF AuthTokenRequest document, without an XML library.
// Every signed fragment is emitted already in Exclusive XML Canonicalization (exc-c14n) form, so the bytes we
// hash are exactly what a verifier gets after canonicalizing the parsed document. That only holds for XML we
// generate ourselves (buildAuthTokenRequestXml); do not feed arbitrary XML into signEnveloped.
import { constants, createHash, createPrivateKey, sign, X509Certificate, type KeyObject } from "node:crypto";

const NS_DS = "http://www.w3.org/2000/09/xmldsig#";
const NS_XADES = "http://uri.etsi.org/01903/v1.3.2#";
const ALG_EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ALG_ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const ALG_RSA_SHA256 = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";
const ALG_ECDSA_SHA256 = "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256";
const ALG_SHA256 = "http://www.w3.org/2001/04/xmlenc#sha256";
const TYPE_SIGNED_PROPS = "http://uri.etsi.org/01903#SignedProperties";
export const AUTH_NS = "http://ksef.mf.gov.pl/auth/token/2.0";

export function c14nText(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\r", "&#xD;");
}
export function c14nAttr(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;")
    .replaceAll("\t", "&#x9;")
    .replaceAll("\n", "&#xA;")
    .replaceAll("\r", "&#xD;");
}

export type AuthContextIdentifier = { type: "Nip"; value: string } | { type: "InternalId"; value: string } | { type: "NipVatUe"; value: string };

/** AuthTokenRequest (auth schema 2.0 namespace) in canonical form: no XML declaration, no insignificant whitespace. */
export function buildAuthTokenRequestXml(args: {
  challenge: string;
  context: AuthContextIdentifier;
  subjectIdentifierType?: "certificateSubject" | "certificateFingerprint";
}): string {
  const subj = args.subjectIdentifierType ?? "certificateSubject";
  return (
    `<AuthTokenRequest xmlns="${AUTH_NS}">` +
    `<Challenge>${c14nText(args.challenge)}</Challenge>` +
    `<ContextIdentifier><${args.context.type}>${c14nText(args.context.value)}</${args.context.type}></ContextIdentifier>` +
    `<SubjectIdentifierType>${subj}</SubjectIdentifierType>` +
    `</AuthTokenRequest>`
  );
}

const sha256b64 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("base64");

/** .NET X500DistinguishedName.Name style ("CN=a, OID.2.5.4.97=b, O=c, C=PL"), most-specific first. */
export function issuerNameDotNet(cert: X509Certificate): string {
  const map: Record<string, string> = { organizationIdentifier: "OID.2.5.4.97", "2.5.4.97": "OID.2.5.4.97" };
  return cert.issuer
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf("=");
      const k = line.slice(0, i);
      return `${map[k] ?? k}=${line.slice(i + 1)}`;
    })
    .reverse()
    .join(", ");
}

export interface SignOptions {
  certPem: string;
  keyPem: string | KeyObject;
  passphrase?: string;
  signingTime?: Date;
}

function signingMaterial({ certPem, keyPem, passphrase }: SignOptions) {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(certPem);
  } catch {
    throw new Error("Invalid KSeF certificate");
  }
  let key: KeyObject;
  try {
    key = typeof keyPem === "string" ? createPrivateKey({ key: keyPem, passphrase }) : keyPem;
  } catch {
    throw new Error("Invalid KSeF private key or passphrase");
  }
  if (key?.type !== "private") throw new Error("Expected a KSeF private key");
  const rsa = key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048;
  const ec = key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
  if (!rsa && !ec) throw new Error("Unsupported KSeF signing key: expected RSA >= 2048 bits or EC P-256");
  if (!cert.checkPrivateKey(key)) throw new Error("KSeF private key does not match certificate");
  return { cert, key, algorithm: ec ? ALG_ECDSA_SHA256 : ALG_RSA_SHA256 };
}

/** Validate the signing pair once at startup and retain only the private KeyObject, not its PEM or passphrase. */
export function prepareSigningKey(opts: SignOptions): KeyObject {
  return signingMaterial(opts).key;
}

/** Signs a canonical-form XML document with an enveloped XAdES-BES signature appended as the root's last child. */
export function signEnveloped(canonicalXml: string, opts: SignOptions): string {
  if (canonicalXml.startsWith("<?xml")) throw new Error("signEnveloped expects canonical XML without declaration");
  const closeIdx = canonicalXml.lastIndexOf("</");
  if (closeIdx < 0) throw new Error("no root closing tag");
  const { cert, key, algorithm } = signingMaterial(opts);
  const certB64 = cert.raw.toString("base64");
  const certDigest = sha256b64(cert.raw);
  const serialDec = BigInt("0x" + cert.serialNumber).toString(10);
  const issuer = issuerNameDotNet(cert);
  const signingTime = (opts.signingTime ?? new Date()).toISOString().replace(/\.\d{3}Z$/, "Z");
  const sigId = "Signature";
  const spId = "SignedProperties";

  const ds = (tag: string) => `ds:${tag}`;
  const dsNs = `xmlns:ds="${NS_DS}"`;
  // Canonical SignedProperties: xades ns rendered on the element, ds ns rendered on each first-used ds element.
  const signedProps =
    `<xades:SignedProperties xmlns:xades="${NS_XADES}" Id="${spId}">` +
    `<xades:SignedSignatureProperties>` +
    `<xades:SigningTime>${signingTime}</xades:SigningTime>` +
    `<xades:SigningCertificate><xades:Cert><xades:CertDigest>` +
    `<${ds("DigestMethod")} ${dsNs} Algorithm="${ALG_SHA256}"></${ds("DigestMethod")}>` +
    `<${ds("DigestValue")} ${dsNs}>${certDigest}</${ds("DigestValue")}>` +
    `</xades:CertDigest><xades:IssuerSerial>` +
    `<${ds("X509IssuerName")} ${dsNs}>${c14nText(issuer)}</${ds("X509IssuerName")}>` +
    `<${ds("X509SerialNumber")} ${dsNs}>${serialDec}</${ds("X509SerialNumber")}>` +
    `</xades:IssuerSerial></xades:Cert></xades:SigningCertificate>` +
    `</xades:SignedSignatureProperties>` +
    `</xades:SignedProperties>`;

  const docDigest = sha256b64(canonicalXml);
  const spDigest = sha256b64(signedProps);
  const t = (alg: string) => `<ds:Transform Algorithm="${alg}"></ds:Transform>`;
  const signedInfo =
    `<ds:SignedInfo ${dsNs}>` +
    `<ds:CanonicalizationMethod Algorithm="${ALG_EXC_C14N}"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="${algorithm}"></ds:SignatureMethod>` +
    `<ds:Reference URI=""><ds:Transforms>${t(ALG_ENVELOPED)}${t(ALG_EXC_C14N)}</ds:Transforms>` +
    `<ds:DigestMethod Algorithm="${ALG_SHA256}"></ds:DigestMethod><ds:DigestValue>${docDigest}</ds:DigestValue></ds:Reference>` +
    `<ds:Reference Type="${TYPE_SIGNED_PROPS}" URI="#${spId}"><ds:Transforms>${t(ALG_EXC_C14N)}</ds:Transforms>` +
    `<ds:DigestMethod Algorithm="${ALG_SHA256}"></ds:DigestMethod><ds:DigestValue>${spDigest}</ds:DigestValue></ds:Reference>` +
    `</ds:SignedInfo>`;

  let sigValue: string;
  try {
    // XMLDSig ECDSA encodes fixed-width r || s, not the ASN.1 DER used by default.
    sigValue = sign("sha256", Buffer.from(signedInfo), algorithm === ALG_ECDSA_SHA256
      ? { key, dsaEncoding: "ieee-p1363" }
      : { key, padding: constants.RSA_PKCS1_PADDING }).toString("base64");
  } catch {
    throw new Error("KSeF XAdES signing failed");
  }

  const signature =
    `<ds:Signature ${dsNs} Id="${sigId}">` +
    signedInfo +
    `<ds:SignatureValue>${sigValue}</ds:SignatureValue>` +
    `<ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certB64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>` +
    `<ds:Object><xades:QualifyingProperties xmlns:xades="${NS_XADES}" Target="#${sigId}">${signedProps}</xades:QualifyingProperties></ds:Object>` +
    `</ds:Signature>`;

  return `<?xml version="1.0" encoding="UTF-8"?>` + canonicalXml.slice(0, closeIdx) + signature + canonicalXml.slice(closeIdx);
}
