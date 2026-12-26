import { isRecord, safeError } from "./http-util.js";
import type { ToolAnnotations } from "./mcp-tool-annotations.js";
import {
  DIRECTORY_DEVICE_LIST_TOOL,
  DIRECTORY_TOOLS,
  type DirectoryTool,
} from "./mcp-tools-directory-catalog.js";
import { toolMeta } from "./mcp-tool-ui.js";
import type { RemotePrincipal, RemoteScope, RemoteToolName } from "./types.js";

export const DIRECTORY_TOOL_NAMES: readonly string[] = [...DIRECTORY_TOOLS.keys()];

const SYNTHETIC = {
  sample_data: { type: "boolean" },
  source: { type: "string", enum: ["synthetic"] },
};

function outputSchema(name: string): Record<string, unknown> {
  if (name === DIRECTORY_DEVICE_LIST_TOOL) {
    return {
      type: "object",
      properties: {
        devices: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              status: { type: "string" },
              access: { type: "string" },
              host_metadata: { type: "object" },
              last_seen_at: { type: "string" },
            },
            required: ["name", "status"],
          },
        },
        setup: {
          type: "object",
          properties: {
            state: { type: "string", enum: ["no_devices", "no_shared_devices"] },
            message: { type: "string" },
            url: { type: "string" },
          },
        },
        ...SYNTHETIC,
      },
      required: ["devices"],
    };
  }
  if (name === "get_device_setup_link") {
    return {
      type: "object",
      properties: { url: { type: "string" }, message: { type: "string" }, ...SYNTHETIC },
      required: ["url", "message"],
    };
  }
  return {
    type: "object",
    properties: {
      action: {
        type: "object",
        properties: {
          status: { type: "string" },
          exit_code: { type: ["integer", "null"] },
          stdout: { type: "string" },
          stderr: { type: "string" },
          truncated: { type: "boolean" },
          next_offset_bytes: { type: "integer" },
          error_code: { type: "string" },
          message: { type: "string" },
        },
        required: ["status"],
      },
      ...SYNTHETIC,
    },
    required: ["action"],
  };
}

function annotations(tool: DirectoryTool): ToolAnnotations {
  return {
    title: tool.title,
    readOnlyHint: tool.effect === "read",
    destructiveHint: tool.effect === "change",
    idempotentHint: tool.effect === "read",
    // Every tool is confined to devices the account owner connected.
    openWorldHint: false,
  };
}

/** The review sandbox shows the whole list; its results are always synthetic. */
function isGranted(tool: DirectoryTool, principal: RemotePrincipal): boolean {
  const needed: readonly RemoteScope[] =
    principal.provider === "demo" ? ["hosts:read", "agents:read", "status:read"] : tool.scopes;
  return needed.every((scope) => principal.scopes.includes(scope));
}

export function directoryToolScopes(name: string): RemoteScope[] {
  return [...(DIRECTORY_TOOLS.get(name)?.scopes ?? [])];
}

export function listDirectoryToolDescriptors(principal: RemotePrincipal): Array<{
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  securitySchemes: Array<{ type: "oauth2"; scopes: RemoteScope[] }>;
  _meta: Record<string, unknown>;
}> {
  return [...DIRECTORY_TOOLS]
    .filter(([, tool]) => isGranted(tool, principal))
    .map(([name, tool]) => {
      const securitySchemes = [{ type: "oauth2" as const, scopes: [...tool.scopes] }];
      return {
        name,
        title: tool.title,
        description: tool.description,
        inputSchema: {
          type: "object",
          properties: tool.properties,
          ...(tool.required.length > 0 ? { required: tool.required } : {}),
          additionalProperties: false,
        },
        outputSchema: outputSchema(name),
        annotations: annotations(tool),
        securitySchemes,
        _meta: { ...(tool.source ? toolMeta(tool.source) : {}), securitySchemes },
      };
    });
}

/** Only declared arguments pass, and fixed ones always win over the caller's. */
function sourceArgs(tool: DirectoryTool, args: Record<string, unknown>): Record<string, unknown> {
  const declared = Object.entries(args).filter(([key]) => Object.hasOwn(tool.properties, key));
  const { device: selector, ...rest } = Object.fromEntries(declared);
  return {
    ...rest,
    ...(selector === undefined ? {} : { agent_id_or_alias: selector }),
    ...tool.fixedArgs,
  };
}

function pick(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    keys.flatMap((key) => {
      const entry = Object.entries(value).find(([name]) => name === key)?.[1];
      return entry === undefined ? [] : [[key, entry]];
    }),
  );
}

/** Keep what answers the request; leave internal versions, IDs and timings out. */
function directoryResult(result: Record<string, unknown>): Record<string, unknown> {
  const { agents, action, ...rest } = result;
  if (Array.isArray(agents)) {
    const devices = agents
      .filter(isRecord)
      // A paired browser profile is not a computer these tools can work on.
      .filter((agent) => !String(agent.id).startsWith("agt_browser_"))
      .map((agent) => ({
        name: agent.alias,
        access: agent.profile,
        ...pick(agent, ["status", "host_metadata", "last_seen_at"]),
      }));
    return { devices, ...rest };
  }
  if (!isRecord(action)) return rest;
  return {
    action: pick(action, [
      "status",
      "exit_code",
      "stdout",
      "stderr",
      "truncated",
      "next_offset_bytes",
      "error_code",
      "message",
    ]),
    ...rest,
  };
}

function setupLink(principal: RemotePrincipal, publicBaseUrl: string): Record<string, unknown> {
  if (principal.provider === "demo") {
    return {
      url: "https://example.invalid/review",
      message: "Sample only. No device can be connected from the review sandbox.",
      sample_data: true,
      source: "synthetic",
    };
  }
  return {
    url: `${publicBaseUrl}/dashboard?setup=device`,
    message: "Open this page on the computer you want to connect and follow the steps there.",
  };
}

export async function callDirectoryTool(
  principal: RemotePrincipal,
  name: string,
  args: Record<string, unknown>,
  publicBaseUrl: string,
  callRemoteTool: (
    principal: RemotePrincipal,
    tool: RemoteToolName,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const tool = DIRECTORY_TOOLS.get(name);
  if (!tool) throw safeError("INVALID_SCOPE", "Unknown tool", 403);
  if (!isGranted(tool, principal)) {
    throw safeError(
      "INVALID_SCOPE",
      `This connection does not include ${tool.scopes.join(" and ")}`,
      403,
    );
  }
  const absent = tool.required.find((key) => !Object.hasOwn(args, key));
  if (absent) throw safeError("FORBIDDEN", `Missing required argument: ${absent}`);
  if (!tool.source) return setupLink(principal, publicBaseUrl);
  try {
    return directoryResult(await callRemoteTool(principal, tool.source, sourceArgs(tool, args)));
  } catch (error) {
    if (isRecord(error) && error.code === "CAPABILITY_DENIED") {
      throw safeError(
        "CAPABILITY_DENIED",
        `This device does not allow that. Its owner can change what AI apps may do at ${publicBaseUrl}/dashboard`,
        403,
      );
    }
    throw error;
  }
}
