// Writes the generated OpenAPI document to a temp file and lints it with Redocly (rules in redocly.yaml).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openApiDocument } from "../apps/api/src/openapi/spec.ts";

const file = join(mkdtempSync(join(tmpdir(), "inout-openapi-")), "openapi.json");
writeFileSync(file, JSON.stringify(openApiDocument(), null, 2));
const proc = Bun.spawn(["bunx", "@redocly/cli@1.34.5", "lint", "--config", "redocly.yaml", file], { stdout: "inherit", stderr: "inherit" });
process.exit(await proc.exited);
