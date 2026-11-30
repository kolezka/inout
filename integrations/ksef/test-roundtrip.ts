#!/usr/bin/env bun
// Full KSeF TEST round trip with synthetic data. Usage: bun integrations/ksef/test-roundtrip.ts [--lab /tmp/ksef-lab] [--foreign]
// --foreign sends a USD invoice for a service to a US company (rate np I, buyer KodKraju + NrID, reverse charge).
// Secrets (private key, tokens, session AES key) stay in memory or under the lab dir; evidence has none.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createKsefClient, KsefError } from "./client.ts";
import { buildFa3Xml, sha256Base64 } from "./fa3.ts";
import { generateSyntheticNip, generateTestSealCertificate } from "./selfsigned.ts";
import { parseUpo } from "./upo.ts";
import { validateFa3, validateWithXsd, UPO_XSD } from "./validate.ts";

const labIdx = process.argv.indexOf("--lab");
const LAB = labIdx > 0 ? process.argv[labIdx + 1]! : "/tmp/ksef-lab";
const FOREIGN = process.argv.includes("--foreign");
if (!LAB.startsWith("/tmp/")) throw new Error("lab dir must be under /tmp (keeps keys out of the repo)");
mkdirSync(join(LAB, "secret"), { recursive: true, mode: 0o700 });
mkdirSync(join(LAB, "out"), { recursive: true });

const steps: Array<{ step: string; at: string; [k: string]: unknown }> = [];
const log = (step: string, data: Record<string, unknown> = {}) => {
  const e = { step, at: new Date().toISOString(), ...data };
  steps.push(e);
  console.log(JSON.stringify(e));
};

const client = createKsefClient({ environment: "test" });
const sellerNip = generateSyntheticNip();
let buyerNip = generateSyntheticNip();
while (buyerNip === sellerNip) buyerNip = generateSyntheticNip();

const cert = generateTestSealCertificate({ nip: sellerNip, organizationName: "Syntetyczny Sprzedawca Testowy sp. z o.o." });
writeFileSync(join(LAB, "secret", "seal-key.pem"), cert.keyPem, { mode: 0o600 });
writeFileSync(join(LAB, "secret", "seal-cert.pem"), cert.certPem, { mode: 0o600 });

try {
  const ch = await client.authChallenge();
  log("1.authChallenge", { challenge: ch.challenge, timestamp: ch.timestamp });

  const auth = await client.authenticateXades(cert.certPem, cert.keyPem, sellerNip);
  log("2a.xadesSubmitted", { authReferenceNumber: auth.referenceNumber, certSha256: cert.sha256Fingerprint });
  const authStatus = await client.waitForAuth(auth);
  log("2b.authStatus", { code: authStatus.status.code, description: authStatus.status.description, method: (authStatus.authenticationMethodInfo as any)?.code });
  const tokens = await client.redeemToken(auth);
  log("2c.tokenRedeemed", { accessTokenValidUntil: tokens.accessToken.validUntil, refreshTokenValidUntil: tokens.refreshToken.validUntil });
  const at = tokens.accessToken.token;

  const keys = await client.getPublicKeys();
  log("3a.publicKeys", { keys: keys.map((k) => ({ usage: k.usage, publicKeyId: k.publicKeyId, validTo: k.validTo, sha256: sha256Base64(Buffer.from(k.certificate, "base64")) })) });

  const today = new Date().toISOString().slice(0, 10);
  const invoiceNumber = `SYN/${today}/${Date.now().toString(36).toUpperCase()}`;
  const seller = { nip: sellerNip, name: "Syntetyczny Sprzedawca Testowy sp. z o.o.", address: { countryCode: "PL", line1: "ul. Fikcyjna 1", line2: "00-001 Warszawa" } };
  const xml = FOREIGN
    ? buildFa3Xml({
        seller,
        buyer: { id: { countryCode: "US", id: "12-3456789" }, name: "Synthetic Test Buyer Inc.", address: { countryCode: "US", line1: "100 Example Street", line2: "San Francisco, CA 94105" } },
        invoiceNumber,
        issueDate: today,
        currency: "USD",
        reverseCharge: true,
        systemInfo: "inout-ksef-lab",
        lines: [{ name: "Software development services (synthetic data)", unit: "h", quantity: "2", unitNetPrice: "100.00", netAmount: "200.00", vatRate: "np I" }],
        totals: [{ vatRate: "np I", net: "200.00" }],
        grossTotal: "200.00",
      })
    : buildFa3Xml({
        seller,
        buyer: { nip: buyerNip, name: "Syntetyczny Nabywca Testowy S.A.", address: { countryCode: "PL", line1: "ul. Wymyslona 2", line2: "00-002 Warszawa" } },
        invoiceNumber,
        issueDate: today,
        currency: "PLN",
        systemInfo: "inout-ksef-lab",
        lines: [{ name: "Usluga testowa (dane syntetyczne)", unit: "szt.", quantity: "2", unitNetPrice: "100.00", netAmount: "200.00", vatRate: "23" }],
        totals: [{ vatRate: "23", net: "200.00", vat: "46.00" }],
        grossTotal: "246.00",
      });
  writeFileSync(join(LAB, "out", "invoice.xml"), xml);
  const v = await validateFa3(xml);
  log("3b.fa3Validated", { valid: v.valid, method: v.method, errors: v.errors });
  if (!v.valid) throw new Error("FA(3) XSD validation failed");

  const session = await client.openOnlineSession(at, { publicKeys: keys });
  log("3c.sessionOpened", { sessionReferenceNumber: session.referenceNumber, validUntil: session.validUntil });

  const sent = await client.sendInvoice(at, session, xml);
  log("4.invoiceSent", { invoiceReferenceNumber: sent.invoiceReferenceNumber, invoiceHashB64: sent.invoiceHashB64 });

  const st = await client.waitForInvoice(at, session.referenceNumber, sent.invoiceReferenceNumber);
  log("5.invoiceStatus", { code: st.status.code, description: st.status.description, details: st.status.details, ksefNumber: st.ksefNumber, acquisitionDate: st.acquisitionDate, invoicingDate: st.invoicingDate, permanentStorageDate: st.permanentStorageDate, invoiceHash: st.invoiceHash });
  if (st.status.code !== 200 || !st.ksefNumber) throw new Error(`invoice not accepted: ${JSON.stringify(st.status)}`);

  await client.closeSession(at, session.referenceNumber);
  log("6a.sessionClosed");
  const ss = await (async () => {
    for (let i = 0; i < 60; i++) {
      const s = await client.getSessionStatus(at, session.referenceNumber);
      if (s.status.code !== 100 && s.status.code !== 170) return s;
      await Bun.sleep(2000);
    }
    return client.getSessionStatus(at, session.referenceNumber);
  })();
  log("6b.sessionStatus", { code: ss.status.code, description: ss.status.description, invoiceCount: ss.invoiceCount, successfulInvoiceCount: ss.successfulInvoiceCount, upoPages: ss.upo?.pages.map((p) => p.referenceNumber) });

  const upoXml = await client.getUpo(at, session.referenceNumber, st.ksefNumber);
  const upoPath = join(LAB, "out", "upo-invoice.xml");
  writeFileSync(upoPath, upoXml);
  const upo = parseUpo(upoXml);
  const upoXsd = await validateWithXsd(upoXml, UPO_XSD).catch((e) => ({ valid: false, method: "xmllint", errors: [String(e)] }));
  const doc = upo.documents[0]!;
  log("7.upo", { upoPath, upoSha256: sha256Base64(upoXml), upoXsdValid: upoXsd.valid, upoXsdErrors: upoXsd.errors, parsed: upo });

  let sessionUpoPath: string | undefined;
  const page = ss.upo?.pages[0];
  if (page) {
    const sx = await client.getSessionUpo(at, session.referenceNumber, page.referenceNumber);
    sessionUpoPath = join(LAB, "out", "upo-session.xml");
    writeFileSync(sessionUpoPath, sx);
  }

  const checks = {
    upoKsefNumberMatchesStatus: doc.ksefNumber === st.ksefNumber,
    upoHashMatchesSentHash: doc.invoiceHash === sent.invoiceHashB64,
    upoSellerNipMatches: doc.sellerNip === sellerNip,
  };
  const evidence = {
    environment: "test",
    baseUrl: client.baseUrl,
    finishedAt: new Date().toISOString(),
    syntheticData: FOREIGN ? { sellerNip, buyer: "US 12-3456789", currency: "USD", rate: "np I", invoiceNumber, net: "200.00", gross: "200.00" } : { sellerNip, buyerNip, invoiceNumber, net: "200.00", vat: "46.00", gross: "246.00" },
    authReferenceNumber: auth.referenceNumber,
    authMethod: (authStatus.authenticationMethodInfo as any)?.code,
    sessionReferenceNumber: session.referenceNumber,
    invoiceReferenceNumber: sent.invoiceReferenceNumber,
    invoiceHashB64: sent.invoiceHashB64,
    ksefNumber: st.ksefNumber,
    acquisitionDate: st.acquisitionDate,
    upo: { path: upoPath, sessionUpoPath, sha256: sha256Base64(upoXml), ksefNumber: doc.ksefNumber, invoiceHash: doc.invoiceHash, ksefNumberAssignedAt: doc.ksefNumberAssignedAt, submittedAt: doc.submittedAt, xsdValid: upoXsd.valid },
    checks,
    steps,
  };
  writeFileSync(join(LAB, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log("EVIDENCE", join(LAB, "evidence.json"), JSON.stringify(checks));
  if (!Object.values(checks).every(Boolean)) process.exit(2);
} catch (e) {
  const err = e as KsefError;
  log("FAILED", { kind: err.kind, status: err.status, message: err.message, body: err.body });
  writeFileSync(join(LAB, "evidence.json"), JSON.stringify({ failed: true, steps }, null, 2));
  process.exit(1);
}
