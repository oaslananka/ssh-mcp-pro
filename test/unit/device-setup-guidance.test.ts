import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { issueAccessToken, loadJwtKeyPair } from "../../src/remote/crypto.js";
import { REMOTE_OUTPUT_SCHEMAS } from "../../src/remote/mcp-tool-output.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import type { RemotePrincipal } from "../../src/remote/types.js";
import { request, testConfig } from "../helpers/web-dashboard-fixture.js";

interface Setup {
  state: string;
  message: string;
  url: string;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function createFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-setup-guidance-"));
  const cp = new RemoteControlPlane(testConfig(dir));
  await cp.initialize();
  cleanups.push(() => {
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const now = new Date().toISOString();
  cp.store.upsertUser({ internalId: "github:1", id: "1", login: "alice", now });
  cp.store.insertClient({
    id: "row_cli",
    clientId: "cli",
    clientName: "ChatGPT",
    redirectUris: ["https://example.test/callback"],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
    createdAt: now,
  });
  const connectionId = cp.store.createOAuthConnection("github:1", "cli", now);
  const keys = await loadJwtKeyPair(cp.config.jwtSigningKeyPath);
  const token = await issueAccessToken(
    cp.config,
    keys,
    { id: "github:1", githubId: "1", githubLogin: "alice" },
    ["agents:read", "hosts:read"],
    { clientId: "cli", connectionId },
  );
  const internal = cp as unknown as {
    authenticate(req: IncomingMessage): Promise<RemotePrincipal>;
    callRemoteTool(
      principal: RemotePrincipal,
      tool: string,
      args: Record<string, unknown>,
    ): Promise<{ agents?: unknown[]; hosts?: unknown[]; setup?: Setup }>;
  };
  const principal = await internal.authenticate(
    request("GET", "/api/agents", { authorization: "Bearer " + token.token }),
  );
  const call = (tool: "list_agents" | "list_hosts") => internal.callRemoteTool(principal, tool, {});
  const addDevice = (id: string, alias: string, status: "offline" | "revoked" = "offline") => {
    const policy = createAgentPolicy("read-only");
    cp.store.insertAgent({
      id,
      alias,
      userId: "github:1",
      status,
      profile: policy.profile,
      policy,
      policyVersion: policy.version,
      createdAt: now,
      updatedAt: now,
    });
  };
  return { cp, connectionId, call, addDevice, now };
}

describe("guidance when an AI connection sees no devices", () => {
  test("tells an account without devices how to add one", async () => {
    const { cp, call } = await createFixture();
    const base = cp.config.publicBaseUrl;
    for (const tool of ["list_agents", "list_hosts"] as const) {
      const result = await call(tool);
      expect(result.setup?.state).toBe("no_devices");
      expect(result.setup?.url).toBe(`${base}/dashboard?setup=device`);
      expect(result.setup?.message).toContain(
        `npx --yes ssh-mcp-pro@latest remote --server ${base}`,
      );
    }
    expect((await call("list_agents")).agents).toEqual([]);
    expect((await call("list_hosts")).hosts).toEqual([]);
  });

  test("treats revoked devices as no devices", async () => {
    const { call, addDevice } = await createFixture();
    addDevice("agt_old", "old-laptop", "revoked");
    expect((await call("list_agents")).setup?.state).toBe("no_devices");
  });

  test("points to sharing without naming devices the connection cannot see", async () => {
    const { cp, call, addDevice } = await createFixture();
    addDevice("agt_hidden", "secret-workstation");
    for (const tool of ["list_agents", "list_hosts"] as const) {
      const result = await call(tool);
      expect(result.setup?.state).toBe("no_shared_devices");
      expect(result.setup?.url).toBe(`${cp.config.publicBaseUrl}/dashboard?setup=check`);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("secret-workstation");
      expect(serialized).not.toContain("agt_hidden");
    }
  });

  test("stays quiet once a device is visible", async () => {
    const { cp, connectionId, call, addDevice, now } = await createFixture();
    addDevice("agt_pc", "workstation");
    cp.store.setOAuthConnectionDevices("github:1", connectionId, ["agt_pc"], now);
    expect((await call("list_agents")).setup).toBeUndefined();
    expect((await call("list_hosts")).setup).toBeUndefined();
  });

  test("declares the guidance in both list output schemas", () => {
    for (const tool of ["list_agents", "list_hosts"] as const) {
      const schema = REMOTE_OUTPUT_SCHEMAS[tool] as { properties: Record<string, unknown> };
      expect(schema.properties).toHaveProperty("setup");
    }
  });
});
