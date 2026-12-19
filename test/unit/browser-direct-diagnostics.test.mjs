import { afterEach, describe, expect, test, vi } from "vitest";
import {
  collectConnectionDiagnostics,
  evaluateBrowserReadiness,
} from "../../apps/browser-direct/diagnostics.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function mockDashboardFetch({ connections = [], devices = [], authenticated = true } = {}) {
  vi.stubGlobal("fetch", async (url) => {
    if (url.endsWith("/api/dashboard/me")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          authenticated,
          user: { displayName: "Test Owner" },
        }),
      };
    }
    if (url.endsWith("/api/dashboard/ai-clients")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ connections }),
      };
    }
    if (url.endsWith("/api/dashboard/devices")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ devices }),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
}

const pairedDiag = {
  paired: true,
  alias: "Work Chrome",
  agentId: "agt_browser_profile_a",
  wsConnected: true,
  paused: false,
  status: "Connected",
  version: "1.37.1",
};

describe("browser direct connection diagnostics permission matrix", () => {
  test("distinguishes browser:read only from full tab-opening readiness", async () => {
    mockDashboardFetch({
      connections: [
        {
          id: "conn_1",
          status: "active",
          renewableGrants: 1,
          scopes: ["browser:read"],
          deviceIds: ["agt_browser_profile_a"],
        },
      ],
      devices: [
        {
          id: "agt_browser_profile_a",
          status: "online",
          browser: { read: true, control: true },
        },
      ],
    });
    const result = await collectConnectionDiagnostics(async () => pairedDiag);
    expect(result.headline).toBe("Read-only browser access");
    expect(result.headline).not.toBe("Ready");
    expect(result.capabilities).toEqual({ canReadTabs: true, canOpenTabs: false });
    expect(result.nextStep).toContain("browser:control");
  });

  test("rejects browser:control without browser:read because zero browser tools are exposed", async () => {
    mockDashboardFetch({
      connections: [
        {
          id: "conn_1",
          status: "active",
          renewableGrants: 1,
          scopes: ["browser:control"],
          deviceIds: ["agt_browser_profile_a"],
        },
      ],
      devices: [
        {
          id: "agt_browser_profile_a",
          status: "online",
          browser: { read: true, control: true },
        },
      ],
    });
    const result = await collectConnectionDiagnostics(async () => pairedDiag);
    expect(result.headline).toBe("Browser read permission missing");
    expect(result.capabilities).toEqual({ canReadTabs: false, canOpenTabs: false });
  });

  test("does not mark profile A Ready when browser permissions are granted only to profile B", async () => {
    mockDashboardFetch({
      connections: [
        {
          id: "conn_other",
          status: "active",
          renewableGrants: 1,
          scopes: ["browser:read", "browser:control"],
          deviceIds: ["agt_browser_profile_b"],
        },
      ],
      devices: [
        {
          id: "agt_browser_profile_a",
          status: "online",
          browser: { read: true, control: true },
        },
      ],
    });
    const result = await collectConnectionDiagnostics(async () => pairedDiag);
    expect(result.headline).toBe("Profile not shared with AI app");
    expect(result.capabilities).toEqual({ canReadTabs: false, canOpenTabs: false });
  });

  test("reports missing browser permission for hosts:read only connections", async () => {
    mockDashboardFetch({
      connections: [
        {
          id: "conn_hosts",
          status: "active",
          renewableGrants: 1,
          scopes: ["hosts:read", "agents:read", "status:read"],
          deviceIds: ["agt_browser_profile_a"],
        },
      ],
    });
    const result = await collectConnectionDiagnostics(async () => pairedDiag);
    expect(result.headline).toBe("AI browser permission missing");
    expect(result.capabilities).toEqual({ canReadTabs: false, canOpenTabs: false });
  });

  test("marks Ready only when both scopes, profile sharing, and device policy align", async () => {
    mockDashboardFetch({
      connections: [
        {
          id: "conn_full",
          status: "active",
          renewableGrants: 1,
          scopes: ["browser:read", "browser:control"],
          deviceIds: ["agt_browser_profile_a"],
        },
      ],
      devices: [
        {
          id: "agt_browser_profile_a",
          status: "online",
          browser: { read: true, control: true },
        },
      ],
    });
    const result = await collectConnectionDiagnostics(async () => pairedDiag);
    expect(result.headline).toBe("Ready");
    expect(result.capabilities).toEqual({ canReadTabs: true, canOpenTabs: true });
  });

  test("reports Connected, no shareable tabs open when connected with zero eligible tabs", async () => {
    mockDashboardFetch({
      connections: [
        {
          id: "conn_full",
          status: "active",
          renewableGrants: 1,
          scopes: ["browser:read", "browser:control"],
          allDevices: true,
        },
      ],
    });
    const result = await collectConnectionDiagnostics(async () => ({
      ...pairedDiag,
      shareableTabCount: 0,
    }));
    expect(result.headline).toBe("Connected, no shareable tabs open");
    expect(result.nextStep).toContain("https://example.com/");
  });

  test("blocks revoked profile or disabled device browser policy even with broad OAuth scopes", () => {
    const revoked = evaluateBrowserReadiness({
      diag: pairedDiag,
      connections: [
        {
          id: "c1",
          status: "active",
          renewableGrants: 1,
          scopes: ["browser:read", "browser:control"],
          allDevices: true,
        },
      ],
      profileDevice: { id: "agt_browser_profile_a", status: "revoked" },
    });
    expect(revoked.canReadTabs).toBe(false);
    expect(revoked.canOpenTabs).toBe(false);

    const disabled = evaluateBrowserReadiness({
      diag: pairedDiag,
      connections: [
        {
          id: "c1",
          status: "active",
          renewableGrants: 1,
          scopes: ["browser:read", "browser:control"],
          allDevices: true,
        },
      ],
      profileDevice: {
        id: "agt_browser_profile_a",
        status: "online",
        browser: { read: false, control: false },
      },
    });
    expect(disabled.canReadTabs).toBe(false);
    expect(disabled.canOpenTabs).toBe(false);
  });
});
