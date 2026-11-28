// Builds the Svelte SPA with Bun's bundler and the Svelte compiler. No Vite.
import { compile } from "svelte/compiler";
import { mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { BunPlugin } from "bun";

const root = join(import.meta.dir, "..");
const src = join(root, "apps/web/src");
const out = join(root, "dist/web");

export const sveltePlugin: BunPlugin = {
  name: "svelte",
  setup(b) {
    b.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
      const r = compile(await Bun.file(path).text(), { filename: path, generate: "client", css: "injected", dev: false });
      for (const w of r.warnings) console.warn(`svelte: ${w.filename}:${w.start?.line} ${w.message}`);
      return { contents: r.js.code, loader: "js" };
    });
  },
};

export async function buildWeb(): Promise<{ js: string; css: string }> {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const res = await Bun.build({
    entrypoints: [join(src, "main.ts")],
    outdir: out,
    target: "browser",
    minify: true,
    naming: "[name].[hash].[ext]",
    plugins: [sveltePlugin],
    define: { "process.env.NODE_ENV": '"production"' },
    conditions: ["browser"],
  });
  if (!res.success) {
    for (const l of res.logs) console.error(l);
    throw new Error("web build failed");
  }
  const js = readdirSync(out).find((f) => /^main\.[0-9a-z]+\.js$/.test(f))!;
  const css = "app." + new Bun.CryptoHasher("sha256").update(readFileSync(join(src, "app.css"))).digest("hex").slice(0, 8) + ".css";
  writeFileSync(join(out, css), readFileSync(join(src, "app.css")));
  const html = readFileSync(join(src, "index.html"), "utf8").replace("%CSS%", `/${css}`).replace("%JS%", `/${js}`);
  writeFileSync(join(out, "index.html"), html);
  return { js, css };
}

if (import.meta.main) {
  const r = await buildWeb();
  console.log(`built dist/web: ${r.js}, ${r.css}`);
}
