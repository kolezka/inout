import { errors, jsonBody, jsonResponse, nullable, object, ref, type ModuleSpec } from "../common.ts";

const tags = ["Settings"];
const limit = { type: "integer", minimum: 0, maximum: 10000, description: "AI calls per calendar month. null resets to the server default." };
const timeout = { type: "integer", minimum: 1000, maximum: 120000, description: "Provider timeout in milliseconds. null resets to the server default." };

export const settings: ModuleSpec = {
  tag: { name: "Settings", description: "AI connection, app preferences and read-only server facts." },
  schemas: {
    SettingsView: object({
      ai: object({
        mode: { type: "string", enum: ["server", "custom", "off"] },
        enabled: { type: "boolean", description: "False when the mode is off or a custom connection cannot be used (missing address or unreadable key)." },
        server: {
          ...nullable(object({ baseUrl: nullable({ type: "string" }), model: nullable({ type: "string" }) })),
          description: "Present when the server can serve AI. Address and model are known only when set through AI_* variables.",
        },
        custom: object({
          baseUrl: nullable({ type: "string" }),
          model: nullable({ type: "string" }),
          hasKey: { type: "boolean" },
          keyHint: nullable({ type: "string", example: "…a1b2", description: "Last four characters of the stored key, or a bare ellipsis for keys shorter than 8." }),
          keyUnreadable: { type: "boolean", description: "A key is stored but cannot be decrypted with the current INOUT_SECRET_KEY." },
        }),
        canStoreKey: { type: "boolean", description: "The server has INOUT_SECRET_KEY set, so an API key can be saved." },
        monthlyLimit: { type: "integer" },
        timeoutMs: { type: "integer" },
        usedThisMonth: { type: "integer", description: "AI calls this calendar month, excluding ones refused by the limit." },
      }),
      app: object({
        sessionTtlHours: { type: "integer" },
        assistantRetentionDays: { type: "integer" },
        iosShortcutUrl: nullable({ type: "string" }),
        invoiceTestMarking: { type: "boolean", description: "Outside production, newly issued invoices and previews carry the test-environment banner. Does not change where KSeF delivers." },
        defaults: object({
          sessionTtlHours: { type: "integer" },
          assistantRetentionDays: { type: "integer" },
          iosShortcutUrl: nullable({ type: "string" }),
          invoiceTestMarking: { type: "boolean" },
        }),
      }),
      server: object({
        publicOrigin: { type: "string" },
        trustProxy: { type: "boolean" },
        ksefEnvironment: { type: "string", enum: ["test", "demo", "prod"] },
      }),
      updatedAt: nullable(ref("Instant")),
    }),
    SettingsAiInput: object(
      {
        mode: { type: "string", enum: ["server", "custom", "off"], description: "`server` is rejected when the server has no AI connection configured." },
        baseUrl: { type: "string", maxLength: 300, format: "uri", description: "Required for `custom`. http or https, no credentials, query or fragment. Changing it drops the stored key." },
        model: { type: "string", minLength: 1, maxLength: 200, description: "Required for `custom`." },
        apiKey: {
          type: "string",
          maxLength: 500,
          pattern: "^\\S*$",
          writeOnly: true,
          description: "Write-only: stored AES-256-GCM encrypted and never returned, only `keyHint`. Empty or omitted keeps the stored key. Needs INOUT_SECRET_KEY on the server. Used only for `custom`.",
        },
        clearKey: { type: "boolean", description: "Remove the stored key. Applied before `apiKey`." },
        monthlyLimit: nullable(limit),
        timeoutMs: nullable(timeout),
      },
      ["baseUrl", "model", "apiKey", "clearKey", "monthlyLimit", "timeoutMs"],
    ),
    SettingsAppInput: object(
      {
        sessionTtlHours: nullable({ type: "integer", minimum: 1, maximum: 2160 }),
        assistantRetentionDays: nullable({ type: "integer", minimum: 1, maximum: 365 }),
        iosShortcutUrl: nullable({ type: "string", pattern: "^(https://www\\.icloud\\.com/shortcuts/[0-9a-fA-F]{32})?$", description: "Empty string or null clears it." }),
        invoiceTestMarking: nullable({ type: "boolean", description: "Mark invoices issued outside production as test documents. Applies to invoices issued from now on; issued invoices keep their document." }),
      },
      ["sessionTtlHours", "assistantRetentionDays", "iosShortcutUrl", "invoiceTestMarking"],
    ),
    SettingsAiTestResult: object(
      {
        ok: { type: "boolean" },
        error: {
          type: "string",
          pattern: "^(disabled|bad_response|timeout|unreachable|status_\\d+)$",
          description: "Set when `ok` is false: `disabled`, `bad_response`, `timeout`, `unreachable` or `status_<http status>` from the provider.",
        },
        ms: { type: "integer", description: "Round trip time. Absent when AI is disabled." },
      },
      ["error", "ms"],
    ),
  },
  paths: {
    "/settings": {
      get: {
        tags,
        summary: "Get settings",
        operationId: "getSettings",
        description: "API keys are never returned; `ai.custom` exposes only `hasKey` and `keyHint`.",
        responses: { 200: jsonResponse(ref("SettingsView")), ...errors(401) },
      },
    },
    "/settings/ai": {
      put: {
        tags,
        summary: "Update the AI connection",
        operationId: "updateAiSettings",
        description: "Omitted limit fields keep their stored value; null resets them to the server default.",
        requestBody: jsonBody(ref("SettingsAiInput")),
        responses: { 200: jsonResponse(ref("SettingsView")), ...errors(400, 401, 403) },
      },
    },
    "/settings/ai/test": {
      post: {
        tags,
        summary: "Test the AI connection",
        operationId: "testAiConnection",
        description: "Sends one fixed request with made-up numbers. No ledger data leaves and the monthly limit is not used. Failures are reported in the body with status 200.",
        responses: { 200: jsonResponse(ref("SettingsAiTestResult")), ...errors(401, 403) },
      },
    },
    "/settings/app": {
      put: {
        tags,
        summary: "Update app preferences",
        operationId: "updateAppSettings",
        description: "Omitted fields keep their stored value; null resets them to the server default.",
        requestBody: jsonBody(ref("SettingsAppInput")),
        responses: { 200: jsonResponse(ref("SettingsView")), ...errors(400, 401, 403) },
      },
    },
  },
};
