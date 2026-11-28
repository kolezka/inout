// KSeF 2.0 transport crypto: AES-256-CBC/PKCS#7 invoice encryption, RSA-OAEP-SHA256 key wrapping, SHA-256 hashes.
import { constants, createCipheriv, createDecipheriv, createHash, publicEncrypt, randomBytes, X509Certificate } from "node:crypto";

export function sha256Base64(data: string | Uint8Array): string {
  return createHash("sha256").update(typeof data === "string" ? Buffer.from(data, "utf8") : data).digest("base64");
}

export interface SessionKey {
  key: Uint8Array; // 32 bytes
  iv: Uint8Array; // 16 bytes
}

export function generateSessionKey(): SessionKey {
  return { key: new Uint8Array(randomBytes(32)), iv: new Uint8Array(randomBytes(16)) };
}

export function aesEncrypt(plain: Uint8Array, k: SessionKey): Uint8Array {
  const c = createCipheriv("aes-256-cbc", k.key, k.iv);
  return new Uint8Array(Buffer.concat([c.update(plain), c.final()]));
}

export function aesDecrypt(cipher: Uint8Array, k: SessionKey): Uint8Array {
  const d = createDecipheriv("aes-256-cbc", k.key, k.iv);
  return new Uint8Array(Buffer.concat([d.update(cipher), d.final()]));
}

/** certificate: Base64 DER as returned by GET /security/public-key-certificates. */
export function rsaOaepSha256Encrypt(certificateDerB64: string, data: Uint8Array): Uint8Array {
  const cert = new X509Certificate(Buffer.from(certificateDerB64, "base64"));
  return new Uint8Array(
    publicEncrypt({ key: cert.publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, data),
  );
}

export interface EncryptedInvoice {
  invoiceHash: string;
  invoiceSize: number;
  encryptedInvoiceHash: string;
  encryptedInvoiceSize: number;
  encryptedInvoiceContent: string;
}

export function encryptInvoice(xml: string | Uint8Array, k: SessionKey): EncryptedInvoice {
  const plain = typeof xml === "string" ? new Uint8Array(Buffer.from(xml, "utf8")) : xml;
  const enc = aesEncrypt(plain, k);
  return {
    invoiceHash: sha256Base64(plain),
    invoiceSize: plain.length,
    encryptedInvoiceHash: sha256Base64(enc),
    encryptedInvoiceSize: enc.length,
    encryptedInvoiceContent: Buffer.from(enc).toString("base64"),
  };
}
