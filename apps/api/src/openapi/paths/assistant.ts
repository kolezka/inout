import { arrayOf, errors, jsonBody, jsonResponse, noContent, object, pathId, ref, type ModuleSpec } from "../common.ts";

const tags = ["Assistant"];
const aiState = object({ enabled: { type: "boolean" } });

export const assistant: ModuleSpec = {
  tag: { name: "Assistant", description: "Chat about one period's numbers. Conversations expire after the retention period." },
  schemas: {
    AssistantConversation: object({
      id: ref("Uuid"),
      title: { type: "string", maxLength: 80, description: "`Nowa rozmowa` until the first question, then its first 60 characters." },
      from: ref("Date"),
      to: ref("Date"),
      createdAt: ref("Instant"),
      updatedAt: ref("Instant"),
    }),
    AssistantAnswerPart: {
      oneOf: [
        object({ t: { type: "string", const: "text" }, v: { type: "string" } }),
        object({
          t: { type: "string", const: "value" },
          metricId: { type: "string" },
          field: { type: "string", enum: ["current", "previous", "delta", "percent"] },
          minor: {
            anyOf: [{ type: "number" }, { type: "null" }],
            description: "Grosze for amounts. For `percent` the delta percent, null when the previous value was zero.",
          },
        }),
      ],
      discriminator: { propertyName: "t" },
    },
    AssistantMessage: {
      oneOf: [
        object({
          id: { type: "string", description: "Numeric id as a string." },
          role: { type: "string", const: "user" },
          status: { type: "string", enum: ["ok"] },
          createdAt: ref("Instant"),
          text: { type: "string" },
        }),
        object({
          id: { type: "string", description: "Numeric id as a string." },
          role: { type: "string", const: "assistant" },
          status: { type: "string", enum: ["ok", "limited", "unavailable", "no_data"] },
          createdAt: ref("Instant"),
          parts: { ...arrayOf(ref("AssistantAnswerPart")), description: "Numbers are filled in by the app from computed metrics; the model never writes digits." },
          metricIds: { ...arrayOf({ type: "string" }), maxItems: 8 },
        }),
      ],
      discriminator: { propertyName: "role" },
    },
  },
  paths: {
    "/assistant/conversations": {
      get: {
        tags,
        summary: "List recent conversations",
        operationId: "listConversations",
        description: "Newest first, at most 50. Expired conversations are deleted first.",
        responses: {
          200: jsonResponse(
            object({
              retentionDays: { type: "integer" },
              ai: aiState,
              conversations: arrayOf({ allOf: [ref("AssistantConversation"), object({ messageCount: { type: "integer" } })] }),
            }),
          ),
          ...errors(401),
        },
      },
      post: {
        tags,
        summary: "Start a conversation about a period",
        operationId: "createConversation",
        requestBody: jsonBody(object({ from: ref("Date"), to: { ...ref("Date"), description: "Inclusive. At most 731 days after `from`." } })),
        responses: { 201: jsonResponse(object({ conversation: ref("AssistantConversation") }), "Created"), ...errors(400, 401, 403) },
      },
    },
    "/assistant/conversations/{id}": {
      get: {
        tags,
        summary: "Get a conversation with its messages and period metrics",
        operationId: "getConversation",
        parameters: [pathId()],
        responses: {
          200: jsonResponse(
            object({
              conversation: ref("AssistantConversation"),
              context: ref("InsightsContext"),
              ai: aiState,
              messages: arrayOf(ref("AssistantMessage")),
            }),
          ),
          ...errors(400, 401, 404),
        },
      },
      delete: {
        tags,
        summary: "Delete a conversation",
        operationId: "deleteConversation",
        parameters: [pathId()],
        responses: { 204: noContent, ...errors(400, 401, 403, 404) },
      },
    },
    "/assistant/conversations/{id}/messages": {
      post: {
        tags,
        summary: "Ask a question",
        operationId: "askAssistant",
        description:
          "AI outcomes are reported in `status` with HTTP 200. Except for `disabled`, the question and the answer are both stored and returned. A conversation holds at most 20 questions (400 after that). Long digit runs and e-mail addresses are redacted before the question reaches the provider.",
        parameters: [pathId()],
        requestBody: jsonBody(object({ text: { type: "string", minLength: 1, maxLength: 500, description: "Trimmed before the length check." } })),
        responses: {
          200: jsonResponse(
            object({
              status: { type: "string", enum: ["ok", "limited", "unavailable", "no_data", "disabled"] },
              messages: { ...arrayOf(ref("AssistantMessage")), description: "The stored user and assistant messages; empty when `disabled`." },
            }),
          ),
          ...errors(400, 401, 403, 404),
        },
      },
    },
  },
};
