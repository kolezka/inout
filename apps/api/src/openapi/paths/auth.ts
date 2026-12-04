import { PUBLIC, arrayOf, errors, jsonBody, jsonResponse, nullable, object, ref, type ModuleSpec } from "../common.ts";

export const auth: ModuleSpec = {
  tag: { name: "Auth", description: "Owner login and session management. One owner account per installation." },
  schemas: {
    Session: object({
      id: ref("Uuid"),
      createdAt: ref("Instant"),
      lastSeenAt: ref("Instant"),
      expiresAt: ref("Instant"),
      userAgent: nullable({ type: "string" }),
    }),
  },
  paths: {
    "/auth/login": {
      post: {
        ...PUBLIC,
        tags: ["Auth"],
        summary: "Log in and receive the session cookie",
        description:
          "Sets an HttpOnly, SameSite=Strict session cookie. Requires a same-origin `Origin` header. After 5 failures in 15 minutes from one client, further attempts return 429.",
        operationId: "login",
        requestBody: jsonBody(object({ username: { type: "string", maxLength: 100 }, password: { type: "string", maxLength: 256, format: "password" } })),
        responses: { 200: jsonResponse(ref("Ok"), "Logged in; Set-Cookie carries the session"), ...errors(400, 401, 403, 429) },
      },
    },
    "/auth/logout": {
      post: {
        tags: ["Auth"],
        summary: "Revoke the current session",
        operationId: "logout",
        responses: { 200: jsonResponse(ref("Ok")), ...errors(401, 403) },
      },
    },
    "/auth/me": {
      get: {
        tags: ["Auth"],
        summary: "Current owner and session",
        operationId: "me",
        responses: { 200: jsonResponse(object({ username: { type: "string" }, sessionId: ref("Uuid") })), ...errors(401) },
      },
    },
    "/auth/sessions": {
      get: {
        tags: ["Auth"],
        summary: "List active sessions",
        operationId: "listSessions",
        responses: { 200: jsonResponse(object({ current: ref("Uuid"), sessions: arrayOf(ref("Session")) })), ...errors(401) },
      },
    },
    "/auth/sessions/revoke-others": {
      post: {
        tags: ["Auth"],
        summary: "Revoke every session except the current one",
        operationId: "revokeOtherSessions",
        responses: { 200: jsonResponse(object({ revoked: { type: "integer" } })), ...errors(401, 403) },
      },
    },
  },
};
