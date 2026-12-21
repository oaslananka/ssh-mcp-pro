import { afterEach, describe, expect, test, vi } from "vitest";
import {
  collectConnectionDiagnostics,
  evaluateBrowserReadiness,
} from "../../apps/browser-direct/diagnostics.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const PROFILE_A = "agt_browser_profile_a";
const PROFILE_B = "agt_browser_profile_b";
const pairedDiag = {
  paired: true,
  alias: "Work Chrome",
  agentId: PROFILE_A,
  wsConnected: true,
  paused: false,
  status: "Connected",
  version: "1.37.1",
};

function mockDashboardFetch({ connections = [], devices = [], authenticated = true } = {}) {
  const routes = {
    "/api/dashboard/me": { authenticated, user: { displayName: "Test Owner" } },
    "/api/dashboard/ai-clients": { connections },
    "/api/dashboard/devices": { devices },
  };
  vi.stubGlobal("fetch", async (url) => {
    const key = Object.keys(routes).find((suffix) => url.endsWith(suffix));
    if (!key) throw new Error(`Unexpected URL: ${url}`);
    return { ok: true, status: 200, json: async () => routes[key] };
  });
}

function makeConnection(scopes, deviceIds, extra = {}) {
  return { id: "conn_1", status: "active", renewableGrants: 1, scopes, deviceIds, ...extra };
}

describe("browser direct connection diagnostics permission matrix", () => {
  test.each([
    [
      "browser:read only",
      [makeConnection(["browser:read"], [PROFILE_A])],
      "Read-only browser access",
      { canReadTabs: true, canOpenTabs: false },
    ],
    [
      "browser:control without browser:read",
      [makeConnection(["browser:control"], [PROFILE_A])],
      "Browser read permission missing",
      { canReadTabs: false, canOpenTabs: false },
    ],
    [
      "browser permissions granted only to another profile",
      [makeConnection(["browser:read", "browser:control"], [PROFILE_B])],
      "Profile not shared with AI app",
      { canReadTabs: false, canOpenTabs: false },
    ],
    [
      "hosts:read only",
      [makeConnection(["hosts:read", "agents:read", "status:read"], [PROFILE_A])],
      "AI browser permission missing",
      { canReadTabs: false, canOpenTabs: false },
    ],
    [
      "both scopes + shared profile",
      [makeConnection(["browser:read", "browser:control"], [PROFILE_A])],
      "Ready",
      { canReadTabs: true, canOpenTabs: true },
    ],
  ])("evaluates %s accurately", async (_label, connections, expectedHeadline, expectedCaps) => {
    mockDashboardFetch({
      connections,
      devices: [{ id: PROFILE_A, status: "online", browser: { read: true, control: true } }],
    });
    const result = await collectConnectionDiagnostics(async () => pairedDiag);
    expect(result.headline).toBe(expectedHeadline);
    expect(result.capabilities).toEqual(expectedCaps);
  });

  test("reports Connected, no shareable tabs open when connected with zero eligible tabs", async () => {
    mockDashboardFetch({
      connections: [makeConnection(["browser:read", "browser:control"], [], { allDevices: true })],
    });
    const result = await collectConnectionDiagnostics(async () => ({
      ...pairedDiag,
      shareableTabCount: 0,
    }));
    expect(result.headline).toBe("Connected, no shareable tabs open");
    expect(result.nextStep).toContain("https://example.com/");
  });

  test.each([
    ["revoked profile", { id: PROFILE_A, status: "revoked" }],
    [
      "disabled browser policy",
      { id: PROFILE_A, status: "online", browser: { read: false, control: false } },
    ],
  ])("blocks %s even with broad OAuth scopes", (_label, profileDevice) => {
    const result = evaluateBrowserReadiness({
      diag: pairedDiag,
      connections: [makeConnection(["browser:read", "browser:control"], [], { allDevices: true })],
      profileDevice,
    });
    expect(result.canReadTabs).toBe(false);
    expect(result.canOpenTabs).toBe(false);
  });
});

test("keeps a live browser distinct from a failed dashboard probe", async () => {
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("NetworkError");
  });
  const result = await collectConnectionDiagnostics(async () => pairedDiag);
  expect(result.headline).toBe("Browser connected; permissions not verified");
  expect(result.nextStep).not.toMatch(/VPN/);
  expect(result.capabilities).toEqual({ canReadTabs: false, canOpenTabs: false });
});

test("dashboard probes use the existing session without following redirects", async () => {
  const fetchDashboard = vi.fn(async () => ({ status: 403, ok: false }));
  vi.stubGlobal("fetch", fetchDashboard);
  await collectConnectionDiagnostics(async () => pairedDiag);
  expect(fetchDashboard).toHaveBeenCalledWith(
    "https://ssh-mcp-pro.oaslananka.dev/api/dashboard/me",
    {
      cache: "no-store",
      credentials: "include",
      redirect: "error",
    },
  );
});

test("pinpoints an empty site policy even when the AI app and profile are authorized", async () => {
  mockDashboardFetch({
    connections: [makeConnection(["browser:read", "browser:control"], [PROFILE_A])],
    devices: [
      {
        id: PROFILE_A,
        status: "online",
        browser: { read: true, control: true, allowed_origins: [] },
      },
    ],
  });
  const result = await collectConnectionDiagnostics(async () => pairedDiag);
  expect(result.headline).toBe("No sites allowed by device settings");
  expect(result.capabilities).toEqual({ canReadTabs: false, canOpenTabs: false });
});
