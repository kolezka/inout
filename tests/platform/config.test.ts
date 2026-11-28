import { describe, expect, test } from "bun:test";
import { loadConfig } from "../../apps/api/src/config.ts";

const base = { DATABASE_URL: "postgres://u:p@db:5432/inout", NODE_ENV: "production" };

describe("public origin config", () => {
  test("production accepts an http origin without any extra flag", () => {
    expect(loadConfig({ ...base, PUBLIC_ORIGIN: "http://inout.example.com:3000" }).publicOrigin).toBe("http://inout.example.com:3000");
  });

  test("INOUT_PUBLIC_ORIGIN overrides the generated service URL", () => {
    const c = loadConfig({ ...base, PUBLIC_ORIGIN: "http://inout.example.com", INOUT_PUBLIC_ORIGIN: "https://inout.example.com/" });
    expect(c.publicOrigin).toBe("https://inout.example.com");
  });

  test("an https service URL works without the override", () => {
    expect(loadConfig({ ...base, PUBLIC_ORIGIN: "https://inout.example.com" }).publicOrigin).toBe("https://inout.example.com");
  });

  test("an origin with a path is refused, an empty override falls back", () => {
    expect(() => loadConfig({ ...base, PUBLIC_ORIGIN: "https://inout.example.com/app" })).toThrow(/without a path/);
    expect(loadConfig({ ...base, PUBLIC_ORIGIN: "https://inout.example.com", INOUT_PUBLIC_ORIGIN: "" }).publicOrigin).toBe("https://inout.example.com");
  });

  test("development accepts http", () => {
    expect(loadConfig({ ...base, NODE_ENV: "development", PUBLIC_ORIGIN: "http://localhost:3000" }).publicOrigin).toBe("http://localhost:3000");
  });
});
