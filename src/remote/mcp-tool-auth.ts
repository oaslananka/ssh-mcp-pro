import type { RemotePrincipal, RemoteScope, RemoteToolName } from "./types.js";
import { REMOTE_SCOPES, SCOPE_CAPABILITY_MAP, TOOL_CAPABILITY_MAP } from "./types.js";

/** Use the same mapping for advertised permissions and incremental consent. */
function toolScopes(name: RemoteToolName, operation?: unknown): RemoteScope[] {
  const capability = TOOL_CAPABILITY_MAP[name];
  const scopes = REMOTE_SCOPES.filter((scope) => SCOPE_CAPABILITY_MAP[scope].includes(capability));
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
