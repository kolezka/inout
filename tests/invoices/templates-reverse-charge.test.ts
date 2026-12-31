import { describe, expect, test } from "bun:test";
import { compileTemplate } from "../../packages/domain/src/template.ts";
import { BUILTIN_TEMPLATE, BUILTIN_TEMPLATE_EN } from "../../apps/api/src/modules/invoices/document.ts";
import { assertReverseChargeTemplate, checkTemplate, sampleView, visibleTextApprox } from "../../apps/api/src/modules/invoices/templates.ts";

const block = "{{#reverseCharge}}<p><strong>{{reverseCharge}}</strong></p>{{/reverseCharge}}";
const label = "adnotacja odwrotne obciążenie";

for (const [language, source, annotation] of [["pl", BUILTIN_TEMPLATE, "Odwrotne obciążenie"], ["en", BUILTIN_TEMPLATE_EN, "Reverse charge"]] as const) {
  describe(`${language} reverse charge`, () => {
    test("the annotation must be visible on both VAT invoices and corrections", async () => {
      const check = async (replacement: string) => (await checkTemplate(source.replace(block, replacement), undefined, language)).missing;
      expect(await check(`{{#correction}}${block}{{/correction}}`)).toEqual([label]);
      expect(await check(`{{^correction}}${block}{{/correction}}`)).toEqual([`korekta: ${label}`]);
      expect(await check(`<!-- ${block} -->`)).toEqual([label, `korekta: ${label}`]);
      expect(await check("<p>{{reverseCharge}}</p>")).toEqual([]);
    });

    test("always-on text and the unconditional label are refused even in only one branch", async () => {
      const check = async (extra: string) => (await checkTemplate(source.replace(block, block + extra), undefined, language)).missing;
      expect(await check(`{{^isCorrection}}<p>${annotation.toUpperCase()}</p>{{/isCorrection}}`)).toEqual([label]);
      expect(await check("{{#isCorrection}}<p>{{labels.reverseCharge}}</p>{{/isCorrection}}")).toEqual([`korekta: ${label}`]);
      expect(await check(`<!-- ${annotation} -->`)).toEqual([]);
      expect(await check(`<p>${annotation.replace(" ", "&#32;")}</p>`)).toEqual([label, `korekta: ${label}`]);
    });

    test("the browser checks legibility for both branches of each sample without changing the preview", async () => {
      const pages: string[] = [];
      const result = await checkTemplate(source, {
        async visibleText(html) {
          pages.push(html);
          return visibleTextApprox(html).replace(annotation, "");
        },
        async render() { throw new Error("not printing"); },
        async close() {},
      }, language);
      expect(result.missing).toEqual([label, `korekta: ${label}`]);
      expect(pages.filter((html) => !html.includes(annotation))).toHaveLength(2);
      expect(result.html.includes(annotation)).toBe(language === "en");
      expect(result.html).toContain(language === "pl" ? "Nabywca Testowy" : "Sample Buyer Inc.");
    });

    test("required fields cannot disappear when the annotation is off", async () => {
      const conditional = source.replace("{{saleDate}}", "{{#reverseCharge}}{{saleDate}}{{/reverseCharge}}");
      expect((await checkTemplate(conditional, undefined, language)).missing).toEqual(["data sprzedaży", "korekta: data sprzedaży"]);
    });

    test("old templates are checked against the actual branches, not text in notes or line names", async () => {
      const sample = sampleView(language);
      const on = { ...sample, notes: annotation, lines: [{ ...sample.lines[0]!, name: annotation }], reverseCharge: annotation };
      const off = { ...on, reverseCharge: "" };
      const content = "<p>{{notes}}</p>{{#lines}}<p>{{name}}</p>{{/lines}}";
      const conditional = compileTemplate(content + block);
      await expect(assertReverseChargeTemplate(conditional, on)).resolves.toBeUndefined();
      await expect(assertReverseChargeTemplate(conditional, off)).resolves.toBeUndefined();
      await expect(assertReverseChargeTemplate(compileTemplate(content), on)).rejects.toThrow("reverse charge");
      await expect(assertReverseChargeTemplate(compileTemplate(content + "<p>{{labels.reverseCharge}}</p>"), off)).rejects.toThrow("reverse charge");
      const withNotes = compileTemplate(`{{#notes}}${block}{{/notes}}`);
      await expect(assertReverseChargeTemplate(withNotes, on)).resolves.toBeUndefined();
      await expect(assertReverseChargeTemplate(withNotes, { ...on, notes: "" })).rejects.toThrow("reverse charge");
    });
  });
}

test("a blocked print queue does not keep the issuing transaction waiting indefinitely", async () => {
  const stuck = { visibleText: async () => { await Bun.sleep(4500); return "Reverse charge"; }, async close() {}, async render(): Promise<never> { throw new Error("unexpected print"); } };
  const tpl = compileTemplate(BUILTIN_TEMPLATE_EN);
  await expect(assertReverseChargeTemplate(tpl, sampleView("en"), stuck)).rejects.toMatchObject({ status: 503 });
}, 6000);
