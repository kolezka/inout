// HTML to PDF with headless Chromium over the DevTools protocol. Templates are owner-written HTML, so the
// page runs with JavaScript disabled and every network request refused: only data: URIs can load.
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fail } from "../../../../../packages/contracts/src/index.ts";

const RENDER_TIMEOUT_MS = 10_000;
const MAX_PDF_BYTES = 20 * 1024 * 1024;

export interface PdfRenderer {
  render(html: string): Promise<Uint8Array<ArrayBuffer>>;
  close(): Promise<void>;
}

class Cdp {
  private id = 0;
  private pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  private listeners = new Set<(m: any) => void>();
  constructor(private ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)!;
        this.pending.delete(m.id);
        m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
      } else for (const l of this.listeners) l(m);
    });
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.rej(new Error("browser connection closed"));
      this.pending.clear();
    });
  }
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  on(f: (m: any) => void) {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }
}

/** One browser process, started on first use and reused; each render gets a fresh tab. */
export function chromiumPdf(chrome = process.env.CHROME_PATH ?? "/usr/bin/chromium"): PdfRenderer {
  let started: Promise<{ cdp: Cdp; proc: ReturnType<typeof Bun.spawn>; dir: string }> | null = null;

  const start = async () => {
    if (!existsSync(chrome)) throw new Error(`chromium not found at ${chrome}`);
    const dir = mkdtempSync(join(tmpdir(), "inout-pdf-"));
    const proc = Bun.spawn(
      [chrome, "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
        "--disable-extensions", "--disable-background-networking", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"],
      { stdout: "ignore", stderr: "ignore", env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir } },
    );
    const portFile = join(dir, "DevToolsActivePort");
    const end = Date.now() + 15_000;
    while (!existsSync(portFile)) {
      if (proc.exitCode !== null || Date.now() > end) throw new Error("chromium did not start");
      await Bun.sleep(25);
    }
    const [port, path] = readFileSync(portFile, "utf8").split("\n");
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", () => rej(new Error("cannot connect to chromium")), { once: true });
    });
    proc.exited.then(() => (started = null));
    ws.addEventListener("close", () => (started = null));
    return { cdp: new Cdp(ws), proc, dir };
  };

  const render = async (html: string): Promise<Uint8Array<ArrayBuffer>> => {
    started ??= start().catch((e) => {
      started = null;
      throw e;
    });
    const { cdp } = await started;
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    let detach = () => {};
    try {
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      const s = (m: string, p: Record<string, unknown> = {}) => cdp.send(m, p, sessionId);
      await s("Emulation.setScriptExecutionDisabled", { value: true });
      // Every request, including the document's own subresources, is refused. setDocumentContent loads none.
      await s("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      detach = cdp.on((m) => {
        if (m.sessionId === sessionId && m.method === "Fetch.requestPaused") s("Fetch.failRequest", { requestId: m.params.requestId, errorReason: "BlockedByClient" }).catch(() => {});
      });
      await s("Page.enable");
      const { frameTree } = await s("Page.getFrameTree");
      const loaded = new Promise<void>((res) => {
        const off = cdp.on((m) => {
          if (m.sessionId === sessionId && m.method === "Page.loadEventFired") {
            off();
            res();
          }
        });
      });
      await s("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
      await Promise.race([loaded, Bun.sleep(2000)]);
      const { data } = await s("Page.printToPDF", { printBackground: true, preferCSSPageSize: true, paperWidth: 8.27, paperHeight: 11.69, marginTop: 0.4, marginBottom: 0.4, marginLeft: 0.4, marginRight: 0.4, displayHeaderFooter: false });
      const bytes = Buffer.from(data, "base64");
      if (bytes.length > MAX_PDF_BYTES) throw fail("validation_failed", "PDF is too large", 400);
      return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer);
    } finally {
      detach();
      await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  };

  return {
    async render(html) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(fail("internal", "PDF rendering timed out", 503)), RENDER_TIMEOUT_MS)));
      try {
        return await Promise.race([render(html), timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      const s = await started?.catch(() => null);
      started = null;
      if (!s) return;
      s.proc.kill();
      await s.proc.exited;
      rmSync(s.dir, { recursive: true, force: true });
    },
  };
}
