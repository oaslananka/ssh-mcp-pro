import type { RemoteConfig } from "./types.js";
import { publicUrl } from "./web-dashboard-public-content.js";

/** Public transport reference, not an alternative to the authenticated MCP tool inventory. */
export function publicOpenApi(config: Pick<RemoteConfig, "publicBaseUrl">): object {
  const jsonResponse = {
    description: "JSON response",
    content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
  };
  const mcpMessage = {
    post: {
      operationId: "sendMcpMessage",
      summary: "Send an authenticated MCP JSON-RPC request",
      description:
        "Use an MCP client implementing the supported protocol and its negotiated headers. Tool discovery and execution are scope and device-policy controlled.",
      security: [{ bearerAuth: [] }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["jsonrpc", "method"],
              properties: {
                jsonrpc: { const: "2.0" },
                method: { type: "string" },
                id: { type: ["string", "number", "null"] },
                params: { type: "object", additionalProperties: true },
              },
              additionalProperties: true,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "MCP result or JSON-RPC error",
          content: {
            "application/json": { schema: { type: "object", additionalProperties: true } },
            "text/event-stream": { schema: { type: "string" } },
          },
        },
        "202": { description: "Notification accepted without a result" },
        "400": { description: "Invalid request" },
        "401": { description: "Authentication required or invalid" },
        "403": { description: "Access denied" },
      },
    },
  };
  return {
    openapi: "3.1.0",
    info: {
      title: "SSH MCP Pro public integration API",
      version: "1.0.0",
      description:
        "Reference for discovery and the hosted MCP transport. Tool schemas are discovered through authenticated MCP tools/list; the private dashboard is not an API for AI integrations.",
    },
    servers: [{ url: publicUrl(config, "/") }],
    paths: {
      "/.well-known/oauth-protected-resource": {
        get: {
          operationId: "getProtectedResourceMetadata",
          summary: "Discover OAuth protected-resource metadata",
          security: [],
          responses: { "200": jsonResponse },
        },
      },
      "/.well-known/oauth-protected-resource/mcp/devices": {
        get: {
          operationId: "getDeviceProtectedResourceMetadata",
          summary: "Discover OAuth protected-resource metadata for the device tools",
          security: [],
          responses: { "200": jsonResponse },
        },
      },
      "/.well-known/oauth-protected-resource/mcp/inspect": {
        get: {
          operationId: "getInspectionProtectedResourceMetadata",
          summary: "Discover OAuth protected-resource metadata for read-only inspection",
          security: [],
          responses: { "200": jsonResponse },
        },
      },
      "/.well-known/oauth-authorization-server": {
        get: {
          operationId: "getAuthorizationServerMetadata",
          summary: "Discover the OAuth authorization server",
          security: [],
          responses: { "200": jsonResponse },
        },
      },
      "/oauth/jwks.json": {
        get: {
          operationId: "getPublicSigningKeys",
          summary: "Discover the public JWT verification keys",
          security: [],
          responses: { "200": jsonResponse },
        },
      },
      "/mcp": mcpMessage,
      "/mcp/devices": {
        post: {
          ...mcpMessage.post,
          operationId: "sendMcpDeviceMessage",
          summary: "Send an MCP request limited to the device tools",
          description:
            "Directory-facing resource. Each tool does one operation: device status, logs, files and service restarts. It never offers shell, desktop or browser control, whatever scopes the token carries. OAuth protected-resource metadata is published at /.well-known/oauth-protected-resource/mcp/devices.",
        },
      },
      "/mcp/inspect": {
        post: {
          ...mcpMessage.post,
          operationId: "sendMcpInspectionMessage",
          summary: "Send an MCP request limited to read-only device inspection",
          description:
            "Read-only resource. It never offers more than list_hosts, list_agents and get_system_status, whatever scopes the token carries. OAuth protected-resource metadata is published at /.well-known/oauth-protected-resource/mcp/inspect.",
        },
      },
    },
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
  };
}
