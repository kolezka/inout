import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { constants, createPrivateKey, randomUUID, verify, X509Certificate } from "node:crypto";
import { createKsefClient, KSEF_BASE_URLS, type KsefEnvironment } from "../../integrations/ksef/client.ts";
import * as xades from "../../integrations/ksef/xades.ts";

// OpenSSL emits the encrypted PKCS#8 key and self-signed certificate to the same pipe. Nothing goes on disk or in argv.
function fixture(...keyArgs: string[]) {
  const passphrase = randomUUID();
  const { status, stdout } = spawnSync(
    "openssl",
    ["req", "-new", "-x509", "-newkey", ...keyArgs, "-subj", "/CN=Synthetic signing test", "-days", "1", "-keyout", "-", "-passout", "stdin"],
    { input: `${passphrase}\n`, encoding: "utf8" },
  );
  const keyPem = stdout?.match(/-----BEGIN ENCRYPTED PRIVATE KEY-----[\s\S]*?-----END ENCRYPTED PRIVATE KEY-----/)?.[0];
  const certPem = stdout?.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/)?.[0];
  if (status !== 0 || !keyPem || !certPem) throw new Error("OpenSSL failed to generate a synthetic signing pair");
  return { certPem, keyPem, passphrase };
}

const rsa = fixture("rsa:2048");
const ec = fixture("ec", "-pkeyopt", "ec_paramgen_curve:prime256v1");
const nip = "0000000000";
const unsigned = xades.buildAuthTokenRequestXml({ challenge: "synthetic-challenge", context: { type: "Nip", value: nip } });

function clearKey({ keyPem, passphrase }: typeof ec) {
  return createPrivateKey({ key: keyPem, passphrase }).export({ format: "pem", type: "pkcs8" }).toString();
}

function checkSignature(signed: string, certPem: string, algorithm: "rsa" | "ecdsa") {
  const info = signed.match(/<ds:SignedInfo[\s\S]*?<\/ds:SignedInfo>/)![0];
  const signature = Buffer.from(signed.match(/<ds:SignatureValue>([^<]+)</)![1]!, "base64");
  expect(info).toContain(`<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#${algorithm}-sha256">`);
  expect(signature.length).toBe(algorithm === "rsa" ? 256 : 64);
  const key = new X509Certificate(certPem).publicKey;
  const opts = algorithm === "rsa" ? { key, padding: constants.RSA_PKCS1_PADDING } : { key, dsaEncoding: "ieee-p1363" as const };
  expect(verify("sha256", Buffer.from(info), opts, signature)).toBe(true);
}

describe("XAdES signing", () => {
  for (const [algorithm, pair] of [["rsa", rsa], ["ecdsa", ec]] as const) {
    test(`${algorithm} signs with encrypted PKCS#8`, () => {
      const signed = xades.signEnveloped(unsigned, pair);
      checkSignature(signed, pair.certPem, algorithm);
    });

    test(`${algorithm} signs with unencrypted PEM`, () => {
      checkSignature(xades.signEnveloped(unsigned, { certPem: pair.certPem, keyPem: clearKey(pair) }), pair.certPem, algorithm);
    });

    test.skipIf(!Bun.which("xmlsec1"))(`${algorithm} verifies independently, including both XML references`, () => {
      // Only the trust check is disabled for this ephemeral self-signed cert. No external URI resolution.
      const verifyXml = (input: string) => spawnSync("xmlsec1", [
        "--verify", "--insecure", "--enabled-reference-uris", "empty,same-doc",
        "--id-attr:Id", "http://uri.etsi.org/01903/v1.3.2#:SignedProperties", "/dev/stdin",
      ], { input }).status;
      const signed = xades.signEnveloped(unsigned, pair);
      expect(verifyXml(signed)).toBe(0);
      expect(verifyXml(signed.replace("synthetic-challenge", "changed"))).not.toBe(0);
      expect(verifyXml(signed.replace("Synthetic signing test", "changed"))).not.toBe(0);
    });
  }

  test("rejects unreadable inputs with sanitized errors", () => {
    for (const passphrase of [undefined, randomUUID()]) {
      expect(() => xades.signEnveloped(unsigned, { ...ec, passphrase })).toThrow(/^Invalid KSeF private key or passphrase$/);
    }
    expect(() => xades.signEnveloped(unsigned, { ...ec, keyPem: "invalid" })).toThrow(/^Invalid KSeF private key or passphrase$/);
    expect(() => xades.signEnveloped(unsigned, { ...ec, certPem: "invalid" })).toThrow(/^Invalid KSeF certificate$/);
  });

  test("rejects mismatched pairs, including two different keys on the same curve", () => {
    const keyPem = clearKey(ec);
    for (const { certPem } of [rsa, fixture("ec", "-pkeyopt", "ec_paramgen_curve:prime256v1")]) {
      expect(() => xades.signEnveloped(unsigned, { certPem, keyPem })).toThrow(/does not match/);
    }
  });

  for (const args of [["rsa:1024"], ["ec", "-pkeyopt", "ec_paramgen_curve:secp384r1"], ["ed25519"]]) {
    test(`rejects unsupported signing key ${args.at(-1)}`, () => {
      const pair = fixture(...args);
      const keyPem = clearKey(pair);
      expect(() => xades.signEnveloped(unsigned, { certPem: pair.certPem, keyPem })).toThrow(/Unsupported KSeF signing key/);
    });
  }

  test("preflight checks the pair even for a previously prepared key", () => {
    const keyPem = xades.prepareSigningKey(ec);
    expect(keyPem.type).toBe("private");
    expect(xades.prepareSigningKey({ certPem: ec.certPem, keyPem }) === keyPem).toBe(true);
    expect(() => xades.prepareSigningKey({ certPem: rsa.certPem, keyPem })).toThrow(/does not match/);
    expect(() => xades.prepareSigningKey({ certPem: ec.certPem, keyPem: new X509Certificate(ec.certPem).publicKey })).toThrow(/private key/);
  });
});

function fakeClient(environment: KsefEnvironment) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const client = createKsefClient({
    environment,
    allowProduction: true,
    fetch: (async (url: URL, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json(url.pathname.endsWith("/challenge") ? { challenge: "synthetic-challenge" } : { referenceNumber: "fake" });
    }) as unknown as typeof fetch,
  });
  return { client, calls };
}

describe("XAdES client", () => {
  test("authenticates with encrypted PEM or prepared key, never sends the passphrase", async () => {
    const { client, calls } = fakeClient("demo");
    await client.authenticateXades(ec.certPem, ec.keyPem, nip, { passphrase: ec.passphrase, verifyCertificateChain: false });
    await client.authenticateXades(ec.certPem, xades.prepareSigningKey(ec), nip);
    expect(calls.map(({ url }) => url.pathname)).toEqual(["/v2/auth/challenge", "/v2/auth/xades-signature", "/v2/auth/challenge", "/v2/auth/xades-signature"]);
    expect(JSON.stringify(calls).includes(ec.passphrase)).toBe(false);
    expect(JSON.stringify(calls).includes("PRIVATE KEY")).toBe(false);
    for (const { url, init } of [calls[1]!, calls[3]!]) {
      expect(url.searchParams.get("verifyCertificateChain")).toBe("true");
      checkSignature(String(init.body), ec.certPem, "ecdsa");
    }
  });

  test("bad credentials fail before requesting a challenge", async () => {
    const { client, calls } = fakeClient("test");
    await expect(client.authenticateXades(ec.certPem, ec.keyPem, nip, { passphrase: randomUUID() })).rejects.toThrow(/private key or passphrase/);
    expect(calls.length).toBe(0);
  });

  for (const environment of ["test", "demo", "prod"] as const) {
    test(`${environment}: only TEST allows skipping certificate chain verification`, async () => {
      const { client, calls } = fakeClient(environment);
      for (const verifyCertificateChain of [undefined, false, true]) await client.submitXadesSignedXml("<synthetic/>", { verifyCertificateChain });
      const flags = calls.map(({ url }) => url.searchParams.get("verifyCertificateChain"));
      expect(flags).toEqual(environment === "test" ? ["false", "false", "true"] : ["true", "true", "true"]);
      expect(calls.every(({ init }) => init.redirect === "error")).toBe(true);
    });

    test(`${environment}: accepts only its own official endpoint`, () => {
      const options = { environment, allowProduction: true };
      const expected = KSEF_BASE_URLS[environment];
      expect(createKsefClient({ ...options, baseUrl: `${expected}/` }).baseUrl).toBe(expected);
      for (const baseUrl of [...Object.values(KSEF_BASE_URLS), "https://example.invalid/v2", expected.replace("https:", "http:")]) {
        if (baseUrl !== expected) expect(() => createKsefClient({ ...options, baseUrl })).toThrow(/base URL/);
      }
    });
  }

  test("unknown runtime environment cannot use a custom URL", () => {
    expect(() => createKsefClient({ environment: "unknown" as KsefEnvironment, baseUrl: KSEF_BASE_URLS.test })).toThrow(/environment/);
  });

  test("rejects non-string environments before URL lookup", () => {
    expect(() => createKsefClient({ environment: ["prod"] as unknown as KsefEnvironment })).toThrow(/environment/);
  });
});
