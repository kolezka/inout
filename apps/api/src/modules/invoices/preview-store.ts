// Rendered template samples for the editor's preview frame, kept briefly in memory. The frame loads one by GET,
// so it gets its own CSP; a form POST would arrive with `Origin: null` under the app's no-referrer policy.
const TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 50;
const store = new Map<string, { html: string; expires: number }>();

export function storePreview(html: string, now = Date.now()): string {
  for (const [k, v] of store) if (v.expires <= now) store.delete(k);
  while (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value!);
  const token = crypto.randomUUID();
  store.set(token, { html, expires: now + TTL_MS });
  return token;
}

/** Each token loads once; a reload of the frame needs a new render. */
export function takePreview(token: string, now = Date.now()): string | undefined {
  const e = store.get(token);
  store.delete(token);
  return e && e.expires > now ? e.html : undefined;
}
