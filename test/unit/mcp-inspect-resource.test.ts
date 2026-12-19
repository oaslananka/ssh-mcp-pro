import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { issueAccessToken, loadJwtKeyPair, nowIso } from "../../src/remote/crypto.js";
import { OAuthClientValidator } from "../../src/remote/oauth-client-validator.js";
import {
  claudeSandboxDomain,
  inspectResourceUrl,
  isClaudeClient,
  isKnownMcpResource,
  narrowScopesForProfile,
  profileForResource,
} from "../../src/remote/mcp-resource.js";
import { REMOTE_SCOPES, type RemoteConfig, type RemoteScope } from "../../src/remote/types.js";
import {
  captureResponse,
  jsonRequest,
  request,
  testConfig,
} from "../helpers/web-dashboard-fixture.js";

const INSPECTION_TOOLS = ["get_system_status", "list_agents", "list_hosts"];

type Captured = ReturnType<typeof captureResponse>;

function post(url: string, body: Record<string, unknown>, token?: string): IncomingMessage {
  return jsonRequest("POST", url, body, token ? { authorization: `Bearer ${token}` } : {});
}

function get(url: string): IncomingMessage {
  return request("GET", url);
}

async function withPlane(
  run: (ctx: {
    config: RemoteConfig;
    plane: RemoteControlPlane;
    tokenFor(scopes: readonly RemoteScope[], resource?: string): Promise<string>;
    handle(req: IncomingMessage, pathname: string): Promise<Captured>;
    rpc(pathname: string, body: Record<string, unknown>, token?: string): Promise<Captured>;
    fetchGet(pathname: string): Promise<Captured>;
  }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-inspect-"));
  const config = testConfig(dir);
  const plane = new RemoteControlPlane(config);
  await plane.initialize();
  try {
    const harness = plane as unknown as {
      oauth: { upsertGitHubUser(user: { id: string; login: string }): unknown };
    };
    harness.oauth.upsertGitHubUser({ id: "1", login: "tester" });
    const keys = await loadJwtKeyPair(config.jwtSigningKeyPath);
    const handle = async (req: IncomingMessage, pathname: string): Promise<Captured> => {
      const res = captureResponse();
      await plane.handleHttp(req, res as unknown as ServerResponse, pathname);
      return res;
    };
    await run({
      config,
      plane,
      tokenFor: async (scopes, resource) =>
        (
          await issueAccessToken(
            config,
            keys,
            { id: "github:1", githubId: "1", githubLogin: "tester" },
            [...scopes],
            undefined,
            resource,
          )
        ).token,
      handle,
      rpc: (pathname, body, token) => handle(post(pathname, body, token), pathname),
      fetchGet: (pathname) => handle(get(pathname), pathname),
    });
  } finally {
    plane.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function toolNames(res: Captured): string[] {
  const parsed = JSON.parse(res.body) as { result?: { tools?: Array<{ name: string }> } };
  return (parsed.result?.tools ?? []).map((tool) => tool.name).sort();
}

describe("read-only inspection MCP resource", () => {
  test("derives and classifies the two resource URLs", () => {
    const config = { mcpResourceUrl: "https://example.com/mcp" };
    expect(inspectResourceUrl(config)).toBe("https://example.com/mcp/inspect");
    expect(isKnownMcpResource(config, "https://example.com/mcp")).toBe(true);
    expect(isKnownMcpResource(config, "https://example.com/mcp/inspect")).toBe(true);
    expect(isKnownMcpResource(config, "https://example.com/other")).toBe(false);
    expect(profileForResource(config, "https://example.com/mcp/inspect")).toBe("inspect");
    expect(profileForResource(config, "https://example.com/mcp")).toBe("full");
  });

  test("never keeps a scope beyond read-only inspection", () => {
    expect(narrowScopesForProfile([...REMOTE_SCOPES], "inspect").sort()).toEqual([
      "agents:read",
      "hosts:read",
      "status:read",
    ]);
    expect(narrowScopesForProfile(["shell:exec", "sudo:exec"], "inspect")).toEqual([]);
    expect(narrowScopesForProfile(["shell:exec"], "full")).toEqual(["shell:exec"]);
  });

  test("derives the Claude sandbox host from the server URL", () => {
    // Example published in Claude's MCP Apps documentation.
    expect(claudeSandboxDomain("https://example.com/mcp")).toBe(
      "c3d80a4ed901ee05b21755a88273b4a4.claudemcpcontent.com",
    );
    expect(isClaudeClient("abc", ["https://claude.ai/api/mcp/auth_callback"])).toBe(true);
    expect(isClaudeClient("https://claude.ai/oauth/client", [])).toBe(true);
    expect(isClaudeClient("abc", ["https://chatgpt.com/connector_platform_oauth_redirect"])).toBe(
      false,
    );
  });

  test("challenges with its own protected-resource metadata", async () => {
    await withPlane(async ({ config, rpc }) => {
      const res = await rpc("/mcp/inspect", { jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect(res.statusCode).toBe(401);
      expect(res.getHeader("www-authenticate")).toBe(
        `Bearer resource_metadata="${config.publicBaseUrl}/.well-known/oauth-protected-resource/mcp/inspect"`,
      );
    });
  });

  test("publishes inspection-only protected-resource metadata", async () => {
    await withPlane(async ({ config, fetchGet }) => {
      const res = await fetchGet("/.well-known/oauth-protected-resource/mcp/inspect");
      expect(res.statusCode).toBe(200);
      const metadata = JSON.parse(res.body) as Record<string, unknown>;
      expect(metadata.resource).toBe(`${config.publicBaseUrl}/mcp/inspect`);
      expect(metadata.scopes_supported).toEqual(["hosts:read", "agents:read", "status:read"]);
      const full = JSON.parse(
        (await fetchGet("/.well-known/oauth-protected-resource")).body,
      ) as Record<string, unknown>;
      expect(full.resource).toBe(config.mcpResourceUrl);
    });
  });

  test("lists only inspection tools even for a token with every scope", async () => {
    await withPlane(async ({ tokenFor, rpc }) => {
      const token = await tokenFor([...REMOTE_SCOPES]);
      const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
      const inspect = await rpc("/mcp/inspect", list, token);
      expect(inspect.statusCode).toBe(200);
      expect(toolNames(inspect)).toEqual(INSPECTION_TOOLS);
      const full = await rpc("/mcp", list, token);
      expect(toolNames(full).length).toBeGreaterThan(INSPECTION_TOOLS.length);
    });
  });

  test("refuses a call to a tool outside inspection without offering an upgrade", async () => {
    await withPlane(async ({ tokenFor, rpc }) => {
      const token = await tokenFor([...REMOTE_SCOPES]);
      const call = {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "run_shell", arguments: { agent_id_or_alias: "x", command: "id" } },
      };
      const res = await rpc("/mcp/inspect", call, token);
      expect(res.body).not.toContain("insufficient_scope");
      expect(res.body).not.toContain("shell:exec");
      expect(res.body).not.toContain("www_authenticate");
      expect(JSON.parse(res.body)).toMatchObject({ result: { isError: true } });
    });
  });

  test("keeps an inspection token away from the full endpoint", async () => {
    await withPlane(async ({ config, tokenFor, rpc }) => {
      const token = await tokenFor(
        ["hosts:read", "agents:read", "status:read"],
        inspectResourceUrl(config),
      );
      const list = { jsonrpc: "2.0", id: 4, method: "tools/list" };
      const full = await rpc("/mcp", list, token);
      expect(full.statusCode).toBe(401);
      const inspect = await rpc("/mcp/inspect", list, token);
      expect(inspect.statusCode).toBe(200);
      expect(toolNames(inspect)).toEqual(INSPECTION_TOOLS);
    });
  });
  test("authorizes the inspection resource and rejects any other resource", async () => {
    await withPlane(async ({ config, plane, tokenFor }) => {
      const store = (plane as unknown as { store: RemoteControlPlane["store"] }).store;
      store.insertClient({
        id: "row_inspect",
        clientId: "cli_inspect",
        clientName: "Inspect Client",
        redirectUris: ["http://localhost/callback"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: nowIso(),
      });
      const validator = new OAuthClientValidator(config, store, () => {});
      const authorize = (resource: string) =>
        validator.validateAuthorizeParams(
          "cli_inspect",
          "http://localhost/callback",
          "code",
          "challenge",
          "S256",
          resource,
          "hosts:read",
        );
      expect(() => authorize(config.mcpResourceUrl)).not.toThrow();
      expect(() => authorize(inspectResourceUrl(config))).not.toThrow();
      expect(() => authorize(`${config.publicBaseUrl}/mcp/other`)).toThrow(
        expect.objectContaining({ code: "INVALID_TOKEN" }),
      );
      await expect(tokenFor(["hosts:read"], `${config.publicBaseUrl}/mcp/other`)).rejects.toThrow(
        "Unknown MCP resource",
      );
    });
  });
});
