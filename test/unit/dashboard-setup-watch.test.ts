import { Script, createContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { DASHBOARD_DEVICE_MANAGEMENT_SCRIPT } from "../../src/remote/web-dashboard-device-management-script.js";

function setupWatchHarness(initialDevices: Array<Record<string, unknown>>) {
  const statusEl = { hidden: true, textContent: "", innerHTML: "" };
  const intervals = new Map<number, () => Promise<void> | void>();
  let nextId = 1;
  const fetch = vi.fn<typeof globalThis.fetch>();
  const context = createContext({
    document: { getElementById: (id: string) => (id === "setupWatchStatus" ? statusEl : null) },
    console: { error: vi.fn() },
    escapeHtml: (value: unknown) => String(value ?? ""),
    devicesList: initialDevices,
    devicesLoaded: true,
    devicesError: "",
    deviceNotice: "",
    deviceLoadGeneration: 0,
    strictVisibilityEnabled: false,
    activeTab: "add-device",
    renderApp: vi.fn(),
    setInterval: (fn: () => Promise<void> | void) => {
      const id = nextId++;
      intervals.set(id, fn);
      return id;
    },
    clearInterval: (id: number) => {
      intervals.delete(id);
    },
    fetch,
    navigator: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
  });
  new Script(DASHBOARD_DEVICE_MANAGEMENT_SCRIPT).runInContext(context);
  return {
    statusEl,
    intervals,
    fetch,
    run: <T = unknown>(code: string) => new Script(code).runInContext(context) as T,
    tick: async () => {
      for (const fn of [...intervals.values()]) await fn();
    },
  };
}

function deviceRow(
  id: string,
  alias: string,
  online: boolean,
  status = online ? "online" : "offline",
) {
  return { id, alias, status, isLiveConnected: online, aiConnections: [] };
}

describe("watchSetupConnection server-bound verification", () => {
  test("ignores previously enrolled offline devices reconnecting", async () => {
    const h = setupWatchHarness([deviceRow("agt_old", "Old Laptop", false)]);
    h.run("watchSetupConnection()");
    h.fetch.mockResolvedValueOnce(
      Response.json({ devices: [deviceRow("agt_old", "Old Laptop", true)] }),
    );
    await h.tick();
    expect(h.intervals.size).toBe(1);
    expect(h.statusEl.textContent).not.toContain("Old Laptop");
  });

  test("stops cleanly with retry and recovery actions after 36 polls", async () => {
    const h = setupWatchHarness([]);
    h.run("watchSetupConnection()");
    h.fetch.mockImplementation(async () => Response.json({ devices: [] }));
    for (let i = 0; i < 37; i++) await h.tick();
    expect(h.intervals.size).toBe(0);
    expect(h.statusEl.innerHTML).toContain("No new device connected after 3 minutes");
    expect(h.statusEl.innerHTML).toContain("Check again");
  });

  test("reports concurrent new devices distinctly instead of picking one silently", async () => {
    const h = setupWatchHarness([]);
    h.run("watchSetupConnection()");
    h.fetch.mockResolvedValueOnce(
      Response.json({
        devices: [deviceRow("agt_1", "Desk A", true), deviceRow("agt_2", "Desk B", true)],
      }),
    );
    await h.tick();
    expect(h.intervals.size).toBe(0);
    expect(h.statusEl.innerHTML).toContain("Multiple new devices connected concurrently");
    expect(h.statusEl.innerHTML).toContain("Desk A");
    expect(h.statusEl.innerHTML).toContain("Desk B");
  });

  test("binds explicitly to expectedAgentId and separates heartbeat from AI sharing", async () => {
    const h = setupWatchHarness([]);
    h.run("watchSetupConnection('agt_target_1')");
    h.fetch.mockResolvedValueOnce(
      Response.json({
        devices: [
          deviceRow("agt_other_2", "Other", true),
          deviceRow("agt_target_1", "Target PC", false, "pending"),
        ],
      }),
    );
    await h.tick();
    expect(h.intervals.size).toBe(1);

    h.fetch.mockResolvedValueOnce(
      Response.json({ devices: [deviceRow("agt_target_1", "Target PC", true)] }),
    );
    await h.tick();
    expect(h.intervals.size).toBe(0);
    expect(h.statusEl.textContent).toContain("Target PC (agt_target_1) heartbeat is online");
    expect(h.statusEl.textContent).toContain("Not yet shared with an AI app");
  });

  test("stops on 401 session expiry without infinite polling", async () => {
    const h = setupWatchHarness([]);
    h.run("watchSetupConnection()");
    h.fetch.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    await h.tick();
    expect(h.intervals.size).toBe(0);
    expect(h.statusEl.textContent).toContain("session expired");
  });
});
