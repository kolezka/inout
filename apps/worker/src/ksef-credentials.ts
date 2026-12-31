import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AsnParser } from "@peculiar/asn1-schema";
import { Certificate, id_ce_keyUsage, KeyUsage, KeyUsageFlags } from "@peculiar/asn1-x509";
import { prepareSigningKey } from "../../../integrations/ksef/xades.ts";
import type { KsefEnvironment } from "../../../integrations/ksef/client.ts";
import { isValidNip } from "../../../packages/domain/src/invoices.ts";

export class CredentialError extends Error {}

export interface CertificateCredentials {
  nip: string;
  certPem: string;
  keyPem: string;
  passphrase?: string;
  environment?: string;
  subjectIdentifierType?: string;
}

interface TokenCredentials {
  nip: string;
  environment: string;
  ksefToken: string;
}

export type KsefCredentials = CertificateCredentials | TokenCredentials;

function parseBundle(input: Partial<CertificateCredentials> & { ksefToken?: string }): KsefCredentials {
  const { nip, environment, ksefToken, certPem, keyPem, passphrase, subjectIdentifierType } = input;
  if (ksefToken !== undefined) {
    if ([certPem, keyPem, passphrase, subjectIdentifierType].some((v) => v !== undefined))
      throw new CredentialError("Choose one KSeF authentication method: token or certificate");
    if (!nip || !environment) throw new CredentialError("A KSeF token requires a context NIP and credential environment");
    if (!ksefToken || /\s/.test(ksefToken)) throw new CredentialError("Expected a single non-empty KSeF token");
    return { nip, environment, ksefToken };
  }
  if (!nip || !certPem || !keyPem) throw new CredentialError("Set KSEF_NIP with KSEF_TOKEN or with KSEF_SEAL_CERT_PEM and KSEF_SEAL_KEY_PEM together");
  return { nip, certPem, keyPem, passphrase, environment, subjectIdentifierType };
}

/** Empty Compose defaults mean absent. The credential label is independent of the target URL. */
export function credentialsFromEnv(env: Record<string, string | undefined>): KsefCredentials | null {
  const input = {
    nip: env.KSEF_NIP?.trim() || undefined,
    environment: env.KSEF_CREDENTIALS_ENV || undefined,
    ksefToken: env.KSEF_TOKEN || undefined,
    certPem: env.KSEF_SEAL_CERT_PEM?.trim() || undefined,
    keyPem: env.KSEF_SEAL_KEY_PEM?.trim() || undefined,
    passphrase: env.KSEF_SEAL_KEY_PASSPHRASE || undefined,
    subjectIdentifierType: env.KSEF_SUBJECT_IDENTIFIER_TYPE || undefined,
  };
  return Object.values(input).some(Boolean) ? parseBundle(input) : null;
}

export function loadCredentials(dir: string): KsefCredentials {
  const read = (file: string) => {
    try {
      // Strip one terminal newline, never meaningful whitespace in a passphrase.
      return readFileSync(join(dir, file), "utf8").replace(/\r?\n$/, "");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new CredentialError(`Cannot read KSeF secret file: ${file}`);
    }
  };
  return parseBundle({
    nip: read("nip")?.trim(),
    environment: read("environment")?.trim(),
    ksefToken: read("token"),
    certPem: read("seal-cert.pem")?.trim(),
    keyPem: read("seal-key.pem")?.trim(),
    passphrase: read("seal-key.passphrase"),
    subjectIdentifierType: read("subject-identifier-type")?.trim(),
  });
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

/** Check local constraints before requesting a challenge. MF verifies rights for the context NIP. */
export function prepareCredentials(creds: KsefCredentials, target: KsefEnvironment) {
  if (!/^\d{10}$/.test(creds.nip) || !isValidNip(creds.nip)) throw new CredentialError("Invalid KSeF context NIP");
  if (creds.environment !== undefined && creds.environment !== target) throw new CredentialError("Wrong KSeF credential environment");
  if ("ksefToken" in creds) return { method: "token", nip: creds.nip, ksefToken: creds.ksefToken } as const;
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
    return { method: "certificate", nip: creds.nip, cert, key, subjectIdentifierType } as const;
  } catch (e) {
    if (e instanceof CredentialError) throw e;
    throw new CredentialError("Invalid KSeF certificate, private key or passphrase");
  }
}
