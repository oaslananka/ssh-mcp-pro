import { createHash } from "node:crypto";
import { capabilitiesFromScopes } from "./scopes.js";
import {
  DEFAULT_INSPECTION_SCOPES,
  PUBLIC_REMOTE_SCOPES,
  type RemoteConfig,
  type RemoteScope,
} from "./types.js";

/**
 * The hosted server exposes three protected resources behind one authorization
 * server. `/mcp` offers every tool a grant allows. The other two never offer
 * more than their own list, whatever scopes a token carries: `/mcp/devices` is
 * the directory-facing resource with single-operation device tools and no
 * shell, desktop or browser control, and `/mcp/inspect` is read-only device
 * inspection.
 */
export type McpProfile = "full" | "directory" | "inspect";

export const MCP_DIRECTORY_PATH = "/mcp/devices";
export const MCP_INSPECT_PATH = "/mcp/inspect";

export const DIRECTORY_SCOPES = [
  ...DEFAULT_INSPECTION_SCOPES,
  "logs:read",
  "files:read",
  "files:write",
  "service:manage",
] as const satisfies readonly RemoteScope[];

/** Scopes a limited resource may ever act on. */
function limitedScopes(profile: Exclude<McpProfile, "full">): readonly RemoteScope[] {
  return profile === "directory" ? DIRECTORY_SCOPES : DEFAULT_INSPECTION_SCOPES;
}

function resourceName(profile: McpProfile): string {
  if (profile === "directory") return "SSH MCP Pro devices";
  return profile === "inspect" ? "ssh-mcp-pro read-only inspection" : "ssh-mcp-pro";
}

function resourcePath(profile: McpProfile): string {
  if (profile === "directory") return MCP_DIRECTORY_PATH;
  return profile === "inspect" ? MCP_INSPECT_PATH : "";
}

type ResourceConfig = Pick<RemoteConfig, "mcpResourceUrl">;

function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 0x2f) end -= 1;
  return value.slice(0, end);
}

export function inspectResourceUrl(config: ResourceConfig): string {
  return `${withoutTrailingSlashes(config.mcpResourceUrl)}/inspect`;
}

export function directoryResourceUrl(config: ResourceConfig): string {
  return `${withoutTrailingSlashes(config.mcpResourceUrl)}/devices`;
}

export function resourceUrlForProfile(config: ResourceConfig, profile: McpProfile): string {
  if (profile === "directory") return directoryResourceUrl(config);
  return profile === "inspect" ? inspectResourceUrl(config) : config.mcpResourceUrl;
}

/** The profile-specific part of the protected-resource metadata (RFC 9728). */
export function describeResource(config: ResourceConfig, profile: McpProfile) {
  return {
    resource: resourceUrlForProfile(config, profile),
    resource_name: resourceName(profile),
    scopes_supported: profile === "full" ? PUBLIC_REMOTE_SCOPES : limitedScopes(profile),
  };
}

/** Every resource URL an access token may be issued for. */
export function knownMcpResources(config: ResourceConfig): string[] {
  return [config.mcpResourceUrl, directoryResourceUrl(config), inspectResourceUrl(config)];
}

export function isKnownMcpResource(config: ResourceConfig, resource: string): boolean {
  return knownMcpResources(config).includes(resource);
}

export function profileForResource(config: ResourceConfig, resource: string): McpProfile {
  if (resource === directoryResourceUrl(config)) return "directory";
  return resource === inspectResourceUrl(config) ? "inspect" : "full";
}

/**
 * A resource accepts its own tokens. A limited one also accepts a token for the
 * full resource, because it only ever narrows it. A token without an audience
 * predates resource-bound tokens.
 */
export function acceptsAudience(
  config: ResourceConfig,
  profile: McpProfile,
  audience: string | undefined,
): boolean {
  return (
    audience === undefined ||
    audience === config.mcpResourceUrl ||
    audience === resourceUrlForProfile(config, profile)
  );
}

/** Scopes the profile may ever act on. Full resources are limited only by the grant. */
export function narrowScopesForProfile(
  scopes: readonly RemoteScope[],
  profile: McpProfile,
): RemoteScope[] {
  if (profile === "full") return [...scopes];
  const allowed = limitedScopes(profile);
  return scopes.filter((scope) => allowed.includes(scope));
}

/**
 * The same principal, limited to the profile's scopes and their capabilities.
 * It then acts as a principal of that resource, so a refused tool never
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
    audience: resourceUrlForProfile(config, profile),
  };
}

/** Protected-resource metadata URL a client should use for the profile (RFC 9728). */
export function protectedResourceMetadataUrl(
  config: Pick<RemoteConfig, "publicBaseUrl">,
  profile: McpProfile,
): string {
  return `${config.publicBaseUrl}/.well-known/oauth-protected-resource${resourcePath(profile)}`;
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
