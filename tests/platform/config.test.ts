import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "../../apps/api/src/config.ts";

const base = { DATABASE_URL: "postgres://u:p@db:5432/inout", NODE_ENV: "production" };

describe("public origin config", () => {
  test("production refuses an http origin and names the fix", () => {
    expect(() => loadConfig({ ...base, PUBLIC_ORIGIN: "http://inout.example.com" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, PUBLIC_ORIGIN: "http://inout.example.com" })).toThrow(/INOUT_PUBLIC_ORIGIN=https/);
  });

  test("INOUT_PUBLIC_ORIGIN overrides an http service URL", () => {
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

  test("ALLOW_INSECURE_HTTP=true runs production on http; any other value refuses", () => {
    expect(loadConfig({ ...base, PUBLIC_ORIGIN: "http://inout.example.com:3000", ALLOW_INSECURE_HTTP: "true" }).publicOrigin).toBe("http://inout.example.com:3000");
    for (const v of ["false", "1", "yes", ""]) {
      expect(() => loadConfig({ ...base, PUBLIC_ORIGIN: "http://inout.example.com", ALLOW_INSECURE_HTTP: v })).toThrow(ConfigError);
    }
  });

  test("development still accepts http", () => {
    expect(loadConfig({ ...base, NODE_ENV: "development", PUBLIC_ORIGIN: "http://localhost:3000" }).publicOrigin).toBe("http://localhost:3000");
  });
});
