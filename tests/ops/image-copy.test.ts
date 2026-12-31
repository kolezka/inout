import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageLayout } from "./image-copy.ts";

test("COPY keeps runtime directories out of the build and copies their contents into the image", () => {
  const stage = mkdtempSync(join(tmpdir(), "inout-copy-"));
  const context = join(stage, "context");
  try {
    mkdirSync(join(context, "assets/fonts/geist/nested"), { recursive: true });
    writeFileSync(join(context, "assets/fonts/geist/nested/font.ttf"), "fixture font");
    writeFileSync(join(context, "package.json"), "{}");
    writeFileSync(join(context, "bun.lock"), "fixture lock");
    writeFileSync(join(context, "Dockerfile"), `FROM bun AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production
COPY . .
FROM bun
COPY assets/fonts/geist /usr/local/share/fonts/geist
WORKDIR /app
COPY --from=build --chown=root:root /app/package.json /app/bun.lock ./
COPY --from=build /app/assets/fonts/geist ./fonts/
`);
    const layout = imageLayout(context, stage);
    expect(() => layout.copyManifests()).not.toThrow();
    expect(readFileSync(join(layout.build, "bun.lock"), "utf8")).toBe("fixture lock");
    expect(existsSync(join(layout.build, "assets"))).toBe(false);
    layout.copySources();
    expect(existsSync(join(stage, "build/usr"))).toBe(false);
    expect(readFileSync(join(layout.build, "assets/fonts/geist/nested/font.ttf"), "utf8")).toBe("fixture font");
    writeFileSync(join(layout.build, "assets/fonts/geist/nested/font.ttf"), "built font");
    expect(() => layout.copyRuntime()).not.toThrow();
    expect(readFileSync(join(stage, "runtime/usr/local/share/fonts/geist/nested/font.ttf"), "utf8")).toBe("fixture font");
    expect(readFileSync(join(layout.app, "fonts/nested/font.ttf"), "utf8")).toBe("built font");
    expect(readFileSync(join(layout.app, "package.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(layout.app, "bun.lock"), "utf8")).toBe("fixture lock");
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});
