// Logic-less invoice templates: a small Mustache subset. No helpers, partials or code execution.
// {{path}} escaped, {{{path}}} raw, {{#path}}...{{/path}} loop or if, {{^path}}...{{/path}} unless,
// {{.}} current item, {{@index}} 1-based loop position, {{! comment }}.

export class TemplateError extends Error {
  constructor(message: string, public line: number) {
    super(`line ${line}: ${message}`);
  }
}

type Node =
  | { t: "text"; v: string }
  | { t: "var"; path: string; raw: boolean }
  | { t: "section"; path: string; inverted: boolean; body: Node[]; line: number };

export interface Compiled {
  nodes: Node[];
}

const MAX_DEPTH = 8;
// Every node visit counts, printed or not, so nested loops cannot spin without hitting the output cap.
const MAX_STEPS = 200_000;
// Raw output is reserved for HTML the app renders itself; owner and buyer text is always escaped.
const RAW_ALLOWED = /^tables\.[A-Za-z_]+$/;
const MAX_OUTPUT = 1_000_000;
const PATH = /^(\.|@index|[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*)$/;

export function compileTemplate(src: string): Compiled {
  const root: Node[] = [];
  const stack: { path: string; body: Node[]; line: number }[] = [];
  let cur = root;
  let i = 0;
  const lineAt = (pos: number) => src.slice(0, pos).split("\n").length;
  while (i < src.length) {
    const open = src.indexOf("{{", i);
    if (open < 0) {
      cur.push({ t: "text", v: src.slice(i) });
      break;
    }
    if (open > i) cur.push({ t: "text", v: src.slice(i, open) });
    const raw = src.startsWith("{{{", open);
    const close = src.indexOf(raw ? "}}}" : "}}", open + (raw ? 3 : 2));
    if (close < 0) throw new TemplateError("tag is not closed", lineAt(open));
    const inner = src.slice(open + (raw ? 3 : 2), close).trim();
    const line = lineAt(open);
    i = close + (raw ? 3 : 2);
    if (raw) {
      if (!PATH.test(inner)) throw new TemplateError(`invalid name "${inner}"`, line);
      if (!RAW_ALLOWED.test(inner)) throw new TemplateError(`"{{{${inner}}}}" is not allowed; use {{${inner}}} (raw output is only for tables.*)`, line);
      cur.push({ t: "var", path: inner, raw: true });
      continue;
    }
    const sigil = inner[0];
    if (sigil === "!") continue;
    if (sigil === "#" || sigil === "^") {
      const path = inner.slice(1).trim();
      if (!PATH.test(path)) throw new TemplateError(`invalid section name "${path}"`, line);
      if (stack.length >= MAX_DEPTH) throw new TemplateError(`sections nested deeper than ${MAX_DEPTH}`, line);
      const node: Node = { t: "section", path, inverted: sigil === "^", body: [], line };
      cur.push(node);
      stack.push({ path, body: cur, line });
      cur = node.body;
      continue;
    }
    if (sigil === "/") {
      const path = inner.slice(1).trim();
      const top = stack.pop();
      if (!top) throw new TemplateError(`"{{/${path}}}" closes nothing`, line);
      if (top.path !== path) throw new TemplateError(`section "${top.path}" from line ${top.line} is closed by "{{/${path}}}"`, line);
      cur = top.body;
      continue;
    }
    if (!PATH.test(inner)) throw new TemplateError(`invalid name "${inner}"`, line);
    cur.push({ t: "var", path: inner, raw: false });
  }
  const open = stack.pop();
  if (open) throw new TemplateError(`section "${open.path}" is not closed`, open.line);
  return { nodes: root };
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);

type Frame = { v: unknown; index?: number };

// Only own enumerable data properties: no prototype walk, no functions.
function prop(o: unknown, k: string): unknown {
  if (o === null || typeof o !== "object") return undefined;
  if (!Object.prototype.hasOwnProperty.call(o, k)) return undefined;
  const v = (o as Record<string, unknown>)[k];
  return typeof v === "function" ? undefined : v;
}

function lookup(stack: Frame[], path: string): unknown {
  const top = stack[stack.length - 1]!;
  if (path === ".") return top.v;
  if (path === "@index") {
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i]!.index !== undefined) return stack[i]!.index! + 1;
    return undefined;
  }
  const [head, ...rest] = path.split(".");
  for (let i = stack.length - 1; i >= 0; i--) {
    const v = prop(stack[i]!.v, head!);
    if (v !== undefined) return rest.reduce<unknown>((o, k) => prop(o, k), v);
  }
  return undefined;
}

const printable = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "");
const truthy = (v: unknown) => (Array.isArray(v) ? v.length > 0 : !!v);

export function renderTemplate(c: Compiled, data: unknown, mapValue?: (path: string, value: string) => string): string {
  const out: string[] = [];
  let size = 0;
  const push = (s: string) => {
    size += s.length;
    if (size > MAX_OUTPUT) throw new TemplateError(`output exceeds ${MAX_OUTPUT} characters`, 0);
    out.push(s);
  };
  let steps = 0;
  const walk = (nodes: Node[], stack: Frame[]) => {
    for (const n of nodes) {
      if (++steps > MAX_STEPS) throw new TemplateError(`template does more than ${MAX_STEPS} steps; check nested loops`, n.t === "section" ? n.line : 0);
      if (n.t === "text") push(n.v);
      else if (n.t === "var") {
        const value = printable(lookup(stack, n.path));
        const s = mapValue ? mapValue(n.path, value) : value;
        push(n.raw ? s : escapeHtml(s));
      } else {
        const v = lookup(stack, n.path);
        if (n.inverted) {
          if (!truthy(v)) walk(n.body, stack);
        } else if (Array.isArray(v)) v.forEach((item, index) => walk(n.body, [...stack, { v: item, index }]));
        else if (truthy(v)) walk(n.body, typeof v === "object" ? [...stack, { v }] : stack);
      }
    }
  };
  walk(c.nodes, [{ v: data }]);
  return out.join("");
}
