// HTML to PDF with headless Chromium over the DevTools protocol. Templates are owner-written HTML, so the
// page runs with JavaScript disabled and every network request refused: only data: URIs can load.
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fail } from "../../../../../packages/contracts/src/index.ts";

const RENDER_TIMEOUT_MS = 10_000;
const MAX_PDF_BYTES = 20 * 1024 * 1024;
// About 50 A4 pages at 96 dpi.
const MAX_LAYOUT_HEIGHT_PX = 50 * 1123;

export interface PdfRenderer {
  render(html: string): Promise<Uint8Array<ArrayBuffer>>;
  /** Text a reader actually sees on paper: print media, laid out, legible size and contrast. */
  visibleText(html: string): Promise<string>;
  close(): Promise<void>;
}

// Runs in the page through CDP (scripts in the document stay disabled). Skips text that is not laid out,
// off the page, under 6px, nearly transparent, under 3:1 against white, or inside non-rendered elements.
const VISIBLE_TEXT = String.raw`(() => {
  const lum = (c) => { const m = (c.match(/[\d.]+/g) || [0, 0, 0]).map(Number); const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return [0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]), m[3] ?? 1]; };
  const W = document.documentElement.scrollWidth;
  const out = [];
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n.textContent.trim();
    const el = n.parentElement;
    if (!t || !el || el.closest("noscript,textarea,select,option,title,script,style,template,head")) continue;
    const range = document.createRange(); range.selectNodeContents(n);
    if (![...range.getClientRects()].some((r) => r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < W)) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility !== "visible" || parseFloat(cs.fontSize) < 6) continue;
    let op = 1; for (let e = el; e; e = e.parentElement) op *= Number(getComputedStyle(e).opacity);
    const [L, a] = lum(cs.color);
    if (op * a < 0.5 || 1.05 / (L + 0.05) < 3) continue;
    out.push(t);
  }
  return out.join(" ");
})()`;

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
export function chromiumPdf(chrome = process.env.CHROME_PATH ?? "/usr/bin/chromium", opts: { timeoutMs?: number } = {}): PdfRenderer & { pid(): number | null } {
  const timeoutMs = opts.timeoutMs ?? RENDER_TIMEOUT_MS;
  let pid: number | null = null;
  let started: Promise<{ cdp: Cdp; proc: ReturnType<typeof Bun.spawn>; dir: string }> | null = null;

  const start = async (clear: () => void) => {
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
    pid = proc.pid;
    proc.exited.then(clear);
    ws.addEventListener("close", clear);
    return { cdp: new Cdp(ws), proc, dir };
  };

  // Opens a locked-down tab with the document loaded and passes its session to work(); always closes it.
  const withPage = async <T>(html: string, work: (send: (m: string, p?: Record<string, unknown>) => Promise<any>) => Promise<T>): Promise<T> => {
    if (!started) {
      // A killed browser's socket may close while its replacement is starting.
      const clear = () => {
        if (started === owner) started = null;
      };
      const owner = start(clear);
      started = owner;
      owner.catch(clear);
    }
    const { cdp } = await started;
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    let detach = () => {};
    try {
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      const s = (m: string, p: Record<string, unknown> = {}) => cdp.send(m, p, sessionId);
      await s("Emulation.setScriptExecutionDisabled", { value: true });
      // Network requests are failed here. file:// is already refused by Chromium for an about:blank document;
      // a test asserts both, so a browser update that changes either is caught.
      await s("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      detach = cdp.on((m) => {
        if (m.sessionId === sessionId && m.method === "Fetch.requestPaused") s("Fetch.failRequest", { requestId: m.params.requestId, errorReason: "BlockedByClient" }).catch(() => {});
      });
      await s("Page.enable");
      await s("Emulation.setEmulatedMedia", { media: "print" });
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
      return await work(s);
    } finally {
      detach();
      await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  };

  const pdfOf = (html: string) =>
    withPage(html, async (s) => {
      // An invoice is a few pages; a template that lays out hundreds is refused before printing.
      const { contentSize } = await s("Page.getLayoutMetrics");
      if (contentSize.height > MAX_LAYOUT_HEIGHT_PX) throw fail("validation_failed", "Document is too long to print", 400);
      const { data } = await s("Page.printToPDF", { printBackground: true, preferCSSPageSize: true, paperWidth: 8.27, paperHeight: 11.69, marginTop: 0.4, marginBottom: 0.4, marginLeft: 0.4, marginRight: 0.4, displayHeaderFooter: false });
      const bytes = Buffer.from(data, "base64");
      if (bytes.length > MAX_PDF_BYTES) throw fail("validation_failed", "PDF is too large", 400);
      return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer);
    });

  const textOf = (html: string) =>
    withPage(html, async (s) => {
      const r = await s("Runtime.evaluate", { expression: VISIBLE_TEXT, returnByValue: true });
      if (r.exceptionDetails) throw new Error("visible text extraction failed");
      return String(r.result.value);
    });

  // One render at a time; a render past the deadline kills the browser so its tab and memory go with it.
  let queue: Promise<unknown> = Promise.resolve();
  const run = <T>(job: () => Promise<T>): Promise<T> => {
    const next = queue.then(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(fail("internal", "PDF rendering timed out", 503)), timeoutMs)));
      try {
        return await Promise.race([job(), timeout]);
      } catch (e) {
        if ((e as any)?.message === "PDF rendering timed out") await kill();
        throw e;
      } finally {
        clearTimeout(timer);
      }
    });
    queue = next.catch(() => {});
    return next;
  };

  const kill = async () => {
    // Detach before yielding so a queued render cannot lose its new browser.
    const owner = started;
    started = null;
    const s = await owner?.catch(() => null);
    if (!s) return;
    s.proc.kill("SIGKILL");
    await s.proc.exited;
    rmSync(s.dir, { recursive: true, force: true });
  };

  return {
    pid: () => pid,
    render: (html) => run(() => pdfOf(html)),
    visibleText: (html) => run(() => textOf(html)),
    close: kill,
  };
}
