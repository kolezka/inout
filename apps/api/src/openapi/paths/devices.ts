import { arrayOf, errors, jsonBody, jsonResponse, nullable, object, pathId, ref, type ModuleSpec } from "../common.ts";

const token = { type: "string", pattern: "^dev_[A-Za-z0-9_-]{20,}$", description: "Shown once. Only its hash is stored." };

export const devices: ModuleSpec = {
  tag: { name: "Devices", description: "Phones that add entries through the iOS Shortcut, and the ingest endpoint they call." },
  schemas: {
    DeviceCredential: object({
      id: ref("Uuid"),
      hint: { type: "string", description: "Last 4 characters of the token." },
      createdAt: ref("Instant"),
      lastUsedAt: nullable(ref("Instant")),
      revokedAt: nullable(ref("Instant")),
    }),
    Device: object({
      id: ref("Uuid"),
      label: { type: "string" },
      createdAt: ref("Instant"),
      revokedAt: nullable(ref("Instant")),
      credentials: arrayOf(ref("DeviceCredential")),
    }),
    ShortcutTransactionInput: object(
      {
        eventId: {
          type: "string",
          description:
            "Idempotency key: a UUID or 8 to 100 characters. Without it the payment itself is the key, so two identical purchases in the same second merge.",
        },
        direction: { ...ref("Direction"), default: "expense" },
        amountMinor: ref("AmountMinor"),
        amount: { type: ["string", "number"], description: 'Display text such as "23,50 zł", in major units. Used when amountMinor is absent.' },
        currency: { type: "string", enum: ["PLN"], default: "PLN" },
        occurredAt: ref("Instant"),
        merchant: { type: "string", maxLength: 200 },
        cardAlias: { type: "string", maxLength: 60 },
      },
      ["eventId", "direction", "amountMinor", "amount", "currency", "merchant", "cardAlias"],
    ),
    ShortcutTransactionResult: object({
      id: ref("Uuid"),
      eventId: ref("Uuid"),
      replayed: { type: "boolean", description: "True when this event was already stored and the original entry is returned." },
      transaction: object({ id: ref("Uuid"), direction: ref("Direction"), amountMinor: ref("AmountMinor"), occurredAt: ref("Instant") }),
    }),
  },
  paths: {
    "/shortcuts/transactions": {
      post: {
        security: [{ device: [] }],
        tags: ["Devices"],
        summary: "Add an entry from a phone (device token)",
        description: "Idempotent per (device, eventId). The same eventId with a different payload returns 409 `idempotency_conflict`.",
        operationId: "ingestShortcutTransaction",
        requestBody: jsonBody(ref("ShortcutTransactionInput")),
        responses: {
          200: jsonResponse(ref("ShortcutTransactionResult"), "Replay of an event already stored"),
          201: jsonResponse(ref("ShortcutTransactionResult"), "Created"),
          ...errors(400, 401, 409),
        },
      },
    },
    "/devices": {
      get: {
        tags: ["Devices"],
        summary: "List devices and the shortcut install info",
        operationId: "listDevices",
        responses: {
          200: jsonResponse(
            object({
              devices: arrayOf(ref("Device")),
              shortcut: object({ url: nullable({ type: "string", format: "uri" }), host: { type: "string", format: "uri" } }),
            }),
          ),
          ...errors(401),
        },
      },
      post: {
        tags: ["Devices"],
        summary: "Register a device and get its token",
        operationId: "createDevice",
        requestBody: jsonBody(object({ label: { type: "string", minLength: 1, maxLength: 60 } })),
        responses: { 201: jsonResponse(object({ device: object({ id: ref("Uuid"), label: { type: "string" } }), token }), "Created"), ...errors(400, 401, 403) },
      },
    },
    "/devices/shortcut-file": {
      get: {
        tags: ["Devices"],
        summary: "Download the unsigned iOS Shortcut for this server",
        description: "Contains the server address only; the import asks for the device token.",
        operationId: "downloadShortcutFile",
        responses: {
          200: { description: "Shortcut plist", content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
          ...errors(401),
        },
      },
    },
    "/devices/{id}/rotate": {
      post: {
        tags: ["Devices"],
        summary: "Replace a device token",
        description: "Keeps the logical device, so queued retries still deduplicate.",
        operationId: "rotateDevice",
        parameters: [pathId()],
        responses: { 200: jsonResponse(object({ deviceId: ref("Uuid"), token })), ...errors(400, 401, 403, 404) },
      },
    },
    "/devices/{id}/revoke": {
      post: {
        tags: ["Devices"],
        summary: "Revoke a device and all its tokens",
        operationId: "revokeDevice",
        parameters: [pathId()],
        responses: { 200: jsonResponse(ref("Ok")), ...errors(400, 401, 403, 404) },
      },
    },
  },
};
