// Self-signed "company seal" certificate generator for the KSeF TEST environment only.
// KSeF TEST accepts self-signed certificates that mimic a qualified seal (organizationIdentifier=VATPL-<NIP>).
// Never use these certificates outside TEST: DEMO/PROD reject them and require qualified or KSeF certificates.
import { createSign, generateKeyPairSync, randomBytes, X509Certificate, createPublicKey } from "node:crypto";

// ---- minimal DER encoder ----
function derLen(n: number): Uint8Array {
  if (n < 0x80) return Uint8Array.of(n);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}
function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
export function tlv(tag: number, ...content: Uint8Array[]): Uint8Array {
  const body = concat(content);
  return concat([Uint8Array.of(tag), derLen(body.length), body]);
}
const seq = (...c: Uint8Array[]) => tlv(0x30, ...c);
const set = (...c: Uint8Array[]) => tlv(0x31, ...c);
const utf8 = (s: string) => tlv(0x0c, new TextEncoder().encode(s));
const printable = (s: string) => tlv(0x13, new TextEncoder().encode(s));
const nul = () => Uint8Array.of(0x05, 0x00);
const bool = (v: boolean) => Uint8Array.of(0x01, 0x01, v ? 0xff : 0x00);
const octet = (c: Uint8Array) => tlv(0x04, c);
const bitString = (c: Uint8Array, unused = 0) => tlv(0x03, Uint8Array.of(unused), c);
const explicit = (n: number, c: Uint8Array) => tlv(0xa0 + n, c);

function intFromBytes(b: Uint8Array): Uint8Array {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  let v: Uint8Array = b.slice(i);
  if (v[0]! & 0x80) v = concat([Uint8Array.of(0), v]);
  return tlv(0x02, v);
}
export function oid(dotted: string): Uint8Array {
  const parts = dotted.split(".").map(Number);
  const out: number[] = [40 * parts[0]! + parts[1]!];
  for (const p of parts.slice(2)) {
    const stack: number[] = [p & 0x7f];
    let v = Math.floor(p / 128);
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(...stack);
  }
  return tlv(0x06, Uint8Array.from(out));
}
function utcTime(d: Date): Uint8Array {
  const p = (n: number) => String(n).padStart(2, "0");
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, new TextEncoder().encode(s));
}

const OID = {
  countryName: "2.5.4.6",
  organizationName: "2.5.4.10",
  commonName: "2.5.4.3",
  organizationIdentifier: "2.5.4.97",
  sha256WithRSA: "1.2.840.113549.1.1.11",
  keyUsage: "2.5.29.15",
  basicConstraints: "2.5.29.19",
};

export interface SelfSignedSeal {
  certPem: string;
  keyPem: string;
  certDerB64: string;
  sha256Fingerprint: string;
}

export interface SealSubject {
  nip: string;
  organizationName: string;
  commonName?: string;
}

/** Generates an RSA-2048 self-signed seal certificate with organizationIdentifier=VATPL-<nip>. TEST environment only. */
export function generateTestSealCertificate(subject: SealSubject, validDays = 30): SelfSignedSeal {
  if (!/^\d{10}$/.test(subject.nip)) throw new Error("nip must be 10 digits");
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = new Uint8Array(publicKey.export({ type: "spki", format: "der" }));
  const rdn = (o: string, v: Uint8Array) => set(seq(oid(o), v));
  const name = seq(
    rdn(OID.countryName, printable("PL")),
    rdn(OID.organizationName, utf8(subject.organizationName)),
    rdn(OID.organizationIdentifier, utf8(`VATPL-${subject.nip}`)),
    rdn(OID.commonName, utf8(subject.commonName ?? subject.organizationName)),
  );
  const algId = seq(oid(OID.sha256WithRSA), nul());
  const now = new Date(Date.now() - 60_000);
  const notAfter = new Date(now.getTime() + validDays * 86_400_000);
  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f;
  const extensions = explicit(
    3,
    seq(
      seq(oid(OID.basicConstraints), bool(true), octet(seq())),
      // digitalSignature | nonRepudiation
      seq(oid(OID.keyUsage), bool(true), octet(bitString(Uint8Array.of(0xc0), 6))),
    ),
  );
  const tbs = seq(
    explicit(0, intFromBytes(Uint8Array.of(2))),
    intFromBytes(serial),
    algId,
    name,
    seq(utcTime(now), utcTime(notAfter)),
    name,
    spki,
    extensions,
  );
  const signer = createSign("sha256");
  signer.update(tbs);
  const sig = new Uint8Array(signer.sign(privateKey));
  const der = seq(tbs, algId, bitString(sig));
  const b64 = Buffer.from(der).toString("base64");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
  const x = new X509Certificate(certPem);
  if (!x.verify(createPublicKey(certPem))) throw new Error("self-signed certificate failed self-verification");
  return {
    certPem,
    keyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    certDerB64: b64,
    sha256Fingerprint: x.fingerprint256.replaceAll(":", "").toLowerCase(),
  };
}

/** NIP checksum: weights 6,5,7,2,3,4,5,6,7; sum mod 11 must equal the 10th digit (10 is invalid). */
export function isValidNip(nip: string): boolean {
  if (!/^\d{10}$/.test(nip)) return false;
  const w = [6, 5, 7, 2, 3, 4, 5, 6, 7];
  const sum = w.reduce((s, wi, i) => s + wi * Number(nip[i]), 0);
  const c = sum % 11;
  return c !== 10 && c === Number(nip[9]);
}

/** Random synthetic NIP matching FA(3) TNrNIP with a valid checksum (for TEST data only). */
export function generateSyntheticNip(): string {
  for (;;) {
    const d = Array.from(randomBytes(9), (b) => b % 10);
    if (d[0] === 0) d[0] = 9;
    if (d[1] === 0 && d[2] === 0) continue; // TNrNIP excludes every x00 prefix.
    const w = [6, 5, 7, 2, 3, 4, 5, 6, 7];
    const c = w.reduce((s, wi, i) => s + wi * d[i]!, 0) % 11;
    if (c === 10) continue;
    return d.join("") + String(c);
  }
}
