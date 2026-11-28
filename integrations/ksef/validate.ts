// XSD validation for FA(3) and UPO documents.
// Primary: xmllint (libxml2) against the vendored schemas in ./schema, with an XML catalog that maps the
// crd.gov.pl import URLs to local files, run with --nonet so validation never touches the network.
// Fallback when xmllint is missing: a structural check (well-formedness-ish, namespace, form code,
// required element order for the subset buildFa3Xml emits). It is NOT a substitute for XSD validation.
import { existsSync } from "node:fs";
import { join } from "node:path";

export const SCHEMA_DIR = join(import.meta.dir, "schema");
export const FA3_XSD = join(SCHEMA_DIR, "schemat_FA(3)_v1-0E.xsd");
export const UPO_XSD = join(SCHEMA_DIR, "upo-v4-3.xsd");
export const AUTH_XSD = join(SCHEMA_DIR, "auth_v2-1.xsd");

export interface ValidationResult {
  valid: boolean;
  method: "xmllint" | "structural";
  errors: string[];
}

export function findXmllint(): string | null {
  return Bun.which("xmllint");
}

export async function validateWithXsd(xml: string, xsdPath: string): Promise<ValidationResult> {
  const bin = findXmllint();
  if (!bin) throw new Error("xmllint not installed");
  if (!existsSync(xsdPath)) throw new Error(`schema not found: ${xsdPath}`);
  const proc = Bun.spawn([bin, "--nonet", "--noout", "--schema", xsdPath, "-"], {
    stdin: new TextEncoder().encode(xml),
    stdout: "pipe",
    stderr: "pipe",
    cwd: SCHEMA_DIR,
    env: { ...process.env, XML_CATALOG_FILES: join(SCHEMA_DIR, "catalog.xml") },
  });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  const errors = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/ validates$/.test(l));
  // xmllint exit codes: 0 valid, 3 validation error, 4 schema compile error, 1 other.
  if (code === 4 || code === 5) throw new Error(`xmllint could not load schema: ${errors.join(" | ")}`);
  return { valid: code === 0, method: "xmllint", errors: code === 0 ? [] : errors };
}

const FA3_REQUIRED_ORDER = [
  "<Naglowek>",
  '<KodFormularza kodSystemowy="FA (3)" wersjaSchemy="1-0E">FA</KodFormularza>',
  "<WariantFormularza>3</WariantFormularza>",
  "<DataWytworzeniaFa>",
  "<Podmiot1>",
  "<Podmiot2>",
  "<Fa>",
  "<KodWaluty>",
  "<P_1>",
  "<P_2>",
  "<P_15>",
  "<Adnotacje>",
  "<RodzajFaktury>",
];

/** Dependency-free structural check of the FA(3) subset produced by buildFa3Xml. */
export function structuralCheckFa3(xml: string): ValidationResult {
  const errors: string[] = [];
  if (!xml.includes('<Faktura xmlns="http://crd.gov.pl/wzor/2025/06/25/13775/"')) errors.push("root Faktura with FA(3) namespace missing");
  let pos = 0;
  for (const tok of FA3_REQUIRED_ORDER) {
    const i = xml.indexOf(tok, pos);
    if (i < 0) errors.push(`missing or out of order: ${tok}`);
    else pos = i;
  }
  // Tag balance (no comments/CDATA/PI are produced by the builder besides the declaration).
  const stack: string[] = [];
  for (const m of xml.replace(/^<\?xml[^>]*\?>/, "").matchAll(/<(\/?)([A-Za-z_][\w:.-]*)[^>]*?(\/?)>/g)) {
    const [, close, name, self] = m;
    if (self) continue;
    if (close) {
      if (stack.pop() !== name) {
        errors.push(`unbalanced tag </${name}>`);
        break;
      }
    } else stack.push(name!);
  }
  if (stack.length) errors.push(`unclosed tags: ${stack.join(",")}`);
  for (const m of xml.matchAll(/<(P_1[3-5][_\d]*|P_11)>([^<]*)</g)) {
    if (!/^-?\d{1,16}(\.\d{1,2})?$/.test(m[2]!)) errors.push(`${m[1]} not a 2-decimal amount: ${m[2]}`);
  }
  return { valid: errors.length === 0, method: "structural", errors };
}

/** Validates FA(3) with xmllint when available, otherwise structural fallback (result.method tells which). */
export async function validateFa3(xml: string): Promise<ValidationResult> {
  if (findXmllint()) return validateWithXsd(xml, FA3_XSD);
  return structuralCheckFa3(xml);
}
