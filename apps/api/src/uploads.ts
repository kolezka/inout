import type { Context } from "hono";
import type { Env } from "./context.ts";
import { fail } from "../../../packages/contracts/src/index.ts";

/** Shared by received and issued invoice uploads, invoice attachments and bank statement imports. */
export const MAX_FILE = 20 * 1024 * 1024;

export type UploadMime = "application/pdf" | "image/jpeg" | "image/png" | "image/webp";

/** Trust the bytes, not the browser's content type. */
export function sniffMime(b: Uint8Array): UploadMime | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, k) => b[i + k] === x);
  if (at(0, 0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

/** Size and type checks for an uploaded file; returns its sniffed type and a cleaned name. */
export function checkUpload(fileName: string, bytes: Uint8Array, fallbackName: string): { mime: UploadMime; name: string } {
  if (!bytes.length) throw fail("validation_failed", "File is empty", 400, { field: "file" });
  if (bytes.length > MAX_FILE) throw fail("validation_failed", "File is larger than 20 MB", 413, { field: "file" });
  const mime = sniffMime(bytes);
  if (!mime) throw fail("validation_failed", "Only PDF, JPEG, PNG and WebP files are accepted", 400, { field: "file" });
  const name = fileName.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim().slice(0, 200) || fallbackName;
  return { mime, name };
}

// Raw body: the file itself, its name URI-encoded in X-File-Name. The global 256 KB limit is lifted for upload routes only.
export async function rawFile(c: Context<Env>, fallbackName: string): Promise<{ name: string; bytes: Uint8Array }> {
  const len = Number(c.req.header("content-length") ?? "0");
  if (len > MAX_FILE) throw fail("validation_failed", "File is larger than 20 MB", 413, { field: "file" });
  let name = fallbackName;
  try {
    name = decodeURIComponent(c.req.header("x-file-name") ?? fallbackName);
  } catch {
    throw fail("validation_failed", "X-File-Name must be URI-encoded", 400, { field: "fileName" });
  }
  return { name, bytes: new Uint8Array(await c.req.arrayBuffer()) };
}

/** POST paths that take a raw file body and so get the larger body limit. */
export function isUploadPath(method: string, path: string): boolean {
  if (method !== "POST") return false;
  return (
    path === "/api/v1/invoicing/received" ||
    path === "/api/v1/invoicing/issued-uploads" ||
    /^\/api\/v1\/invoicing\/invoices\/[0-9a-f-]{36}\/attachments$/i.test(path) ||
    /^\/api\/v1\/bank\/accounts\/[0-9a-f-]{36}\/imports$/i.test(path)
  );
}

/**
 * Content-Disposition with an ASCII fallback and the RFC 5987 UTF-8 name, so quotes, separators
 * and line breaks in a stored name cannot break out of the header.
 */
export function contentDisposition(type: "inline" | "attachment", name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\;%]/g, "_") || "plik";
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
