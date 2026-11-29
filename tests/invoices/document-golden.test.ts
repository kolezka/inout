import { expect, test } from "bun:test";
import { renderInvoiceHtml } from "../../apps/api/src/modules/invoices/document.ts";
import { SAMPLES } from "./fixtures/document-samples.ts";

// Golden files were produced by the renderer before templates existed. Issued documents are hashed,
// so the built-in template must reproduce them byte for byte.
for (const [name, d] of Object.entries(SAMPLES)) {
  test(`built-in template reproduces the pre-template document: ${name}`, async () => {
    const golden = await Bun.file(`${import.meta.dir}/fixtures/golden-${name}.html`).text();
    expect(renderInvoiceHtml(d)).toBe(golden);
  });
}
