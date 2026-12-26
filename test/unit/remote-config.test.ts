import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { loadRemoteConfig } from "../../src/remote/config.js";

const SAVED_ENV = { ...process.env };

function resetRemoteEnv(): void {
  process.env = { ...SAVED_ENV };
  delete process.env.SSH_MCP_REMOTE_AGENT_CONTROL_PLANE;
  delete process.env.SSHAUTOMATOR_REMOTE_AGENT_CONTROL_PLANE;
  delete process.env.PUBLIC_BASE_URL;
  delete process.env.MCP_RESOURCE_URL;
  delete process.env.AUTH_ALLOWED_GITHUB_LOGINS;
  delete process.env.AUTH_ALLOWED_GITHUB_IDS;
  delete process.env.SSH_MCP_REVIEWER_USERNAME;
  delete process.env.SSH_MCP_REVIEWER_PASSWORD_HASH;
  delete process.env.ACCESS_TOKEN_TTL_SECONDS;
  delete process.env.AGENT_WS_HELLO_TIMEOUT_MS;
  delete process.env.AGENT_WS_HEARTBEAT_INTERVAL_MS;
  delete process.env.AGENT_WS_IDLE_TIMEOUT_MS;
  delete process.env.AGENT_WS_MAX_CONNECTIONS;
  delete process.env.AGENT_WS_MAX_CONNECTIONS_PER_AGENT;
}

describe("loadRemoteConfig", () => {
  beforeEach(() => {
    resetRemoteEnv();
  });

  afterAll(() => {
    process.env = SAVED_ENV;
  });

  test("loads the optional reviewer username and scrypt password hash", () => {
    process.env.SSH_MCP_REVIEWER_USERNAME = "openai-reviewer";
    process.env.SSH_MCP_REVIEWER_PASSWORD_HASH = "scrypt$16384$8$1$example-salt$example-key";

    expect(loadRemoteConfig()).toEqual(
      expect.objectContaining({
        reviewerUsername: "openai-reviewer",
        reviewerPasswordHash: "scrypt$16384$8$1$example-salt$example-key",
      }),
    );
  });

  test("enables the remote control plane with the ssh-mcp env name", () => {
    process.env.SSH_MCP_REMOTE_AGENT_CONTROL_PLANE = "true";

    expect(loadRemoteConfig().enabled).toBe(true);
  });

  test("keeps the legacy remote control plane env name as a fallback", () => {
    process.env.SSHAUTOMATOR_REMOTE_AGENT_CONTROL_PLANE = "true";

    expect(loadRemoteConfig().enabled).toBe(true);
  });

  test("prefers the ssh-mcp env name when both names are present", () => {
    process.env.SSH_MCP_REMOTE_AGENT_CONTROL_PLANE = "false";
    process.env.SSHAUTOMATOR_REMOTE_AGENT_CONTROL_PLANE = "true";

    expect(loadRemoteConfig().enabled).toBe(false);
  });

  test("normalizes URLs, list env vars, and invalid integer fallbacks", () => {
    process.env.PUBLIC_BASE_URL = "https://remote.example/";
    process.env.AUTH_ALLOWED_GITHUB_LOGINS = "alice,bob\ncarol";
    process.env.AUTH_ALLOWED_GITHUB_IDS = " 1,\n2 ";
    process.env.ACCESS_TOKEN_TTL_SECONDS = "not-a-number";

    expect(loadRemoteConfig()).toEqual(
      expect.objectContaining({
        publicBaseUrl: "https://remote.example",
        mcpResourceUrl: "https://remote.example/mcp",
        githubCallbackUrl: "https://remote.example/oauth/callback/github",
        allowedGitHubLogins: ["alice", "bob", "carol"],
        allowedGitHubIds: ["1", "2"],
        accessTokenTtlSeconds: 900,
      }),
    );
  });

  test.each([
    ["https://remote.example///", "https://remote.example"],
    ["https://remote.example", "https://remote.example"],
    ["/", ""],
  ])("removes only trailing URL slashes in %s", (input, expected) => {
    process.env.PUBLIC_BASE_URL = input;
    expect(loadRemoteConfig().publicBaseUrl).toBe(expected);
  });

  test("parses explicit numeric limits and resource URL overrides", () => {
    process.env.MCP_RESOURCE_URL = "https://mcp.example/resource";
    process.env.ACCESS_TOKEN_TTL_SECONDS = "1200";

    expect(loadRemoteConfig()).toEqual(
      expect.objectContaining({
        mcpResourceUrl: "https://mcp.example/resource",
        accessTokenTtlSeconds: 1200,
      }),
    );
  });
  test("uses bounded WebSocket lifecycle defaults", () => {
    expect(loadRemoteConfig()).toEqual(
      expect.objectContaining({
        agentHelloTimeoutMs: 10_000,
        agentHeartbeatIntervalMs: 30_000,
        agentIdleTimeoutMs: 90_000,
        maxAgentConnections: 1_000,
        maxAgentConnectionsPerAgent: 2,
      }),
    );
  });

  test("parses bounded WebSocket lifecycle overrides and rejects unsafe values", () => {
    process.env.AGENT_WS_HELLO_TIMEOUT_MS = "5000";
    process.env.AGENT_WS_HEARTBEAT_INTERVAL_MS = "15000";
    process.env.AGENT_WS_IDLE_TIMEOUT_MS = "45000";
    process.env.AGENT_WS_MAX_CONNECTIONS = "64";
    process.env.AGENT_WS_MAX_CONNECTIONS_PER_AGENT = "3";

    expect(loadRemoteConfig()).toEqual(
      expect.objectContaining({
        agentHelloTimeoutMs: 5000,
        agentHeartbeatIntervalMs: 15000,
        agentIdleTimeoutMs: 45000,
        maxAgentConnections: 64,
        maxAgentConnectionsPerAgent: 3,
      }),
    );

    process.env.AGENT_WS_HELLO_TIMEOUT_MS = "0";
    process.env.AGENT_WS_HEARTBEAT_INTERVAL_MS = "999999999";
    process.env.AGENT_WS_IDLE_TIMEOUT_MS = "-1";
    process.env.AGENT_WS_MAX_CONNECTIONS = "0";
    process.env.AGENT_WS_MAX_CONNECTIONS_PER_AGENT = "100";

    expect(loadRemoteConfig()).toEqual(
      expect.objectContaining({
        agentHelloTimeoutMs: 10_000,
        agentHeartbeatIntervalMs: 30_000,
        agentIdleTimeoutMs: 90_000,
        maxAgentConnections: 1_000,
        maxAgentConnectionsPerAgent: 2,
      }),
    );
  });
  test("keeps idle timeout at least two heartbeat intervals", () => {
    process.env.AGENT_WS_HEARTBEAT_INTERVAL_MS = "300000";
    process.env.AGENT_WS_IDLE_TIMEOUT_MS = "2000";

    expect(loadRemoteConfig()).toEqual(
      expect.objectContaining({
        agentHeartbeatIntervalMs: 300_000,
        agentIdleTimeoutMs: 600_000,
      }),
    );
  });
});
