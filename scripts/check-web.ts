// Compiles every Svelte component and fails on any compiler or a11y warning, then bundles once to catch import errors.
import { compile } from "svelte/compiler";
import { Glob } from "bun";
import { join } from "node:path";
import { sveltePlugin } from "./build-web.ts";

const src = join(import.meta.dir, "..", "apps/web/src");
let problems = 0;
for await (const f of new Glob("**/*.svelte").scan(src)) {
  const path = join(src, f);
  try {
    const r = compile(await Bun.file(path).text(), { filename: path, generate: "client" });
    for (const w of r.warnings) {
      problems++;
      console.error(`${f}:${w.start?.line ?? 0} [${w.code}] ${w.message}`);
    }
  } catch (e: any) {
    problems++;
    console.error(`${f}: ${e.message}`);
  }
}
const res = await Bun.build({ entrypoints: [join(src, "main.ts")], target: "browser", plugins: [sveltePlugin], throw: false });
if (!res.success) {
  problems++;
  for (const l of res.logs) console.error(String(l));
}
if (problems) {
  console.error(`check:web failed with ${problems} problem(s)`);
  process.exit(1);
}
console.log("check:web ok");
