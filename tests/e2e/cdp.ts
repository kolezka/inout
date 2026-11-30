// Minimal Chrome DevTools Protocol driver: enough to run real-browser acceptance flows without Playwright.
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Browser {
  page: Page;
  close: () => Promise<void>;
}

export class Page {
  private id = 0;
  private pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  consoleErrors: string[] = [];
  constructor(private ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)!;
        this.pending.delete(m.id);
        m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
      } else if (m.method === "Runtime.exceptionThrown") {
        this.consoleErrors.push(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text);
      } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
        this.consoleErrors.push(m.params.args.map((a: any) => a.value ?? a.description).join(" "));
      }
    });
  }
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  async eval<T = any>(expr: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value as T;
  }
  async viewport(width: number, height: number, mobile: boolean) {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 3 : 1, mobile });
    await this.send("Emulation.setTouchEmulationEnabled", { enabled: mobile });
  }
  async goto(url: string) {
    await this.send("Page.navigate", { url });
    await this.waitFor("document.readyState === 'complete'");
  }
  async reload() {
    await this.send("Page.reload", { ignoreCache: true });
    await Bun.sleep(100);
    await this.waitFor("document.readyState === 'complete'");
  }
  async waitFor(expr: string, timeoutMs = 8000): Promise<any> {
    const end = Date.now() + timeoutMs;
    let last: unknown;
    while (Date.now() < end) {
      try {
        last = await this.eval(expr);
        if (last) return last;
      } catch (e) {
        last = e;
      }
      await Bun.sleep(50);
    }
    throw new Error(`timeout waiting for: ${expr} (last: ${String(last)})`);
  }
  /** Clicks the first visible element matching the selector, optionally containing text. */
  async click(selector: string, text?: string) {
    const q = JSON.stringify(selector);
    const t = JSON.stringify(text ?? null);
    await this.waitFor(`(() => { const t = ${t}; const el = [...document.querySelectorAll(${q})].find(e => (e.offsetParent !== null || (getComputedStyle(e).position === 'fixed' && getComputedStyle(e).display !== 'none')) && (t === null || e.textContent.includes(t))); if (!el) return false; el.click(); return true; })()`);
  }
  async fill(selector: string, value: string) {
    const q = JSON.stringify(selector);
    await this.waitFor(`(() => { const el = [...document.querySelectorAll(${q})].find(e => e.offsetParent !== null); if (!el) return false;
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  }
  async selectByText(selector: string, text: string) {
    const q = JSON.stringify(selector);
    const t = JSON.stringify(text);
    await this.waitFor(`(() => { const el = [...document.querySelectorAll(${q})].find(e => e.offsetParent !== null); if (!el) return false; const o = [...el.options].find(o => o.textContent.includes(${t})); if (!o) return false; el.value = o.value; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  }
  text(selector: string): Promise<string> {
    return this.eval(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
  }
  async screenshot(path: string) {
    const r = await this.send("Page.captureScreenshot", { format: "png" });
    await Bun.write(path, Buffer.from(r.data, "base64"));
  }
}

export async function launch(chrome = process.env.CHROME_PATH ?? "/usr/bin/chromium"): Promise<Browser> {
  const dir = mkdtempSync(join(tmpdir(), "inout-e2e-chrome-"));
  const proc = Bun.spawn(
    [chrome, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"],
    { stdout: "ignore", stderr: "ignore" },
  );
  const portFile = join(dir, "DevToolsActivePort");
  const end = Date.now() + 15000;
  while (!existsSync(portFile)) {
    if (Date.now() > end) throw new Error("chromium did not start");
    await Bun.sleep(50);
  }
  const port = readFileSync(portFile, "utf8").split("\n")[0];
  const targets: any[] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page");
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });
  const page = new Page(ws);
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  return {
    page,
    close: async () => {
      ws.close();
      proc.kill();
      await proc.exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
