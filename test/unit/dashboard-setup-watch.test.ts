import { Script, createContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { DASHBOARD_DEVICE_MANAGEMENT_SCRIPT } from "../../src/remote/web-dashboard-device-management-script.js";

function setupWatchHarness(initialDevices: Array<Record<string, unknown>>) {
  const statusEl = { hidden: true, textContent: "", innerHTML: "" };
  const intervals = new Map<number, () => Promise<void> | void>();
  let nextId = 1;
  const fetch = vi.fn<typeof globalThis.fetch>();
  const context = createContext({
    document: {
      getElementById: (id: string) => (id === "setupWatchStatus" ? statusEl : null),
    },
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
    context,
    run: <T = unknown>(code: string) => new Script(code).runInContext(context) as T,
    tick: async () => {
      for (const fn of [...intervals.values()]) {
        await fn();
      }
    },
  };
}

describe("watchSetupConnection server-bound verification", () => {
  test("never verifies a previously enrolled offline device when it reconnects", async () => {
    const oldDevice = {
      id: "agt_old_offline",
      alias: "Old Laptop",
      status: "offline",
      isLiveConnected: false,
      aiConnections: [],
    };
    const h = setupWatchHarness([oldDevice]);
    h.run("watchSetupConnection()");
    expect(h.intervals.size).toBe(1);

    h.fetch.mockResolvedValueOnce(
      Response.json({
        devices: [{ ...oldDevice, status: "online", isLiveConnected: true }],
      }),
    );
    await h.tick();
    expect(h.intervals.size).toBe(1);
    expect(h.statusEl.textContent).not.toContain("Old Laptop");
    expect(h.statusEl.textContent).not.toContain("verified");
  });

  test("stops cleanly with timeout recovery guidance after 36 polls", async () => {
    const h = setupWatchHarness([]);
    h.run("watchSetupConnection()");
    h.fetch.mockImplementation(async () => Response.json({ devices: [] }));
    for (let i = 0; i < 37; i++) {
      await h.tick();
    }
    expect(h.intervals.size).toBe(0);
    expect(h.statusEl.innerHTML).toContain("No new device connected after 3 minutes");
    expect(h.statusEl.innerHTML).toContain("Check again");
    expect(h.statusEl.innerHTML).toContain("Open Enrolled Devices");
  });

  test("reports concurrent new devices distinctly instead of silently picking one", async () => {
    const h = setupWatchHarness([]);
    h.run("watchSetupConnection()");
    h.fetch.mockResolvedValueOnce(
      Response.json({
        devices: [
          { id: "agt_new_1", alias: "Desk A", status: "online", isLiveConnected: true },
          { id: "agt_new_2", alias: "Desk B", status: "online", isLiveConnected: true },
        ],
      }),
    );
    await h.tick();
    expect(h.intervals.size).toBe(0);
    expect(h.statusEl.innerHTML).toContain("Multiple new devices connected concurrently");
    expect(h.statusEl.innerHTML).toContain("Desk A");
    expect(h.statusEl.innerHTML).toContain("Desk B");
  });

  test("binds explicitly to expectedAgentId and distinguishes heartbeat from AI sharing", async () => {
    const h = setupWatchHarness([]);
    h.run("watchSetupConnection('agt_target_1')");

    h.fetch.mockResolvedValueOnce(
      Response.json({
        devices: [
          { id: "agt_other_2", alias: "Other", status: "online", isLiveConnected: true },
          { id: "agt_target_1", alias: "Target PC", status: "pending", isLiveConnected: false },
        ],
      }),
    );
    await h.tick();
    expect(h.intervals.size).toBe(1);

    h.fetch.mockResolvedValueOnce(
      Response.json({
        devices: [
          {
            id: "agt_target_1",
            alias: "Target PC",
            status: "online",
            isLiveConnected: true,
            aiConnections: [],
          },
        ],
      }),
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
