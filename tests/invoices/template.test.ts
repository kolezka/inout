import { describe, expect, test } from "bun:test";
import { compileTemplate, renderTemplate, TemplateError } from "../../packages/domain/src/template.ts";

const r = (src: string, data: unknown) => renderTemplate(compileTemplate(src), data);

describe("template rendering", () => {
  test("variables are HTML-escaped", () => {
    expect(r("<p>{{name}}</p>", { name: `<b>"A&B"</b>` })).toBe("<p>&lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt;</p>");
  });

  test("triple braces insert raw HTML", () => {
    expect(r("{{{tables.rates}}}", { tables: { rates: "<table></table>" } })).toBe("<table></table>");
  });

  test("dotted paths and missing values", () => {
    expect(r("{{a.b.c}}|{{a.x}}|{{nope.deep}}", { a: { b: { c: 7 } } })).toBe("7||");
  });

  test("sections loop over lists with the item as context, outer names still visible", () => {
    expect(r("{{#lines}}[{{name}} {{cur}}]{{/lines}}", { cur: "zł", lines: [{ name: "a" }, { name: "b" }] })).toBe("[a zł][b zł]");
  });

  test("{{.}} is the current item, {{@index}} its 1-based position", () => {
    expect(r("{{#xs}}{{@index}}={{.}};{{/xs}}", { xs: ["p", "q"] })).toBe("1=p;2=q;");
  });

  test("sections act as if for truthy values and inverted sections for falsy or empty", () => {
    const t = "{{#on}}Y{{/on}}{{^on}}N{{/on}}{{^xs}}empty{{/xs}}";
    expect(r(t, { on: true, xs: [] })).toBe("Yempty");
    expect(r(t, { on: 0, xs: [1] })).toBe("N");
  });

  test("zero is printed, only null and undefined are blank", () => {
    expect(r("{{a}}{{b}}{{c}}", { a: 0, b: null })).toBe("0");
  });

  test("objects and functions are never printed", () => {
    expect(r("{{o}}{{f}}", { o: { x: 1 }, f: () => "boom" })).toBe("");
  });

  test("prototype paths are not reachable", () => {
    expect(r("{{constructor.name}}{{__proto__}}{{a.toString}}", { a: {} })).toBe("");
  });

  test("an unclosed or mismatched section is a TemplateError with the line", () => {
    expect(() => compileTemplate("a\n{{#x}}b")).toThrow(TemplateError);
    try {
      compileTemplate("a\n{{#x}}b{{/y}}");
    } catch (e) {
      expect((e as TemplateError).line).toBe(2);
      expect((e as TemplateError).message).toContain("x");
    }
  });

  test("an unclosed tag is a TemplateError", () => {
    expect(() => compileTemplate("{{name")).toThrow(TemplateError);
  });

  test("text outside tags, including braces alone, passes through", () => {
    expect(r("a { b } c {d}", {})).toBe("a { b } c {d}");
  });

  test("work is bounded even when nothing is printed: nested empty loops fail fast", () => {
    const t = compileTemplate("{{#a}}".repeat(8) + "{{/a}}".repeat(8));
    const start = Date.now();
    expect(() => renderTemplate(t, { a: Array(10).fill(1) })).toThrow(TemplateError);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  test("triple braces only print app-made tables, never owner or buyer text", () => {
    expect(() => compileTemplate("{{{notes}}}")).toThrow(TemplateError);
    expect(() => compileTemplate("{{{buyer.name}}}")).toThrow(TemplateError);
    expect(r("{{{tables.lines}}}", { tables: { lines: "<table></table>" } })).toBe("<table></table>");
  });

  test("own properties only: inherited values are not reachable even through a prototype", () => {
    const proto = { secret: "leak" };
    const data = Object.create(proto);
    data.shown = "ok";
    expect(r("{{shown}}{{secret}}", data)).toBe("ok");
  });

  test("nesting depth and output size are bounded", () => {
    expect(() => compileTemplate("{{#a}}".repeat(9) + "{{/a}}".repeat(9))).toThrow(TemplateError);
    const big = { xs: Array.from({ length: 2000 }, () => "x".repeat(1000)) };
    expect(() => r("{{#xs}}{{.}}{{/xs}}", big)).toThrow(TemplateError);
  });
});
