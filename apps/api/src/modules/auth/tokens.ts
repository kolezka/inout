import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function newToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function hashPassword(pw: string): Promise<string> {
  return Bun.password.hash(pw, { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 });
}

export function verifyPassword(pw: string, hash: string): Promise<boolean> {
  return Bun.password.verify(pw, hash);
}

// Used when the username is wrong, so timing does not reveal whether the owner exists.
let dummyHash: Promise<string> | undefined;
export function dummyVerify(pw: string): Promise<boolean> {
  dummyHash ??= hashPassword("dummy-password-for-timing");
  return dummyHash.then((h) => Bun.password.verify(pw, h)).then(() => false);
}

export function validateNewPassword(pw: string): string | null {
  if (pw.length < 12) return "Password must have at least 12 characters";
  if (pw.length > 256) return "Password is too long";
  return null;
}
