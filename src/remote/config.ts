import path from "node:path";
import { parseList } from "./util.js";
import type { RemoteConfig } from "./types.js";

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function parseInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBoundedInteger(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const parsed = parseInteger(value, fallback);
  return parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

function stripTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end--;
  }
  return value.slice(0, end);
}

/** The service token travels with each request, so plain HTTP is never accepted. */
function parseBillingServiceUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const url = new URL(trimmed);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("BILLING_SERVICE_URL must be a plain https address");
  }
  return url.href.replace(/\/$/u, "");
}

/** A typing mistake must not open paid plans to everyone, so only two values are accepted. */
function parseBillingOwnersOnly(value: string | undefined): boolean {
  const trimmed = value?.trim().toLowerCase();
  if (trimmed === "true") return true;
  if (!trimmed || trimmed === "false") return false;
  throw new Error("BILLING_OWNERS_ONLY must be true or false");
}

export function loadRemoteConfig(): RemoteConfig {
  const publicBaseUrl = stripTrailingSlash(
    process.env.PUBLIC_BASE_URL ??
      process.env.SSHAUTOMATOR_PUBLIC_BASE_URL ??
      "http://localhost:3000",
  );
  const agentHeartbeatIntervalMs = parseBoundedInteger(
    process.env.AGENT_WS_HEARTBEAT_INTERVAL_MS,
    30_000,
    1_000,
    300_000,
  );
  const requestedAgentIdleTimeoutMs = parseBoundedInteger(
    process.env.AGENT_WS_IDLE_TIMEOUT_MS,
    90_000,
    2_000,
    900_000,
  );
  const agentIdleTimeoutMs =
    requestedAgentIdleTimeoutMs >= agentHeartbeatIntervalMs * 2
      ? requestedAgentIdleTimeoutMs
      : Math.max(90_000, agentHeartbeatIntervalMs * 2);
  return {
    enabled: parseBoolean(
      process.env.SSH_MCP_REMOTE_AGENT_CONTROL_PLANE ??
        process.env.SSHAUTOMATOR_REMOTE_AGENT_CONTROL_PLANE,
      false,
    ),
    publicBaseUrl,
    mcpResourceUrl:
      process.env.MCP_RESOURCE_URL ??
      process.env.SSHAUTOMATOR_MCP_RESOURCE_URL ??
      `${publicBaseUrl}/mcp`,
    databaseUrl:
      process.env.DATABASE_URL ??
      process.env.SSHAUTOMATOR_DATABASE_URL ??
      "file:./data/sshautomator.db",
    githubClientId: process.env.GITHUB_CLIENT_ID,
    githubClientSecret: process.env.GITHUB_CLIENT_SECRET,
    githubCallbackUrl:
      process.env.GITHUB_CALLBACK_URL ??
      process.env.SSHAUTOMATOR_GITHUB_CALLBACK_URL ??
      `${publicBaseUrl}/oauth/callback/github`,
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    reviewerUsername: process.env.SSH_MCP_REVIEWER_USERNAME?.trim(),
    reviewerPasswordHash: process.env.SSH_MCP_REVIEWER_PASSWORD_HASH,
    googleCallbackUrl:
      process.env.GOOGLE_CALLBACK_URL ??
      process.env.SSHAUTOMATOR_GOOGLE_CALLBACK_URL ??
      `${publicBaseUrl}/oauth/callback/google`,
    allowAllUsers: parseBoolean(process.env.AUTH_ALLOW_ALL_USERS, false),
    allowedGitHubLogins: parseList(process.env.AUTH_ALLOWED_GITHUB_LOGINS),
    allowedGitHubIds: parseList(process.env.AUTH_ALLOWED_GITHUB_IDS),
    allowedGoogleEmails: parseList(process.env.AUTH_ALLOWED_GOOGLE_EMAILS),
    allowedGoogleSubIds: parseList(process.env.AUTH_ALLOWED_GOOGLE_SUB_IDS),
    accessTokenTtlSeconds: parseInteger(process.env.ACCESS_TOKEN_TTL_SECONDS, 900),
    authCodeTtlSeconds: parseInteger(process.env.AUTH_CODE_TTL_SECONDS, 300),
    enrollmentTokenTtlSeconds: parseInteger(process.env.ENROLLMENT_TOKEN_TTL_SECONDS, 600),
    controlPlaneSigningKeyPath:
      process.env.CONTROL_PLANE_SIGNING_KEY_PATH ?? path.join("data", "control-plane-ed25519.json"),
    jwtSigningKeyPath: process.env.JWT_SIGNING_KEY_PATH ?? path.join("data", "jwt-ed25519.json"),
    agentWsPath: process.env.AGENT_WS_PATH ?? "/api/agents/connect",
    agentHelloTimeoutMs: parseBoundedInteger(
      process.env.AGENT_WS_HELLO_TIMEOUT_MS,
      10_000,
      1_000,
      60_000,
    ),
    agentHeartbeatIntervalMs,
    agentIdleTimeoutMs,
    maxAgentConnections: parseBoundedInteger(
      process.env.AGENT_WS_MAX_CONNECTIONS,
      1_000,
      1,
      10_000,
    ),
    maxAgentConnectionsPerAgent: parseBoundedInteger(
      process.env.AGENT_WS_MAX_CONNECTIONS_PER_AGENT,
      2,
      1,
      16,
    ),
    maxActionTimeoutSeconds: parseInteger(process.env.MAX_ACTION_TIMEOUT_SECONDS, 120),
    maxOutputBytes: parseInteger(process.env.MAX_OUTPUT_BYTES, 200_000),
    maxOAuthClients: parseInteger(process.env.OAUTH_DCR_MAX_CLIENTS, 10_000),
    actionContentRetentionDays: parseBoundedInteger(
      process.env.ACTION_CONTENT_RETENTION_DAYS,
      30,
      1,
      3_650,
    ),
    activityRetentionDays: parseBoundedInteger(process.env.ACTIVITY_RETENTION_DAYS, 365, 1, 3_650),
    billingServiceUrl: parseBillingServiceUrl(process.env.BILLING_SERVICE_URL),
    billingServiceToken: process.env.BILLING_SERVICE_TOKEN?.trim(),
    billingOwnersOnly: parseBillingOwnersOnly(process.env.BILLING_OWNERS_ONLY),
  };
}
