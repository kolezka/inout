import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AsnParser } from "@peculiar/asn1-schema";
import { Certificate, id_ce_keyUsage, KeyUsage, KeyUsageFlags } from "@peculiar/asn1-x509";
import { prepareSigningKey } from "../../../integrations/ksef/xades.ts";
import type { KsefEnvironment } from "../../../integrations/ksef/client.ts";
import { isValidNip } from "../../../packages/domain/src/invoices.ts";

export class CredentialError extends Error {}

export interface KsefCredentials {
  nip: string;
  certPem: string;
  keyPem: string;
  passphrase?: string;
  environment?: string;
  subjectIdentifierType?: string;
}

/** A worker-only secret injection. The environment label belongs to the bundle, not the target URL. */
export function credentialsFromEnv(env: Record<string, string | undefined>): KsefCredentials | null {
  const nip = env.KSEF_NIP?.trim();
  const certPem = env.KSEF_SEAL_CERT_PEM?.trim();
  const keyPem = env.KSEF_SEAL_KEY_PEM?.trim();
  const passphrase = env.KSEF_SEAL_KEY_PASSPHRASE || undefined;
  const environment = env.KSEF_CREDENTIALS_ENV || undefined;
  const subjectIdentifierType = env.KSEF_SUBJECT_IDENTIFIER_TYPE || undefined;
  if (!nip && !certPem && !keyPem && !passphrase && !environment && !subjectIdentifierType) return null;
  if (!nip || !certPem || !keyPem) throw new CredentialError("Set KSEF_NIP, KSEF_SEAL_CERT_PEM and KSEF_SEAL_KEY_PEM together");
  return { nip, certPem, keyPem, passphrase, environment, subjectIdentifierType };
}

export function loadCredentials(dir: string): KsefCredentials {
  const read = (file: string, optional = false) => {
    try {
      return readFileSync(join(dir, file), "utf8");
    } catch (e) {
      if (optional && (e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new CredentialError(`Cannot read KSeF secret file: ${file}`);
    }
  };
  return {
    nip: read("nip")!.trim(),
    certPem: read("seal-cert.pem")!.trim(),
    keyPem: read("seal-key.pem")!.trim(),
    // Strip the secret file's one terminal newline, never meaningful whitespace.
    passphrase: read("seal-key.passphrase", true)?.replace(/\r?\n$/, ""),
    environment: read("environment", true)?.trim(),
    subjectIdentifierType: read("subject-identifier-type", true)?.trim(),
  };
}

export function workerCredentials(env: Record<string, string | undefined>) {
  const injected = credentialsFromEnv(env);
  if (!env.KSEF_SECRETS_DIR) return injected;
  if (injected) throw new CredentialError("Choose one KSeF credential source: files or worker secrets");
  return loadCredentials(env.KSEF_SECRETS_DIR);
}

export function checkValidity(cert: X509Certificate) {
  const now = Date.now();
  if (!(Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo)))
    throw new CredentialError("KSeF certificate is outside its validity period");
}

/** Check the leaf locally before even asking for a challenge. MF verifies the chain and the right to act for the context NIP. */
export function prepareCredentials(creds: KsefCredentials, target: KsefEnvironment) {
  if (!/^\d{10}$/.test(creds.nip) || !isValidNip(creds.nip)) throw new CredentialError("Invalid KSeF context NIP");
  if (creds.environment !== undefined && creds.environment !== target) throw new CredentialError("Wrong KSeF credential environment");
  const subjectIdentifierType = creds.subjectIdentifierType ?? "certificateSubject";
  if (subjectIdentifierType !== "certificateSubject" && subjectIdentifierType !== "certificateFingerprint")
    throw new CredentialError("Invalid KSeF subject identifier type");
  try {
    const cert = new X509Certificate(creds.certPem);
    checkValidity(cert);
    const selfIssued = cert.issuer === cert.subject;
    const legacyTest = target === "test" && selfIssued;
    if (cert.ca || (!legacyTest && (!creds.environment || selfIssued))) throw new CredentialError("Expected an environment-bound KSeF end-entity certificate");
    const encrypted = creds.keyPem.startsWith("-----BEGIN ENCRYPTED PRIVATE KEY-----");
    if ((!legacyTest && !encrypted) || encrypted !== !!creds.passphrase)
      throw new CredentialError("Expected encrypted PKCS#8 and its passphrase");
    // Node's X509Certificate.keyUsage is *extended* key usage, not the KeyUsage bit string.
    const extensions = AsnParser.parse(cert.raw, Certificate).tbsCertificate.extensions;
    const usage = extensions?.filter((ext) => ext.extnID === id_ce_keyUsage);
    const flags = usage?.length === 1 ? AsnParser.parse(usage[0]!.extnValue, KeyUsage).toNumber() : 0;
    if (flags !== KeyUsageFlags.digitalSignature && !(legacyTest && flags === (KeyUsageFlags.digitalSignature | KeyUsageFlags.nonRepudiation)))
      throw new CredentialError("Expected KSeF type 1 (Digital Signature), not Offline");
    const key = prepareSigningKey(creds);
    return { nip: creds.nip, cert, key, subjectIdentifierType } as const;
  } catch (e) {
    if (e instanceof CredentialError) throw e;
    throw new CredentialError("Invalid KSeF certificate, private key or passphrase");
  }
}
