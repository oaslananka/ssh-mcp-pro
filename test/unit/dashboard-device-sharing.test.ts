import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Script, createContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { dashboardDevices } from "../../src/remote/browser-device-list.js";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import type { RemotePrincipal } from "../../src/remote/types.js";
import { DASHBOARD_DEVICE_MANAGEMENT_SCRIPT } from "../../src/remote/web-dashboard-device-management-script.js";
import { testConfig } from "../helpers/web-dashboard-fixture.js";

describe("apps that cannot see a device", () => {
  test("lists only live, editable connections that lack it", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-unshared-"));
    const cp = new RemoteControlPlane(testConfig(dir));
    await cp.initialize();
    try {
      const now = new Date().toISOString();
      const later = new Date(Date.now() + 60_000).toISOString();
      const userId = "github:1";
      cp.store.upsertUser({ internalId: userId, id: "1", login: "alice", now });
      const policy = createAgentPolicy("read-only");
      cp.store.insertAgent({
        id: "agt_pc",
        alias: "PC",
        userId,
        status: "offline",
        profile: policy.profile,
        policy,
        policyVersion: policy.version,
        createdAt: now,
        updatedAt: now,
      });
      const connect = (clientId: string, clientName: string, live: boolean, devices = false) => {
        cp.store.insertClient({
          id: "row_" + clientId,
          clientId,
          clientName,
          redirectUris: ["https://example.test/callback"],
          grantTypes: ["authorization_code", "refresh_token"],
          responseTypes: ["code"],
          tokenEndpointAuthMethod: "none",
          createdAt: now,
        });
        const connectionId = cp.store.createOAuthConnection(userId, clientId, now, devices);
        if (live) {
          cp.store.createRefreshToken({
            connectionId,
            tokenHash: "hash_" + clientId,
            familyId: "family_" + clientId,
            clientId,
            userId,
            resource: cp.config.mcpResourceUrl,
            scope: "agents:read",
            expiresAt: later,
            createdAt: now,
          });
        }
        return connectionId;
      };
      const hidden = connect("cli_hidden", "ChatGPT", true);
      connect("cli_all", "Claude", true, true);
      connect("cli_dead", "Old app", false);
      const [device] = dashboardDevices(
        cp.store,
        { describeAgent: (agent) => ({ ...agent }), isAgentOnline: () => false },
        { userId } as RemotePrincipal,
      );
      expect(device?.unsharedConnections).toEqual([{ id: hidden, name: "ChatGPT" }]);
    } finally {
      cp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sharing a device from its row", () => {
  const response = (body: unknown, status = 200) => Response.json(body, { status });
  const before = [
    { id: "agt_new", alias: "Laptop", unsharedConnections: [{ id: "con_a", name: "ChatGPT" }] },
    { id: "agt_old", alias: "Server", aiConnections: [{ id: "con_a", name: "ChatGPT" }] },
    { id: "agt_gone", alias: "Gone", status: "revoked", aiConnections: [{ id: "con_a" }] },
  ];

  function fixture() {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const context = createContext({
      document: { getElementById: () => null },
      console: { error: vi.fn() },
      devicesList: before,
      devicesLoaded: true,
      devicesError: "",
      deviceNotice: "",
      deviceLoadGeneration: 0,
      activeTab: "devices",
      renderApp: vi.fn(),
      showAddBrowser: vi.fn(),
      fetch,
    });
    new Script(DASHBOARD_DEVICE_MANAGEMENT_SCRIPT).runInContext(context);
    const button = { disabled: false, dataset: { id: "agt_new" } };
    Object.assign(context, { control: button });
    const share = () => new Script("shareDevice(control)").runInContext(context) as Promise<void>;
    return { fetch, context, button, share };
  }

  test("adds the device to the connection without dropping its other devices", async () => {
    const f = fixture();
    f.fetch.mockResolvedValueOnce(response({ devices: before }));
    f.fetch.mockResolvedValueOnce(
      response({ connectionId: "con_a", deviceIds: ["agt_old", "agt_new"] }),
    );
    f.fetch.mockResolvedValueOnce(response({ devices: before }));
    await f.share();
    expect(f.fetch).toHaveBeenNthCalledWith(2, "/api/dashboard/ai-connections/con_a/devices", {
      method: "PUT",
      headers: { "X-SSH-MCP-Dashboard": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ deviceIds: ["agt_old", "agt_new"] }),
    });
    expect(f.context.deviceNotice).toBe("ChatGPT can now see Laptop.");
  });

  test("says so when the server does not confirm the change", async () => {
    const f = fixture();
    f.fetch.mockResolvedValueOnce(response({ devices: before }));
    f.fetch.mockResolvedValueOnce(response({ error: "no" }, 403));
    f.fetch.mockResolvedValueOnce(response({ devices: before }));
    await f.share();
    expect(f.context.deviceNotice).toBe(
      "Could not share Laptop. Check Connected AI Apps and try again.",
    );
  });
});
