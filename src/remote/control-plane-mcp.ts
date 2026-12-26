import type { IncomingMessage, ServerResponse } from "node:http";
import { createMcpHandler, isLegacyRequest, McpServer } from "@modelcontextprotocol/server";
import { toMcpWebRequest, sendMcpWebResponse } from "../mcp-http-web.js";
import {
  isRecord,
  asString,
  negotiateMcpProtocolVersion,
  safeError,
  readJson,
} from "./http-util.js";
import {
  acceptsAudience,
  claudeSandboxDomain,
  directoryResourceUrl,
  inspectResourceUrl,
  isClaudeClient,
  narrowPrincipalForProfile,
  protectedResourceMetadataUrl,
  type McpProfile,
} from "./mcp-resource.js";
import { toolAuthChallenge } from "./mcp-tool-auth.js";
import { listRemoteToolDescriptors } from "./mcp-tools.js";
import { DIRECTORY_DEVICE_LIST_TOOL } from "./mcp-tools-directory-catalog.js";
import {
  DIRECTORY_TOOL_NAMES,
  callDirectoryTool,
  listDirectoryToolDescriptors,
} from "./mcp-tools-directory.js";
import type { RemoteConfig, RemotePrincipal, RemoteToolName } from "./types.js";
import { REMOTE_ERROR_CODES, TOOL_CAPABILITY_MAP } from "./types.js";
import { jsonResponse } from "./util.js";
import { logger } from "../logging.js";
import {
  DEVICE_OVERVIEW_RESOURCE_URI,
  createDeviceOverviewAppResource,
} from "./device-overview-app.js";
import {
  DESKTOP_VIEWER_RESOURCE_URI,
  createDesktopViewerAppResource,
} from "./desktop-viewer-app.js";
import { MCP_APP_MIME } from "./mcp-app-shared.js";
import { SERVER_VERSION } from "../mcp.js";

type ToolContent =
  { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Errors that describe the tool outcome; the model can read and act on them. */
const TOOL_OUTCOME_ERRORS = new Set<string>(
  REMOTE_ERROR_CODES.filter(
    (code) => !["UNAUTHORIZED", "INVALID_TOKEN", "INVALID_CLIENT"].includes(code),
  ),
);

/**
 * Convert a control-plane result to an MCP CallToolResult. A desktop screen
 * image becomes an image content block and is kept out of structuredContent.
 */
export function toCallToolResult(result: Record<string, unknown>): {
  content: ToolContent[];
  structuredContent: Record<string, unknown>;
} {
  const { image, ...structured } = result;
  const content: ToolContent[] = [];
  if (
    isRecord(image) &&
    typeof image.data === "string" &&
    (image.mime_type === "image/png" || image.mime_type === "image/jpeg")
  ) {
    content.push({ type: "image", data: image.data, mimeType: image.mime_type });
  }
  content.push({ type: "text", text: JSON.stringify(structured, null, 2) });
  return { content, structuredContent: structured };
}

/** A tool-level failure with a stable code, readable by the model (isError result). */
export function toolErrorResult(
  error: unknown,
):
  | { isError: true; content: ToolContent[]; structuredContent: Record<string, unknown> }
  | undefined {
  if (!isRecord(error) || typeof error.code !== "string" || !TOOL_OUTCOME_ERRORS.has(error.code)) {
    return undefined;
  }
  const message =
    typeof error.message === "string" ? error.message : "The tool call did not succeed";
  // An interrupted execution keeps its established flat shape for existing clients.
  const structured =
    error.code === "ACTION_OUTCOME_UNKNOWN"
      ? { code: error.code, message }
      : { error: { code: error.code, message } };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(structured, null, 2) }],
    structuredContent: structured,
  };
}

/** Public MCP server identity advertised to all remote hosts. */
export const REMOTE_MCP_SERVER_NAME = "ssh-mcp-pro";

export class RemoteMcpRequestHandler {
  constructor(
    private readonly config: RemoteConfig,
    private readonly authenticate: (req: IncomingMessage) => Promise<RemotePrincipal>,
    private readonly callRemoteTool: (
      principal: RemotePrincipal,
      tool: RemoteToolName,
      args: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>,
    private readonly resolveClient?: (clientId: string) => { redirectUris: string[] } | undefined,
  ) {}

  private serverInfo() {
    return {
      name: REMOTE_MCP_SERVER_NAME,
      title: "SSH MCP Pro",
      version: SERVER_VERSION,
      icons: [
        {
          src: new URL("/brand/icon-512.png", this.config.publicBaseUrl).href,
          mimeType: "image/png",
          sizes: ["512x512"],
        },
      ],
    };
  }

  /** True when the principal was narrowed to the read-only inspection resource. */
  private onInspectionResource(principal: RemotePrincipal): boolean {
    return principal.audience === inspectResourceUrl(this.config);
  }

  /** True when the principal was narrowed to the directory-facing device tools. */
  private onDirectoryResource(principal: RemotePrincipal): boolean {
    return principal.audience === directoryResourceUrl(this.config);
  }

  private isKnownTool(principal: RemotePrincipal, name: string): boolean {
    return this.onDirectoryResource(principal)
      ? DIRECTORY_TOOL_NAMES.includes(name)
      : Object.hasOwn(TOOL_CAPABILITY_MAP, name);
  }

  /** The advertised tools without the capability name that older clients still receive. */
  private modernTools(principal: RemotePrincipal) {
    const publicFields = <T extends object>({
      capability: _capability,
      ...tool
    }: T & { capability?: unknown }) => tool;
    return this.advertisedTools(principal).map((tool) => publicFields(tool));
  }

  private advertisedTools(principal: RemotePrincipal) {
    const { icons } = this.serverInfo();
    if (this.onDirectoryResource(principal)) {
      return listDirectoryToolDescriptors(principal).map((tool) => ({ ...tool, icons }));
    }
    // The reviewer sandbox lists its whole synthetic catalog, which the
    // inspection resource must never offer. Its capabilities already hold only
    // the read-only scopes, so list by capability alone there.
    const provider = this.onInspectionResource(principal) ? undefined : principal.provider;
    return listRemoteToolDescriptors(principal.capabilities, provider).map((tool) => ({
      ...tool,
      icons,
    }));
  }

  /**
   * Authenticate and fit the principal to the resource. A token issued for a
   * limited resource is valid only there; a limited resource also accepts a
   * full token but never offers more than its own tools. Sends the 401 itself
   * and returns undefined when refused.
   */
  private async authenticateForProfile(
    req: IncomingMessage,
    res: ServerResponse,
    profile: McpProfile,
  ): Promise<RemotePrincipal | undefined> {
    let principal: RemotePrincipal;
    try {
      principal = await this.authenticate(req);
    } catch {
      this.sendUnauthorized(res, profile);
      return undefined;
    }
    if (!acceptsAudience(this.config, profile, principal.audience)) {
      this.sendUnauthorized(res, profile);
      return undefined;
    }
    return narrowPrincipalForProfile(principal, profile, this.config);
  }

  async handleMcp(
    req: IncomingMessage,
    res: ServerResponse,
    profile: McpProfile = "full",
  ): Promise<void> {
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "POST" && !req.headers.authorization) {
      this.sendUnauthorized(res, profile);
      return;
    }
    // Results and errors can contain account-specific data. Neither legacy
    // clients nor intermediaries may cache authenticated MCP responses.
    res.setHeader("Cache-Control", "no-store");
    const principal = await this.authenticateForProfile(req, res, profile);
    if (!principal) return;
    // Authenticated clients may probe for a standalone SSE stream.
    // A 401 here would incorrectly challenge a valid grant.
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, OPTIONS" });
      res.end();
      return;
    }
    const body = await readJson(req);
    const params = isRecord(body.params) ? body.params : undefined;
    logger.info("remote mcp call", {
      profile,
      rpc: asString(body.method)?.slice(0, 40),
      tool: body.method === "tools/call" ? asString(params?.name)?.slice(0, 64) : undefined,
    });
    const request = toMcpWebRequest(req, body);
    // The official SDK validates the modern request envelope, mirrored HTTP
    // headers, protocol version and output shape. Legacy clients retain their
    // existing authenticated 2025-era behavior.
    // Preserve the previous error response for an unclaimed 2025-era
    // tools/call with malformed params. The SDK rightly classifies this
    // malformed message as invalid; no modern version/header may downgrade.
    const malformedLegacyCall =
      body.method === "tools/call" &&
      !isRecord(body.params) &&
      req.headers["mcp-protocol-version"] === undefined &&
      req.headers["mcp-method"] === undefined &&
      !("_meta" in body);
    if (!malformedLegacyCall && !(await isLegacyRequest(request, body))) {
      await this.handleModernMcp(request, res, principal);
      return;
    }
    await this.handleLegacyMcp(res, principal, body);
  }

  /**
   * Compatibility for clients that still use the authenticated legacy envelope.
   * Separate from transport negotiation to keep either path predictable.
   */
  private async handleLegacyMcp(
    res: ServerResponse,
    principal: RemotePrincipal,
    body: Record<string, unknown>,
  ): Promise<void> {
    const method = asString(body.method) ?? "";
    const rpcId = body.id ?? null;
    // Streamable HTTP acknowledges notifications without a JSON-RPC response.
    if (
      method === "notifications/initialized" &&
      body.jsonrpc === "2.0" &&
      !Object.hasOwn(body, "id") &&
      (body.params === undefined || isRecord(body.params))
    ) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (
      method === "ping" &&
      body.jsonrpc === "2.0" &&
      (typeof rpcId === "string" || Number.isSafeInteger(rpcId)) &&
      (body.params === undefined || isRecord(body.params))
    ) {
      jsonResponse(res, 200, { jsonrpc: "2.0", id: rpcId, result: {} });
      return;
    }
    if (method === "initialize") {
      this.handleLegacyInitialize(res, body, rpcId);
      return;
    }
    if (method === "resources/list") {
      jsonResponse(res, 200, {
        jsonrpc: "2.0",
        id: rpcId,
        result: { resources: this.listResources(principal) },
      });
      return;
    }
    if (method === "resources/read") {
      const params = isRecord(body.params) ? body.params : {};
      const resource = this.readAppResource(principal, params.uri);
      if (!resource) {
        jsonResponse(res, 200, {
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32002, message: "Resource not found" },
        });
        return;
      }
      jsonResponse(res, 200, { jsonrpc: "2.0", id: rpcId, result: { contents: [resource] } });
      return;
    }
    if (method === "tools/list") {
      jsonResponse(res, 200, {
        jsonrpc: "2.0",
        id: rpcId,
        result: { tools: this.advertisedTools(principal) },
      });
      return;
    }
    if (method === "tools/call") {
      await this.handleMcpToolCall(principal, body, rpcId, res);
      return;
    }
    jsonResponse(res, 200, {
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32601, message: "Method not found" },
    });
  }

  private handleLegacyInitialize(
    res: ServerResponse,
    body: Record<string, unknown>,
    rpcId: unknown,
  ): void {
    const params = isRecord(body.params) ? body.params : {};
    const clientCapabilities = isRecord(params.capabilities) ? params.capabilities : {};
    const clientExtensions = isRecord(clientCapabilities.extensions)
      ? clientCapabilities.extensions
      : {};
    const appNegotiated = Object.hasOwn(clientExtensions, "io.modelcontextprotocol/ui");
    jsonResponse(res, 200, {
      jsonrpc: "2.0",
      id: rpcId,
      result: {
        protocolVersion: negotiateMcpProtocolVersion(body.params),
        // Preserve existing legacy client behavior until the UI extension
        // is explicitly requested. In either case text tools still work.
        capabilities: appNegotiated
          ? { tools: {}, resources: {}, extensions: { "io.modelcontextprotocol/ui": {} } }
          : { tools: {} },
        serverInfo: this.serverInfo(),
      },
    });
  }

  /**
   * Instantiate the SDK handler only after validating this request's bearer
   * token. No session-wide principal or global tool registry is shared between
   * callers, so concurrent requests cannot inherit one another's scopes.
   */
  private async handleModernMcp(
    request: Request,
    response: ServerResponse,
    principal: RemotePrincipal,
  ): Promise<void> {
    const handler = createMcpHandler(
      () => {
        const server = new McpServer(this.serverInfo(), {
          capabilities: {
            tools: {},
            resources: {},
            extensions: { "io.modelcontextprotocol/ui": {} },
          },
        });
        server.server.setRequestHandler("resources/list", () => ({
          resources: this.listResources(principal),
        }));
        server.server.setRequestHandler("resources/read", (rpc) => {
          const resource = this.readAppResource(principal, rpc.params.uri);
          if (!resource) {
            throw safeError("INVALID_SCOPE", "Resource not found", 404);
          }
          return { contents: [resource] };
        });
        server.server.setRequestHandler("tools/list", () => ({
          tools: this.modernTools(principal).map((tool) => ({
            ...tool,
            inputSchema: { ...tool.inputSchema, type: "object" as const },
          })),
        }));
        server.server.setRequestHandler("tools/call", async (rpc) => {
          const name = rpc.params.name;
          if (!this.isKnownTool(principal, name)) {
            throw safeError("INVALID_SCOPE", "Unknown tool", 400);
          }
          try {
            const result = await this.runTool(principal, name, rpc.params.arguments ?? {});
            return toCallToolResult(result);
          } catch (error) {
            // Interrupted executions, policy, capability and device failures are
            // tool outcomes with a stable code, so the model can explain or recover.
            const outcome = this.toolFailure(
              error,
              principal,
              name,
              rpc.params.arguments?.operation,
            );
            if (outcome) return outcome;
            throw error;
          }
        });
        return server;
      },
      { legacy: "reject" },
    );

    try {
      const result = await handler.fetch(request);
      result.headers.set("Cache-Control", "no-store");
      await sendMcpWebResponse(response, result);
    } finally {
      await handler.close();
    }
  }

  private toolFailure(
    error: unknown,
    principal: RemotePrincipal,
    name: string,
    operation: unknown,
  ) {
    const outcome = toolErrorResult(error);
    if (!outcome || !isRecord(error) || error.code !== "INVALID_SCOPE") return outcome;
    return {
      ...outcome,
      ...toolAuthChallenge(principal, name, operation, this.config.publicBaseUrl),
    };
  }

  /** Run a tool, refusing any a limited resource does not advertise. */
  private async runTool(principal: RemotePrincipal, name: string, args: Record<string, unknown>) {
    if (this.onDirectoryResource(principal)) {
      const { publicBaseUrl } = this.config;
      return callDirectoryTool(principal, name, args, publicBaseUrl, this.callRemoteTool);
    }
    if (
      this.onInspectionResource(principal) &&
      !this.advertisedTools(principal).some((tool) => tool.name === name)
    ) {
      throw safeError("INVALID_SCOPE", "Tool is not available on the inspection resource", 403);
    }
    return this.callRemoteTool(principal, name as RemoteToolName, args);
  }

  private async handleMcpToolCall(
    principal: RemotePrincipal,
    body: Record<string, unknown>,
    rpcId: unknown,
    res: ServerResponse,
  ): Promise<void> {
    const params = isRecord(body.params) ? body.params : {};
    const name = asString(params.name);
    const args = isRecord(params.arguments) ? params.arguments : {};
    if (!name || !this.isKnownTool(principal, name)) {
      jsonResponse(res, 200, {
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32602, message: "Unknown tool" },
      });
      return;
    }
    let callResult: unknown;
    try {
      callResult = await this.runTool(principal, name, args);
    } catch (error) {
      // Same model-readable outcome as the modern path for policy, device and
      // platform failures; authentication failures stay protocol errors.
      const outcome = this.toolFailure(error, principal, name, args.operation);
      if (outcome) {
        jsonResponse(res, 200, { jsonrpc: "2.0", id: rpcId, result: outcome });
        return;
      }
      const isStructured = error !== null && typeof error === "object" && "message" in error;
      const message = isStructured
        ? String((error as { message: string }).message)
        : "Tool call failed";
      const errorCode =
        isStructured && "code" in error
          ? String((error as { code: string }).code)
          : "TOOL_CALL_FAILED";
      jsonResponse(res, 200, {
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32000, message, data: { code: errorCode } },
      });
      return;
    }
    jsonResponse(res, 200, {
      jsonrpc: "2.0",
      id: rpcId,
      result: isRecord(callResult)
        ? toCallToolResult(callResult)
        : {
            content: [{ type: "text", text: JSON.stringify(callResult, null, 2) }],
            structuredContent: callResult,
          },
    });
  }

  /** Claude needs a hash-derived sandbox host; other hosts keep the server origin. */
  private sandboxDomain(principal: RemotePrincipal): string | undefined {
    const redirectUris = principal.clientId
      ? (this.resolveClient?.(principal.clientId)?.redirectUris ?? [])
      : [];
    return isClaudeClient(principal.clientId, redirectUris)
      ? claudeSandboxDomain(principal.audience ?? this.config.mcpResourceUrl)
      : undefined;
  }

  private readAppResource(principal: RemotePrincipal, uri: unknown) {
    const domain = this.sandboxDomain(principal);
    if (uri === DEVICE_OVERVIEW_RESOURCE_URI && principal.capabilities.includes("agents.read")) {
      return createDeviceOverviewAppResource(
        this.config.publicBaseUrl,
        domain,
        this.onDirectoryResource(principal) ? DIRECTORY_DEVICE_LIST_TOOL : "list_agents",
      );
    }
    if (uri === DESKTOP_VIEWER_RESOURCE_URI && principal.capabilities.includes("desktop.view")) {
      return createDesktopViewerAppResource(this.config.publicBaseUrl, domain);
    }
    return undefined;
  }

  private listResources(principal: RemotePrincipal): Array<{
    uri: string;
    name: string;
    title: string;
    mimeType: string;
    description: string;
  }> {
    const resources = [];
    if (principal.capabilities.includes("agents.read")) {
      resources.push({
        uri: DEVICE_OVERVIEW_RESOURCE_URI,
        name: "device-overview",
        title: "My devices",
        mimeType: MCP_APP_MIME,
        description: "Read-only account-scoped device overview for MCP Apps hosts",
      });
    }
    if (principal.capabilities.includes("desktop.view")) {
      resources.push({
        uri: DESKTOP_VIEWER_RESOURCE_URI,
        name: "desktop-viewer",
        title: "Remote desktop",
        mimeType: MCP_APP_MIME,
        description: "Interactive view of a device screen captured by desktop_screenshot",
      });
    }
    return resources;
  }

  private sendUnauthorized(res: ServerResponse, profile: McpProfile = "full"): void {
    jsonResponse(
      res,
      401,
      { error: "Missing or invalid bearer token" },
      {
        "WWW-Authenticate": `Bearer resource_metadata="${protectedResourceMetadataUrl(this.config, profile)}"`,
      },
    );
  }
}
