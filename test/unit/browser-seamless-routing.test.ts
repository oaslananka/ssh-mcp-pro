import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createWorkspace } from "../../apps/browser-direct/workspace.js";
import {
  PERMISSIONS_SCHEMA_VERSION,
  permissionScopeKey,
} from "../../apps/browser-direct/permissions.js";
import { browserUrlAllowed } from "../../src/remote/browser-origins.js";
import { resolveLinkedPairedBrowserForComputer } from "../../src/remote/browser-profiles.js";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { hashSecret, nowIso, randomToken } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import type { RemoteAgentRecord, RemotePrincipal } from "../../src/remote/types.js";
import { captureResponse, jsonRequest, testConfig } from "../helpers/web-dashboard-fixture.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makePlane() {
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-seamless-"));
  dirs.push(dir);
  return { dir, config: testConfig(dir), cp: new RemoteControlPlane(testConfig(dir)) };
}

function makeAgent(
  id: string,
  userId: string,
  alias: string,
  withBrowser = false,
): RemoteAgentRecord {
  const now = nowIso();
  const policy = createAgentPolicy("read-only");
  if (withBrowser) {
    policy.capabilities["browser.read"] = true;
    policy.capabilities["browser.control"] = true;
  }
  return {
    id,
    userId,
    alias,
    status: "online",
    profile: "read-only",
    policy,
    policyVersion: 1,
    createdAt: now,
    updatedAt: now,
  };
}

describe("seamless open-tab access, linked routing, and enrollment auto-share", () => {
  test("read-only connections with Full access list open HTTPS tabs in read mode and reject mutations", async () => {
    const origin = "https://example.test";
    const scopeKey = permissionScopeKey({ connection_id: "con_read" });
    const local = {
      permissionsVersion: PERMISSIONS_SCHEMA_VERSION,
      fullAccess: true,
      paused: false,
      appPermissions: {
        [scopeKey]: {
          connectionId: "con_read",
          userId: "",
          clientName: "Reader AI",
          mode: "selected",
          sites: [origin],
          excludedSites: [],
          updatedAt: Date.now(),
        },
      },
      legacySites: [],
    };
    const candidate = { id: 42, url: origin, status: "complete", title: "Docs", incognito: false };
    const api = {
      storage: {
        local: { get: async () => local },
        session: { get: async () => ({}), set: async () => {} },
      },
      permissions: { contains: vi.fn(async () => true) },
      tabs: {
        query: vi.fn(async () => [candidate]),
        get: vi.fn(async () => candidate),
        update: vi.fn(),
        create: vi.fn(),
      },
      scripting: {
        executeScript: vi.fn(async ({ target, func, args }) => {
          if (target.frameIds) return [{ documentId: "doc1", result: origin }];
          return [{ documentId: "doc1", result: func(...args) }];
        }),
      },
    };
    const page = {
      detectSensitivePageState: () => ({ sensitiveVisible: false }),
      extractPageSnapshot: (token: string) => ({
        documentToken: token,
        origin,
        text: "Open tab text",
      }),
    };
    const workspace = createWorkspace(api, page, browserUrlAllowed);
    const readOnlyPolicy = {
      capabilities: { "browser.read": true, "browser.control": false },
      allowBrowserOrigins: ["shared-tabs"],
    };
    const deadline = new Date(Date.now() + 60_000).toISOString();

    const listed = await workspace.execute(
      {
        tool: "browser_list_tabs",
        capability: "browser.read",
        connection_id: "con_read",
        grant_revision: 1,
        args: {},
        deadline,
      },
      readOnlyPolicy,
    );
    expect(listed.tabs).toEqual([expect.objectContaining({ tab_id: 42, origin, mode: "read" })]);

    const read = await workspace.execute(
      {
        tool: "browser_read_page",
        capability: "browser.read",
        connection_id: "con_read",
        grant_revision: 1,
        args: { tab_id: 42 },
        deadline,
      },
      readOnlyPolicy,
    );
    expect(read.text).toBe("Open tab text");

    await expect(
      workspace.execute(
        {
          tool: "browser_activate_tab",
          capability: "browser.control",
          connection_id: "con_read",
          grant_revision: 1,
          args: { tab_id: 42 },
          deadline,
        },
        readOnlyPolicy,
      ),
    ).rejects.toThrow("Not permitted");
    expect(api.tabs.update).not.toHaveBeenCalled();
  });

  test("resolves computer browser calls to an authorized online linked paired browser", async () => {
    const { cp } = makePlane();
    await cp.initialize();
    try {
      const now = nowIso();
      const owner = "github:7";
      cp.store.upsertUser({ internalId: owner, id: "7", login: "owner", now });
      cp.store.insertClient({
        id: "row_1",
        clientId: "cli_1",
        clientName: "ChatGPT",
        redirectUris: ["https://example.test/cb"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      const conId = cp.store.createOAuthConnection(owner, "cli_1", now);
      const pc = makeAgent("agt_pc_1", owner, "amd2700x", false);
      const chromeA = makeAgent(
        "agt_browser_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        owner,
        "Chrome A",
        true,
      );
      const chromeB = makeAgent(
        "agt_browser_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        owner,
        "Chrome B",
        true,
      );
      cp.store.insertAgent(pc);
      cp.store.insertAgent(chromeA);
      cp.store.insertAgent(chromeB);
      cp.store.browserProfiles.save(chromeA.id, { computerId: pc.id, family: "Chrome" });
      cp.store.browserProfiles.save(chromeB.id, { computerId: pc.id, family: "Chrome" });

      const principal = { userId: owner, connectionId: conId } as RemotePrincipal;
      const online = new Set([pc.id, chromeA.id, chromeB.id]);
      const granted = new Set([pc.id]);
      const resolve = () =>
        resolveLinkedPairedBrowserForComputer(
          cp.store,
          principal,
          pc,
          (agent) => granted.has(agent.id),
          (id) => online.has(id),
        );

      // Ungranted paired browsers never hijack computer calls.
      expect(resolve()).toBeUndefined();

      // Single online granted linked paired browser resolves unambiguously.
      granted.add(chromeA.id);
      expect(resolve()?.id).toBe(chromeA.id);

      // Two online granted linked browsers without preference fail with 409.
      granted.add(chromeB.id);
      expect(() => resolve()).toThrow(/Multiple paired browsers/u);

      // Setting a preferred default disambiguates cleanly.
      cp.store.browserProfiles.prefer(conId, pc.id, "Chrome", chromeB.id);
      expect(resolve()?.id).toBe(chromeB.id);
    } finally {
      cp.close();
    }
  });

  test("device enrollment auto-shares with active non-profile AI connections when opted in", async () => {
    const { cp, config } = makePlane();
    await cp.initialize();
    try {
      const now = nowIso();
      const owner = "github:9";
      cp.store.upsertUser({ internalId: owner, id: "9", login: "owner", now });
      const session = randomToken(32);
      cp.store.createDashboardSession(
        hashSecret(session),
        owner,
        new Date(Date.now() + 60_000).toISOString(),
        now,
      );
      cp.store.insertClient({
        id: "row_a",
        clientId: "cli_a",
        clientName: "Claude",
        redirectUris: ["https://claude.ai/cb"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      cp.store.insertClient({
        id: "row_b",
        clientId: "cli_b",
        clientName: "ChatGPT",
        redirectUris: ["https://chatgpt.com/cb"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      const directCon = cp.store.createOAuthConnection(owner, "cli_a", now);
      const profile = cp.store.oauthProfiles.createProfile(owner, "Team Profile", [], false, now);
      const profiledCon = cp.store.createOAuthConnection(owner, "cli_b", now);
      cp.store.oauthProfiles.assignConnectionProfile(owner, profiledCon, profile.id, now);

      const res = captureResponse();
      await cp.handleHttp(
        jsonRequest(
          "POST",
          "/api/dashboard/devices/enroll",
          { alias: "workstation", requested_profile: "read-only", share_active_connections: true },
          {
            cookie: `ssh_mcp_web_session=${session}`,
            origin: config.publicBaseUrl,
            "x-ssh-mcp-dashboard": "1",
            "sec-fetch-site": "same-origin",
          },
        ),
        res,
        "/api/dashboard/devices/enroll",
      );
      expect(res.statusCode).toBe(201);
      const { agent_id: newAgentId } = JSON.parse(res.body) as { agent_id: string };
      expect(cp.store.isDeviceGranted(owner, directCon, newAgentId)).toBe(true);
      expect(cp.store.isDeviceGranted(owner, profiledCon, newAgentId)).toBe(false);
    } finally {
      cp.close();
    }
  });
});
