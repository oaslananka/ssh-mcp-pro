import Ajv from "ajv/dist/2020.js";
import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { issueAccessToken, loadJwtKeyPair, nowIso } from "../../src/remote/crypto.js";
import {
  DIRECTORY_SCOPES,
  directoryResourceUrl,
  inspectResourceUrl,
  narrowScopesForProfile,
  profileForResource,
} from "../../src/remote/mcp-resource.js";
import { consentPermissions } from "../../src/remote/oauth-access-options.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import {
  REMOTE_SCOPES,
  REVIEWER_DEMO_USER_ID,
  type RemoteConfig,
  type RemoteScope,
} from "../../src/remote/types.js";
import {
  captureResponse,
  jsonRequest,
  request,
  testConfig,
} from "../helpers/web-dashboard-fixture.js";

const READ_TOOLS = [
  "find_files",
  "get_device_setup_link",
  "get_device_status",
  "get_file_info",
  "list_devices",
  "list_folder",
  "read_file",
  "read_logs",
  "search_file_contents",
];
const ALL_TOOLS = [
  ...READ_TOOLS,
  "copy_file",
  "create_folder",
  "delete_file_or_folder",
  "edit_file",
  "move_file_or_folder",
  "preview_file_edit",
  "restart_service",
  "write_file",
].sort();
const READ_SCOPES: RemoteScope[] = [
  "hosts:read",
  "agents:read",
  "status:read",
  "logs:read",
  "files:read",
];

interface ToolDescriptor {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

type Dispatch = (
  principal: unknown,
  agent: unknown,
  tool: string,
  capability: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

let dir: string;
let config: RemoteConfig;
let plane: RemoteControlPlane;
let dispatched: ReturnType<typeof vi.fn<Dispatch>>;

async function tokenFor(scopes: readonly RemoteScope[], resource?: string): Promise<string> {
  const keys = await loadJwtKeyPair(config.jwtSigningKeyPath);
  const user = { id: "github:1", githubId: "1", githubLogin: "tester" };
  return (await issueAccessToken(config, keys, user, [...scopes], undefined, resource)).token;
}

async function rpc(
  pathname: string,
  token: string | undefined,
  method: string,
  params?: Record<string, unknown>,
) {
  const res = captureResponse();
  const req = jsonRequest(
    "POST",
    pathname,
    { jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) },
    token ? { authorization: `Bearer ${token}` } : {},
  );
  await plane.handleHttp(req, res as unknown as ServerResponse, pathname);
  return res;
}

async function tools(token: string, pathname = "/mcp/devices"): Promise<ToolDescriptor[]> {
  const res = await rpc(pathname, token, "tools/list");
  return (JSON.parse(res.body) as { result: { tools: ToolDescriptor[] } }).result.tools;
}

async function call(token: string, name: string, args: Record<string, unknown>) {
  const res = await rpc("/mcp/devices", token, "tools/call", { name, arguments: args });
  return JSON.parse(res.body) as {
    result?: { isError?: boolean; structuredContent: Record<string, unknown>; _meta?: unknown };
    error?: { code: number; message: string };
  };
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "ssh-mcp-directory-"));
  config = testConfig(dir);
  plane = new RemoteControlPlane(config);
  await plane.initialize();
  const internals = plane as unknown as {
    oauth: { upsertGitHubUser(user: { id: string; login: string }): unknown };
    agentOperations: { dispatchAction: Dispatch };
  };
  internals.oauth.upsertGitHubUser({ id: "1", login: "tester" });
  const now = nowIso();
  const policy = createAgentPolicy("operations");
  for (const [id, alias] of [
    ["agt_web", "web-server"],
    ["agt_browser_1", "chrome-profile"],
  ] as const) {
    plane.store.insertAgent({
      id,
      userId: "github:1",
      alias,
      status: "online",
      profile: "operations",
      policy: { ...policy, capabilities: { ...policy.capabilities, "files.write": true } },
      policyVersion: 1,
      hostMetadata: { hostname: alias, os: "Ubuntu", arch: "x64", platform: "linux" },
      createdAt: now,
      updatedAt: now,
    });
  }
  dispatched = vi.fn<Dispatch>(async () => ({
    status: "ok",
    exit_code: 0,
    stdout: "done",
    stderr: "",
    started_at: now,
    finished_at: now,
    truncated: false,
  }));
  internals.agentOperations.dispatchAction = dispatched;
});

afterEach(() => {
  plane.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("directory-facing MCP resource", () => {
  test("publishes its own metadata, scopes and challenge", async () => {
    const wellKnown = "/.well-known/oauth-protected-resource/mcp/devices";
    const res = captureResponse();
    await plane.handleHttp(request("GET", wellKnown), res as unknown as ServerResponse, wellKnown);
    expect(JSON.parse(res.body)).toMatchObject({
      resource: `${config.publicBaseUrl}/mcp/devices`,
      scopes_supported: [...DIRECTORY_SCOPES],
    });
    const challenge = await rpc("/mcp/devices", undefined, "tools/list");
    expect(challenge.statusCode).toBe(401);
    expect(challenge.getHeader("www-authenticate")).toBe(
      `Bearer resource_metadata="${config.publicBaseUrl}${wellKnown}"`,
    );
    expect(profileForResource(config, directoryResourceUrl(config))).toBe("directory");
    expect(narrowScopesForProfile([...REMOTE_SCOPES], "directory").sort()).toEqual(
      [...DIRECTORY_SCOPES].sort(),
    );
  });

  test("lists only single-operation device tools, even for a token with every scope", async () => {
    const listed = await tools(await tokenFor(REMOTE_SCOPES));
    expect(listed.map((tool) => tool.name).sort()).toEqual(ALL_TOOLS);
    for (const tool of listed) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.name.length).toBeLessThanOrEqual(64);
      expect(Object.keys(tool.inputSchema.properties as object)).not.toContain("operation");
      expect(Object.keys(tool.inputSchema.properties as object)).not.toContain("dry_run");
      expect(tool.annotations).toMatchObject({
        readOnlyHint: expect.any(Boolean) as boolean,
        destructiveHint: expect.any(Boolean) as boolean,
        openWorldHint: false,
      });
      expect(tool).not.toHaveProperty("capability");
    }
    const hints = (hint: string) =>
      listed.filter((tool) => tool.annotations[hint] === true).map((tool) => tool.name);
    expect(hints("readOnlyHint").sort()).toEqual([...READ_TOOLS, "preview_file_edit"].sort());
    expect(hints("destructiveHint").sort()).toEqual([
      "delete_file_or_folder",
      "edit_file",
      "move_file_or_folder",
      "restart_service",
      "write_file",
    ]);
  });

  test("shows a view-only connection no tool that changes something", async () => {
    const token = await tokenFor(READ_SCOPES, directoryResourceUrl(config));
    expect((await tools(token)).map((tool) => tool.name).sort()).toEqual(READ_TOOLS);
    const refused = await call(token, "write_file", {
      device: "web-server",
      path: "/srv/a",
      content: "x",
    });
    expect(refused.result?.isError).toBe(true);
    expect(JSON.stringify(refused.result?._meta)).toContain("oauth-protected-resource/mcp/devices");
    expect(dispatched).not.toHaveBeenCalled();
  });

  test("keeps directory tokens on the directory resource", async () => {
    const token = await tokenFor(DIRECTORY_SCOPES, directoryResourceUrl(config));
    expect((await rpc("/mcp/devices", token, "tools/list")).statusCode).toBe(200);
    expect((await rpc("/mcp", token, "tools/list")).statusCode).toBe(401);
    expect((await rpc("/mcp/inspect", token, "tools/list")).statusCode).toBe(401);
    const inspect = await tokenFor(["agents:read"], inspectResourceUrl(config));
    expect((await rpc("/mcp/devices", inspect, "tools/list")).statusCode).toBe(401);
  });

  test.each(["run_shell", "file_manage", "list_agents", "desktop_click", "constructor"])(
    "does not know %s",
    async (name) => {
      const answer = await call(await tokenFor(REMOTE_SCOPES), name, { device: "web-server" });
      expect(answer.error).toMatchObject({ code: -32602, message: "Unknown tool" });
      expect(dispatched).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["get_file_info", { path: "/a" }, "file_inspect", { path: "/a", operation: "stat" }],
    ["list_folder", { path: "/a" }, "file_inspect", { path: "/a", operation: "list" }],
    ["create_folder", { path: "/a" }, "file_manage", { path: "/a", operation: "mkdir" }],
    [
      "copy_file",
      { path: "/a", destination_path: "/b" },
      "file_manage",
      { path: "/a", destination_path: "/b", operation: "copy", overwrite: false },
    ],
    ["delete_file_or_folder", { path: "/a" }, "file_manage", { path: "/a", operation: "remove" }],
    [
      "preview_file_edit",
      { path: "/a", old_text: "x", new_text: "y" },
      "file_replace",
      { path: "/a", old_text: "x", new_text: "y", dry_run: true },
    ],
    ["restart_service", { service: "nginx" }, "restart_service", { service: "nginx" }],
  ])("%s runs exactly one operation", async (name, args, source, expected) => {
    // The caller cannot pick another operation or smuggle in extra arguments.
    const answer = await call(await tokenFor(DIRECTORY_SCOPES), name, {
      device: "web-server",
      ...args,
      operation: "remove",
      dry_run: false,
      command: "id",
      agent_id_or_alias: "other",
      ...(name === "copy_file" ? { overwrite: true } : {}),
    });
    expect(answer.result?.isError).toBeUndefined();
    expect(answer.result?.structuredContent).toEqual({
      action: { status: "ok", exit_code: 0, stdout: "done", stderr: "", truncated: false },
    });
    expect(dispatched).toHaveBeenCalledTimes(1);
    const [, , tool, , sent] = dispatched.mock.calls[0]!;
    expect(tool).toBe(source);
    expect(sent).toEqual({ agent_id_or_alias: "web-server", ...expected });
  });

  test("names a missing argument instead of dispatching", async () => {
    const answer = await call(await tokenFor(DIRECTORY_SCOPES), "edit_file", {
      device: "web-server",
      path: "/a",
      old_text: "x",
      new_text: "y",
    });
    expect(JSON.stringify(answer.result)).toContain("Missing required argument: expected_sha256");
    expect(dispatched).not.toHaveBeenCalled();
  });

  test("lists computers without internal fields and links to device setup", async () => {
    const token = await tokenFor(DIRECTORY_SCOPES);
    const { devices } = (await call(token, "list_devices", {})).result!.structuredContent as {
      devices: Array<Record<string, unknown>>;
    };
    expect(devices).toEqual([
      {
        name: "web-server",
        access: "operations",
        status: expect.any(String) as string,
        host_metadata: { hostname: "web-server", os: "Ubuntu", arch: "x64", platform: "linux" },
      },
    ]);
    expect(
      (await call(token, "get_device_setup_link", {})).result!.structuredContent,
    ).toMatchObject({ url: `${config.publicBaseUrl}/dashboard?setup=device` });
  });

  test("says where a device refusal can be changed", async () => {
    const agent = plane.store.getAgentByAlias("github:1", "web-server")!;
    plane.store.updateAgent({ ...agent, policy: createAgentPolicy("read-only") });
    const answer = await call(await tokenFor(DIRECTORY_SCOPES), "restart_service", {
      device: "web-server",
      service: "nginx",
    });
    expect(answer.result?.isError).toBe(true);
    expect(JSON.stringify(answer.result)).toContain(`${config.publicBaseUrl}/dashboard`);
    expect(JSON.stringify(answer.result)).not.toContain("insufficient_scope");
  });

  test("refreshes the device view through the tool this resource offers", async () => {
    const token = await tokenFor(DIRECTORY_SCOPES);
    const read = async (pathname: string) =>
      (await rpc(pathname, token, "resources/read", { uri: await uri() })).body;
    const uri = async () => {
      const listed = JSON.parse((await rpc("/mcp", token, "resources/list")).body) as {
        result: { resources: Array<{ uri: string }> };
      };
      return listed.result.resources[0]!.uri;
    };
    expect(await read("/mcp/devices")).toContain("list_devices");
    expect(await read("/mcp")).toContain("list_agents");
    expect(await read("/mcp")).not.toContain("__DEVICE_LIST_TOOL__");
  });

  test("offers the review account the same list with synthetic results only", async () => {
    vi.spyOn(
      (plane as unknown as { oauth: { isReviewerEnabled(): boolean } }).oauth,
      "isReviewerEnabled",
    ).mockReturnValue(true);
    const principal = {
      userId: REVIEWER_DEMO_USER_ID,
      provider: "demo",
      scopes: ["hosts:read", "agents:read", "status:read"],
      capabilities: ["hosts.read", "agents.read", "system.read"],
      audience: config.mcpResourceUrl,
    };
    const handler = (plane as unknown as { mcpHandler: { authenticate: unknown } }).mcpHandler;
    handler.authenticate = async () => principal;
    const listed = await tools("review");
    expect(listed.map((tool) => tool.name).sort()).toEqual(ALL_TOOLS);
    const ajv = new Ajv({ strict: false });
    const sample: Record<string, unknown> = {
      device: "reviewer-linux-online",
      path: "/demo/report.txt",
      destination_path: "/demo/copy.txt",
      name_pattern: "*.txt",
      query: "sample",
      old_text: "ready",
      new_text: "never-echo-input",
      content: "never-echo-input",
      expected_sha256: "0".repeat(64),
      service: "sample-api",
      unit_or_file: "sample-api",
    };
    for (const tool of listed) {
      const args = Object.fromEntries(
        ((tool.inputSchema.required as string[] | undefined) ?? []).map((key) => [
          key,
          sample[key],
        ]),
      );
      expect(ajv.validate(tool.inputSchema, args), tool.name).toBe(true);
      const { result } = await call("review", tool.name, args);
      expect(result?.isError, tool.name).toBeUndefined();
      expect(result?.structuredContent, tool.name).toMatchObject({
        sample_data: true,
        source: "synthetic",
      });
      expect(ajv.validate(tool.outputSchema, result?.structuredContent), tool.name).toBe(true);
      expect(JSON.stringify(result)).not.toContain("never-echo-input");
    }
    expect(dispatched).not.toHaveBeenCalled();
  });

  test("describes full access without commands the resource does not offer", () => {
    const html = consentPermissions(
      false,
      DIRECTORY_SCOPES.join(" "),
      READ_SCOPES.join(" "),
      DIRECTORY_SCOPES.join(" "),
    );
    expect(html).toContain("Also change files and restart services");
    expect(html).not.toContain("run commands,");
    expect(html).not.toContain("Browser only");
  });
});
