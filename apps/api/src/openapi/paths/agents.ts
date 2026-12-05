import { arrayOf, errors, jsonBody, jsonResponse, nullable, object, pathId, ref, type ModuleSpec } from "../common.ts";

const token = { type: "string", pattern: "^agt_[A-Za-z0-9_-]{20,}$", description: "Shown once. Only its hash is stored." };

const JsonRpcMessage = {
  type: "object",
  description: "One JSON-RPC 2.0 request, notification or response. Batches are not accepted.",
  required: ["jsonrpc"],
  properties: {
    jsonrpc: { const: "2.0" },
    id: { type: ["string", "integer"] },
    method: { type: "string", examples: ["initialize", "tools/list", "tools/call", "ping"] },
    params: { type: "object" },
  },
};

export const agents: ModuleSpec = {
  tag: { name: "Agents", description: "AI agents connected over the Model Context Protocol, and the tokens they use." },
  schemas: {
    AgentToken: object({
      id: ref("Uuid"),
      label: { type: "string" },
      hint: { type: "string", description: "Last 4 characters of the token." },
      createdAt: ref("Instant"),
      lastUsedAt: nullable(ref("Instant")),
      revokedAt: nullable(ref("Instant")),
    }),
  },
  paths: {
    "/agents": {
      get: {
        tags: ["Agents"],
        summary: "List agent tokens and the MCP endpoint URL",
        operationId: "listAgentTokens",
        responses: { 200: jsonResponse(object({ agents: arrayOf(ref("AgentToken")), endpoint: { type: "string", format: "uri" } })), ...errors(401) },
      },
      post: {
        tags: ["Agents"],
        summary: "Create an agent token",
        operationId: "createAgentToken",
        requestBody: jsonBody(object({ label: { type: "string", minLength: 1, maxLength: 60 } })),
        responses: { 201: jsonResponse(object({ agent: object({ id: ref("Uuid"), label: { type: "string" } }), token }), "Created"), ...errors(400, 401, 403) },
      },
    },
    "/agents/{id}/revoke": {
      post: {
        tags: ["Agents"],
        summary: "Revoke an agent token",
        operationId: "revokeAgentToken",
        parameters: [pathId()],
        responses: { 200: jsonResponse(ref("Ok")), ...errors(400, 401, 403, 404) },
      },
    },
    "/mcp": {
      post: {
        security: [{ agent: [] }],
        tags: ["Agents"],
        summary: "MCP endpoint (Streamable HTTP, stateless)",
        description:
          "Model Context Protocol over HTTP. Supported protocol versions: 2025-11-25, 2025-06-18, 2025-03-26. Every tool is read-only. Requests get one `application/json` JSON-RPC answer; notifications and responses get 202 with no body. A tool's validation or not-found error comes back as a result with `isError: true`. Other methods answer 405: the server opens no SSE stream and keeps no sessions.",
        operationId: "mcpPost",
        requestBody: jsonBody(JsonRpcMessage),
        responses: {
          200: jsonResponse({ type: "object", description: "JSON-RPC 2.0 result or error." }),
          202: { description: "Notification or response accepted" },
          400: { description: "Parse error, invalid message or unsupported MCP-Protocol-Version", content: { "application/json": { schema: { type: "object" } } } },
          ...errors(401, 403),
        },
      },
    },
  },
};
