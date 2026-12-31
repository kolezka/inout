import { describe, expect, test } from "bun:test";
import { constants, privateDecrypt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerCredentials } from "../../apps/worker/src/ksef-credentials.ts";
import { createGateway } from "../../apps/worker/src/ksef.ts";
import { createKsefClient } from "../../integrations/ksef/client.ts";
import { generateTestSealCertificate } from "../../integrations/ksef/selfsigned.ts";

const nip = "9256116092";
const token = `synthetic|${randomUUID()}|+/=`;
const env = { KSEF_NIP: nip, KSEF_CREDENTIALS_ENV: "test", KSEF_TOKEN: token };
const seal = generateTestSealCertificate({ nip, organizationName: "Synthetic MF" });
const key = (usage: string, publicKeyId: string) => ({
  usage: [usage], publicKeyId, certificate: seal.certDerB64,
  validFrom: new Date(Date.now() - 60000).toISOString(), validTo: new Date(Date.now() + 3600000).toISOString(),
});

describe("KSeF token worker", () => {
  test("accepts one complete bundle, rejects mixed or incomplete input before networking", () => {
    let requests = 0;
    const client = createKsefClient({ environment: "test", fetch: (async (_input, _init) => { requests++; return new Response(); }) as typeof fetch });
    const gateway = (vars: Record<string, string>) => createGateway(client, workerCredentials(vars)!);
    expect(workerCredentials({ KSEF_TOKEN: "" })).toBeNull();
    expect(gateway({ ...env, KSEF_SEAL_KEY_PEM: "", KSEF_SEAL_CERT_PEM: "", KSEF_SEAL_KEY_PASSPHRASE: "", KSEF_SUBJECT_IDENTIFIER_TYPE: "" }).nip).toBe(nip);
    for (const field of ["KSEF_SEAL_CERT_PEM", "KSEF_SEAL_KEY_PEM", "KSEF_SEAL_KEY_PASSPHRASE", "KSEF_SUBJECT_IDENTIFIER_TYPE"]) {
      expect(() => gateway({ ...env, [field]: "configured" })).toThrow(/one KSeF authentication method/);
    }
    expect(() => gateway({ ...env, KSEF_SECRETS_DIR: "unused" })).toThrow(/one KSeF credential source/);
    for (const KSEF_CREDENTIALS_ENV of ["", "prod", "demo"]) expect(() => gateway({ ...env, KSEF_CREDENTIALS_ENV })).toThrow(/environment/);
    for (const KSEF_NIP of ["", "9256116099"]) expect(() => gateway({ ...env, KSEF_NIP })).toThrow(/NIP/);
    for (const KSEF_TOKEN of ["", "   ", "two\nlines"]) expect(() => gateway({ ...env, KSEF_TOKEN })).toThrow();
    expect(requests).toBe(0);
  });

  test("reads a token file and refuses leftovers from the other method", () => {
    const dir = mkdtempSync(join(tmpdir(), "inout-token-"));
    const load = () => workerCredentials({ KSEF_SECRETS_DIR: dir });
    const put = (name: string, value: string) => writeFileSync(join(dir, name), value, { mode: 0o600 });
    try {
      put("nip", nip);
      put("environment", "test\n");
      put("token", `${token}\r\n`);
      expect(load()).toEqual(workerCredentials(env));
      put("seal-cert.pem", seal.certPem);
      expect(load).toThrow(/one KSeF authentication method/);
      put("seal-key.pem", seal.keyPem);
      expect(load).toThrow(/one KSeF authentication method/);
      put("token", "\n");
      expect(load).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exchanges the encrypted challenge for an access token and reuses only that token for the session and UPO", async () => {
    const requests: { path: string; auth: string | null; body: string }[] = [];
    const client = createKsefClient({ environment: "test", fetch: (async (input, init) => {
      const path = new URL(String(input)).pathname.slice(3);
      requests.push({ path, auth: new Headers(init?.headers).get("Authorization"), body: String(init?.body ?? "") });
      switch (path) {
        case "/auth/challenge": return Response.json({ challenge: "challenge", timestampMs: 1781234567890 });
        case "/security/public-key-certificates": return Response.json([key("SymmetricKeyEncryption", "session-key"), key("KsefTokenEncryption", "auth-key")]);
        case "/auth/ksef-token": return Response.json({ referenceNumber: "ref", authenticationToken: { token: "temporary" } }, { status: 202 });
        case "/auth/rev2/ref": return Response.json({ status: { code: 200 } });
        case "/auth/token/redeem": return Response.json({ accessToken: { token: "access", validUntil: new Date(Date.now() + 900000).toISOString() } });
        case "/sessions/online": return Response.json({ referenceNumber: "session" });
        case "/sessions/session/invoices/ksef/number/upo": return new Response("synthetic receipt");
        default: throw new Error("Unexpected request");
      }
    }) as typeof fetch });
    const gateway = createGateway(client, workerCredentials(env)!);
    const session = await gateway.openSession();
    expect(await gateway.upo(session.sessionRef, "number")).toBe("synthetic receipt");
    expect(requests.map(({ path, auth }) => [path, auth])).toEqual([
      ["/auth/challenge", null], ["/security/public-key-certificates", null], ["/auth/ksef-token", null],
      ["/auth/rev2/ref", "Bearer temporary"], ["/auth/token/redeem", "Bearer temporary"],
      ["/sessions/online", "Bearer access"], ["/sessions/session/invoices/ksef/number/upo", "Bearer access"],
    ]);
    expect(JSON.stringify(requests).includes(token)).toBe(false);
    const body = JSON.parse(requests[2]!.body);
    expect(body).toMatchObject({ challenge: "challenge", contextIdentifier: { type: "Nip", value: nip }, publicKeyId: "auth-key" });
    const plain = privateDecrypt({ key: seal.keyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(body.encryptedToken, "base64"));
    expect(plain.toString() === `${token}|1781234567890`).toBe(true);
    expect(JSON.parse(requests[5]!.body).encryption.publicKeyId).toBe("session-key");
  });

  test("refreshes a stale public key set, without retrying rejected authentication or disclosing the response", async () => {
    let reads = 0;
    const paths: string[] = [];
    const client = createKsefClient({ environment: "test", fetch: (async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path === "/v2/auth/challenge") return Response.json({ challenge: "new", timestampMs: Date.now() });
      if (path === "/v2/security/public-key-certificates") {
        const cert = key("KsefTokenEncryption", "rotating");
        return Response.json([++reads === 1 ? { ...cert, validTo: new Date(0).toISOString() } : cert]);
      }
      return new Response(`synthetic rejection ${token}`, { status: 401 });
    }) as typeof fetch });
    await client.getPublicKeys();
    const gateway = createGateway(client, workerCredentials(env)!);
    await expect(gateway.openSession()).rejects.toMatchObject({ message: "KSeF authentication failed", kind: "unauthorized", status: 401 });
    expect(paths).toEqual(["/v2/security/public-key-certificates", "/v2/auth/challenge", "/v2/security/public-key-certificates", "/v2/auth/ksef-token"]);
  });

  test("a new login recovers from malformed and replaced MF keys without a process restart", async () => {
    let reads = 0;
    const ids: string[] = [];
    const client = createKsefClient({ environment: "test", fetch: (async (input, init) => {
      switch (new URL(String(input)).pathname) {
        case "/v2/auth/challenge": return Response.json({ challenge: "new", timestampMs: Date.now() });
        case "/v2/security/public-key-certificates": {
          const cert = key("KsefTokenEncryption", `key-${++reads}`);
          return Response.json([reads === 1 ? { ...cert, usage: null } : cert]);
        }
        case "/v2/auth/ksef-token":
          ids.push(JSON.parse(String(init?.body)).publicKeyId);
          return new Response("synthetic rejection", { status: 400 });
        default: throw new Error("Unexpected request");
      }
    }) as typeof fetch });
    for (let i = 0; i < 3; i++) await expect(client.authenticateWithKsefToken(token, nip)).rejects.toThrow();
    expect(ids).toEqual(["key-2", "key-3"]);
  });

  test("an expired session key is refreshed mid-login unless a caller supplied a fixed key list", async () => {
    let reads = 0;
    const client = createKsefClient({ environment: "test", fetch: (async (input, init) => {
      switch (new URL(String(input)).pathname) {
        case "/v2/security/public-key-certificates": {
          const cert = key("SymmetricKeyEncryption", `key-${++reads}`);
          return Response.json([reads === 1 ? { ...cert, validTo: new Date(0).toISOString() } : cert]);
        }
        case "/v2/sessions/online": return Response.json({ referenceNumber: JSON.parse(String(init?.body)).encryption.publicKeyId });
        default: throw new Error("Unexpected request");
      }
    }) as typeof fetch });
    const expired = await client.getPublicKeys();
    expect((await client.openOnlineSession("local")).referenceNumber).toBe("key-2");
    await expect(client.openOnlineSession("local", { publicKeys: expired })).rejects.toThrow("no valid public key");
    expect(reads).toBe(2);
  });
});
