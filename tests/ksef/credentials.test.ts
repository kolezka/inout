import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateway } from "../../apps/worker/src/ksef.ts";
import { prepareCredentials, workerCredentials, type CertificateCredentials } from "../../apps/worker/src/ksef-credentials.ts";
import { createKsefClient, type KsefClient } from "../../integrations/ksef/client.ts";
import { generateSyntheticNip, generateTestSealCertificate } from "../../integrations/ksef/selfsigned.ts";

// A fresh synthetic issuer and two usages of one encrypted P-256 key. No network or persistent fixtures.
const dir = mkdtempSync(join(tmpdir(), "inout-secret-test-"));
const write = (name: string, value: string) => writeFileSync(join(dir, name), value, { mode: 0o600 });
const read = (name: string) => readFileSync(join(dir, name), "utf8");
const passphrase = ` ${randomUUID()} `;
const nip = generateSyntheticNip();
const files = { KSEF_SECRETS_DIR: dir };
const openssl = (args: string[]) => {
  const r = spawnSync("openssl", args, { cwd: dir, input: `${passphrase}\n`, stdio: ["pipe", "ignore", "ignore"] });
  if (r.status !== 0) throw new Error("Synthetic OpenSSL fixture failed");
};
let creds: CertificateCredentials;

beforeAll(() => {
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-passout", "stdin"];
  openssl(["req", "-new", "-x509", ...ec, "-subj", "/CN=Synthetic CA", "-keyout", "ca.key", "-out", "ca.crt"]);
  openssl(["req", "-new", ...ec, "-subj", "/CN=Synthetic auth", "-keyout", "seal-key.pem", "-out", "leaf.csr"]);
  for (const [file, usage] of [["seal-cert.pem", "digitalSignature"], ["offline.crt", "nonRepudiation"]] as const) {
    write("extensions", `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,${usage}\n`);
    openssl(["x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-passin", "stdin", "-extfile", "extensions", "-out", file]);
  }
  write("nip", `${nip}\n`);
  write("environment", "demo\n");
  write("seal-key.passphrase", `${passphrase}\r\n`);
  const loaded = workerCredentials(files);
  if (!loaded || !("certPem" in loaded)) throw new Error("Expected a certificate fixture");
  creds = loaded;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("type 1 worker preflight", () => {
  test("reads the encrypted bundle from secret files or worker-only injection; never mixes sources", () => {
    expect(prepareCredentials(creds, "demo").key?.asymmetricKeyType).toBe("ec");
    const env = { KSEF_NIP: nip, KSEF_SEAL_CERT_PEM: creds.certPem, KSEF_SEAL_KEY_PEM: creds.keyPem,
      KSEF_SEAL_KEY_PASSPHRASE: passphrase, KSEF_CREDENTIALS_ENV: "demo" };
    expect(prepareCredentials(workerCredentials(env)!, "demo").key?.asymmetricKeyType).toBe("ec");
    expect(() => workerCredentials({ ...env, ...files })).toThrow(/one KSeF credential source/);
    expect(() => workerCredentials({ KSEF_SEAL_KEY_PASSPHRASE: passphrase })).toThrow(/together/);
  });

  test("rejects type 2 even with a matching key, wrong target, missing label and invalid key secrets before any request", () => {
    let requests = 0;
    const client = createKsefClient({ environment: "demo", fetch: (async (_input, _init) => { requests++; return new Response(); }) as typeof fetch });
    expect(() => createGateway(client, { ...creds, certPem: read("offline.crt") })).toThrow(/type 1/);
    for (const environment of [undefined, "prod", "test"]) expect(() => createGateway(client, { ...creds, environment })).toThrow(/environment/);
    for (const secret of [undefined, "", randomUUID()]) expect(() => createGateway(client, { ...creds, passphrase: secret })).toThrow(/passphrase$/);
    expect(() => createGateway(client, { ...creds, nip: "invalid" })).toThrow(/NIP/);
    expect(() => prepareCredentials(creds, "test")).toThrow(/environment/);
    expect(() => prepareCredentials(creds, "prod")).toThrow(/environment/);
    expect(requests).toBe(0);
  });

  test("only TEST accepts the legacy synthetic RSA seal; expiry is checked locally", () => {
    const subject = { nip, organizationName: "Synthetic" };
    const legacy = { nip, ...generateTestSealCertificate(subject) };
    expect(prepareCredentials(legacy, "test").key?.asymmetricKeyType).toBe("rsa");
    expect(() => prepareCredentials({ ...legacy, environment: "prod" }, "prod")).toThrow(/end-entity/);
    expect(() => prepareCredentials({ nip, ...generateTestSealCertificate(subject, -1) }, "test")).toThrow(/validity/);
  });

  test("an explicit fingerprint identity is signed instead of guessing it from the NIP", async () => {
    let body = "";
    const client = createKsefClient({ environment: "demo", fetch: (async (_input, init) => {
      if (!init?.body) return Response.json({ challenge: "synthetic" });
      body = String(init.body);
      return new Response(null, { status: 401 });
    }) as typeof fetch });
    write("subject-identifier-type", "certificateFingerprint\n");
    const gw = createGateway(client, workerCredentials(files)!);
    await expect(gw.openSession()).rejects.toThrow("KSeF authentication failed");
    expect(body.includes("<SubjectIdentifierType>certificateFingerprint</SubjectIdentifierType>")).toBe(true);
    write("subject-identifier-type", "unknown");
    expect(() => createGateway(client, workerCredentials(files)!)).toThrow(/identifier/);
    rmSync(join(dir, "subject-identifier-type"));
  });

  test("no reauthentication can intervene after a worker has made its final seller check", async () => {
    let authCount = 0;
    let sentWith = "";
    let mode: boolean | undefined;
    const mock = {
      environment: "demo",
      authenticateXades: async () => { authCount++; }, waitForAuth: async () => {},
      redeemToken: async () => ({ accessToken: { token: `local-${authCount}`, validUntil: new Date(Date.now() + 59000).toISOString() } }),
      getPublicKeys: async () => [], openOnlineSession: async () => ({ referenceNumber: "local" }),
      sendInvoice: async (value: string, _session: unknown, _xml: string, offlineMode: boolean) => { mode = offlineMode; sentWith = value; return { invoiceReferenceNumber: "local", invoiceHashB64: "local" }; },
    } as unknown as KsefClient;
    const gw = createGateway(mock, creds);
    const session = await gw.openSession();
    const before = authCount;
    await gw.send(session, "synthetic", true);
    expect(mode).toBe(true);
    expect(authCount).toBe(before);
    expect(sentWith).toBe(`local-${before}`);
  });

  test("worker signs only the auth request and suppresses upstream error bodies in job errors", async () => {
    const urls: URL[] = [];
    let signed = "";
    const client = createKsefClient({ environment: "demo", fetch: (async (input, init) => {
      const url = new URL(String(input));
      urls.push(url);
      if (url.pathname === "/v2/auth/challenge") return Response.json({ challenge: "synthetic" });
      signed = String(init?.body);
      return new Response("synthetic-sensitive-response", { status: 400 });
    }) as typeof fetch });
    const gw = createGateway(client, creds);
    await expect(gw.openSession()).rejects.toMatchObject({ message: "KSeF authentication failed", kind: "rejected", status: 400 });
    expect(urls.map((u) => u.pathname)).toEqual(["/v2/auth/challenge", "/v2/auth/xades-signature"]);
    expect(urls[1]!.searchParams.get("verifyCertificateChain")).toBe("true");
    expect(signed.includes("#ecdsa-sha256")).toBe(true);
    expect(signed.includes(`<Nip>${nip}</Nip>`)).toBe(true);
    expect(signed.includes(passphrase) || signed.includes("PRIVATE KEY")).toBe(false);
  });
});
