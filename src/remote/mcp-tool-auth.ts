import { safeError } from "./http-util.js";
import { MCP_INSPECT_PATH } from "./mcp-resource.js";
import { scopesGrantCapability } from "./scopes.js";
import type { RemoteCapability, RemotePrincipal, RemoteScope, RemoteToolName } from "./types.js";
import { REMOTE_SCOPES, TOOL_CAPABILITY_MAP } from "./types.js";

const TOOL_CAPABILITIES = new Map<string, RemoteCapability>(Object.entries(TOOL_CAPABILITY_MAP));

export function requireKnownToolCapability(tool: RemoteToolName): RemoteCapability {
  const capability = TOOL_CAPABILITIES.get(tool);
  if (!capability) {
    throw safeError("INVALID_SCOPE", "Unknown tool", 403);
  }
  return capability;
}

/** Use the same mapping for advertised permissions and incremental consent. */
function toolScopes(name: RemoteToolName, operation?: unknown): RemoteScope[] {
  const capability = requireKnownToolCapability(name);
  const scopes = REMOTE_SCOPES.filter((scope) => scopesGrantCapability([scope], capability));
  if (capability === "browser.control") scopes.push("browser:read");
  // Copying reads the source as well as writing the destination.
  if (name === "file_replace" || (name === "file_manage" && operation === "copy")) {
    scopes.push("files:read");
  }
  return scopes;
}

export function toolSecuritySchemes(name: RemoteToolName) {
  return [{ type: "oauth2" as const, scopes: toolScopes(name) }];
}

/** Never turn a device policy refusal or a sandbox restriction into a consent prompt. */
export function toolAuthChallenge(
  principal: RemotePrincipal,
  name: RemoteToolName,
  operation: unknown,
  publicBaseUrl: string,
) {
  if (principal.provider === "demo") return {};
  // The inspection resource has no wider grant to ask for.
  if (principal.audience?.endsWith(MCP_INSPECT_PATH)) return {};
  const scopes = toolScopes(name, operation);
  if (scopes.every((scope) => principal.scopes.includes(scope))) return {};
  const resource = new URL("/.well-known/oauth-protected-resource", publicBaseUrl);
  return {
    _meta: {
      "mcp/www_authenticate": [
        `Bearer resource_metadata="${resource.href}", error="insufficient_scope", scope="${scopes.join(" ")}"`,
      ],
    },
  };
}
