import { createHash } from "node:crypto";
import { capabilitiesFromScopes } from "./scopes.js";
import { DEFAULT_INSPECTION_SCOPES, type RemoteConfig, type RemoteScope } from "./types.js";

/**
 * The hosted server exposes two protected resources behind one authorization
 * server. `/mcp` offers every tool a grant allows. `/mcp/inspect` is the
 * directory-facing resource: it never offers more than read-only device
 * inspection, whatever scopes a token carries.
 */
export type McpProfile = "full" | "inspect";

export const MCP_INSPECT_PATH = "/mcp/inspect";

type ResourceConfig = Pick<RemoteConfig, "mcpResourceUrl">;

function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 0x2f) end -= 1;
  return value.slice(0, end);
}

export function inspectResourceUrl(config: ResourceConfig): string {
  return `${withoutTrailingSlashes(config.mcpResourceUrl)}/inspect`;
}

export function isKnownMcpResource(config: ResourceConfig, resource: string): boolean {
  return resource === config.mcpResourceUrl || resource === inspectResourceUrl(config);
}

export function profileForResource(config: ResourceConfig, resource: string): McpProfile {
  return resource === inspectResourceUrl(config) ? "inspect" : "full";
}

/** Scopes the profile may ever act on. Full resources are limited only by the grant. */
export function narrowScopesForProfile(
  scopes: readonly RemoteScope[],
  profile: McpProfile,
): RemoteScope[] {
  if (profile === "full") return [...scopes];
  return scopes.filter((scope) => (DEFAULT_INSPECTION_SCOPES as readonly string[]).includes(scope));
}

/**
 * The same principal, limited to the profile's scopes and their capabilities.
 * It then acts as an inspection-resource principal, so a refused tool never
 * advertises an upgrade the resource cannot grant.
 */
export function narrowPrincipalForProfile<
  T extends {
    scopes: RemoteScope[];
    capabilities: ReturnType<typeof capabilitiesFromScopes>;
    audience?: string | undefined;
  },
>(principal: T, profile: McpProfile, config: ResourceConfig): T {
  if (profile === "full") return principal;
  const scopes = narrowScopesForProfile(principal.scopes, profile);
  return {
    ...principal,
    scopes,
    capabilities: capabilitiesFromScopes(scopes),
    audience: inspectResourceUrl(config),
  };
}

/** Protected-resource metadata URL a client should use for the profile (RFC 9728). */
export function protectedResourceMetadataUrl(
  config: Pick<RemoteConfig, "publicBaseUrl">,
  profile: McpProfile,
): string {
  const path =
    profile === "inspect"
      ? `/.well-known/oauth-protected-resource${MCP_INSPECT_PATH}`
      : "/.well-known/oauth-protected-resource";
  return `${config.publicBaseUrl}${path}`;
}

/**
 * Claude serves an MCP App from a sandbox host derived from the server URL:
 * the first 32 hex characters of its SHA-256, then `.claudemcpcontent.com`.
 * Declaring it keeps the host stable between conversations.
 */
export function claudeSandboxDomain(resourceUrl: string): string {
  const digest = createHash("sha256").update(resourceUrl).digest("hex").slice(0, 32);
  return `${digest}.claudemcpcontent.com`;
}

/** True for a client that signs in through Claude's hosted callback. */
export function isClaudeClient(
  clientId: string | undefined,
  redirectUris: readonly string[],
): boolean {
  const hosts = [clientId, ...redirectUris].flatMap((value) => {
    try {
      return value ? [new URL(value).hostname] : [];
    } catch {
      return [];
    }
  });
  return hosts.includes("claude.ai");
}
