import { Script, createContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { DASHBOARD_ADD_BROWSER_SCRIPT } from "../../src/remote/web-dashboard-add-browser-script.js";

function browserRow(id: string, extra: Record<string, unknown> = {}) {
  return { id, alias: "<Firefox> on Linux", isLiveConnected: true, aiConnections: [], ...extra };
}

function harness(userAgent = "Mozilla/5.0 Firefox/146.0") {
  const content = { innerHTML: "" };
  const wait = { innerHTML: "" };
  const intervals = new Map<number, () => Promise<void>>();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const context = createContext({
    activeTab: "add-browser",
    devicesList: [],
    navigator: { userAgent },
    document: {
      getElementById: (id: string) =>
        ({ tabContent: content, browserWait: wait })[id as "tabContent"] ?? null,
    },
    escapeHtml: (value: unknown) => String(value).replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    isPairedBrowser: (device: { id: string }) => device.id.startsWith("agt_browser_"),
    renderDeviceShareNotice: () => "SHARE",
    setInterval: (fn: () => Promise<void>) => {
      intervals.set(1, fn);
      return 1;
    },
    clearInterval: (id: number) => intervals.delete(id),
    fetch,
  });
  new Script(DASHBOARD_ADD_BROWSER_SCRIPT).runInContext(context);
  return {
    content,
    wait,
    intervals,
    context,
    answer: (...devices: unknown[]) => fetch.mockResolvedValueOnce(Response.json({ devices })),
    fetch,
    start: () => new Script("watchBrowserConnection()").runInContext(context) as Promise<void>,
    tick: async () => {
      for (const check of [...intervals.values()]) await check();
    },
  };
}

describe("connect a browser in the workspace", () => {
  test("shows the store button for this browser and waits", async () => {
    const h = harness();
    h.answer();
    await h.start();
    expect(h.content.innerHTML).toContain('data-browser="firefox"');
    expect(h.content.innerHTML).toContain("Waiting for your browser");
  });

  test("notices only a browser that was not connected before", async () => {
    const h = harness();
    h.answer(browserRow("agt_browser_old"), browserRow("agt_pc"));
    await h.start();
    h.answer(browserRow("agt_browser_old"), browserRow("agt_pc"), browserRow("agt_new_pc"));
    await h.tick();
    expect(h.content.innerHTML).toContain("Waiting for your browser");

    h.answer(browserRow("agt_browser_old"), browserRow("agt_browser_new"));
    await h.tick();
    expect(h.content.innerHTML).toContain("&lt;Firefox&gt; on Linux is connected");
    expect(h.content.innerHTML).toContain("Connect an AI app");
    expect(h.intervals.size).toBe(0);
  });

  test.each([
    [{ aiConnections: [{ name: "Claude" }] }, "Ask Claude to try it"],
    [{ unsharedConnections: [{ id: "con_1" }] }, "SHARE"],
  ])("leads to the one thing left to do %#", async (extra, next) => {
    const h = harness();
    h.answer();
    await h.start();
    h.answer(browserRow("agt_browser_new", extra));
    await h.tick();
    expect(h.content.innerHTML).toContain(next);
  });

  test("survives a failed check, and stops when the session ends or the page changes", async () => {
    const h = harness();
    h.answer();
    await h.start();
    h.fetch.mockRejectedValueOnce(new Error("offline"));
    await h.tick();
    expect(h.intervals.size).toBe(1);

    h.fetch.mockResolvedValueOnce(new Response("", { status: 401 }));
    await h.tick();
    expect(h.wait.innerHTML).toContain("Your session ended");
    expect(h.intervals.size).toBe(0);

    h.answer();
    await h.start();
    h.context.activeTab = "devices";
    await h.tick();
    expect(h.intervals.size).toBe(0);
  });
});
