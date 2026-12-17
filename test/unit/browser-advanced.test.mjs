import { describe, expect, test, vi } from "vitest";
import { ADVANCED_TOOLS, createAdvanced } from "../../apps/browser-direct/advanced.js";
import { createWorkspace } from "../../apps/browser-direct/workspace.js";
import { browserUrlAllowed } from "../../src/remote/browser-origins.js";

const policy = {
  capabilities: { "browser.read": true, "browser.control": true },
  allowBrowserOrigins: ["shared-tabs"],
};

function fakeApi(overrides = {}) {
  return {
    tabs: {
      query: vi.fn(async () => [
        { id: 1, title: "A" },
        { id: 2, title: "B" },
      ]),
      remove: vi.fn(async () => undefined),
      onUpdated: { addListener: vi.fn() },
    },
    windows: { getAll: vi.fn(async () => [{ id: 9 }]) },
    management: { uninstall: vi.fn(), getAll: vi.fn(async () => []) },
    debugger: {
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      sendCommand: vi.fn(async (_target, method) => ({ ran: method })),
    },
    ...overrides,
  };
}

describe("browser_api", () => {
  test("calls a namespaced method with positional args and returns plain JSON", async () => {
    const api = fakeApi();
    const run = createAdvanced(api).run;
    await expect(
      run("browser_api", { namespace: "tabs", method: "query", args: [{}] }),
    ).resolves.toEqual({
      namespace: "tabs",
      method: "query",
      result: [
        { id: 1, title: "A" },
        { id: 2, title: "B" },
      ],
    });
    expect(api.tabs.query).toHaveBeenCalledWith({});
    await expect(
      run("browser_api", { namespace: "windows", method: "getAll" }),
    ).resolves.toMatchObject({
      result: [{ id: 9 }],
    });
  });

  test("turns an undefined result into null", async () => {
    const api = fakeApi();
    api.tabs.update = vi.fn(async () => undefined);
    await expect(
      createAdvanced(api).run("browser_api", {
        namespace: "tabs",
        method: "update",
        args: [1, {}],
      }),
    ).resolves.toMatchObject({ result: null });
  });

  test("refuses unknown namespaces, events, prototype tricks and self-destructive methods", async () => {
    const api = fakeApi();
    const run = createAdvanced(api).run;
    for (const args of [
      { namespace: "runtime", method: "reload" },
      { namespace: "storage", method: "local.get" },
      { namespace: "tabs", method: "onUpdated.addListener", args: [] },
      { namespace: "tabs", method: "__proto__.constructor" },
      { namespace: "tabs", method: "constructor" },
      { namespace: "tabs", method: "doesNotExist" },
      { namespace: "management", method: "uninstall", args: ["abc"] },
      { namespace: "tabs", method: "query", args: new Array(9).fill(0) },
      { namespace: "tabs", method: "query", args: "{}" },
    ]) {
      await expect(run("browser_api", args)).rejects.toThrow();
    }
    expect(api.management.uninstall).not.toHaveBeenCalled();
  });

  test("explains a namespace whose permission is off", async () => {
    await expect(
      createAdvanced({}).run("browser_api", { namespace: "history", method: "search", args: [{}] }),
    ).rejects.toThrow(/permission is off/u);
  });
});

describe("browser_cdp and browser_close_tab", () => {
  test("attaches, sends the command and detaches by default", async () => {
    const api = fakeApi();
    const advanced = createAdvanced(api);
    await expect(
      advanced.run("browser_cdp", {
        tab_id: 5,
        method: "Page.captureScreenshot",
        params: { format: "png" },
      }),
    ).resolves.toEqual({
      method: "Page.captureScreenshot",
      result: { ran: "Page.captureScreenshot" },
    });
    expect(api.debugger.attach).toHaveBeenCalledWith({ tabId: 5 }, "1.3");
    expect(api.debugger.sendCommand).toHaveBeenCalledWith({ tabId: 5 }, "Page.captureScreenshot", {
      format: "png",
    });
    expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 5 });
    expect(advanced.attachedCount()).toBe(0);
  });

  test("keeps the debugger attached when asked and reuses it", async () => {
    const api = fakeApi();
    const advanced = createAdvanced(api);
    await advanced.run("browser_cdp", { tab_id: 5, method: "Network.enable", keep_attached: true });
    await advanced.run("browser_cdp", {
      tab_id: 5,
      method: "Runtime.evaluate",
      params: { expression: "1" },
      keep_attached: true,
    });
    expect(api.debugger.attach).toHaveBeenCalledTimes(1);
    expect(advanced.attachedCount()).toBe(1);
    advanced.forget(5);
    expect(advanced.attachedCount()).toBe(0);
  });

  test("rejects malformed or browser-ending commands and detaches after a failure", async () => {
    const api = fakeApi();
    api.debugger.sendCommand = vi.fn(async () => {
      throw Error("No such method");
    });
    const run = createAdvanced(api).run;
    for (const method of ["Browser.close", "Browser.crash", "page.capture", "Page", "Page.x;y"]) {
      await expect(run("browser_cdp", { tab_id: 1, method })).rejects.toThrow();
    }
    expect(api.debugger.attach).not.toHaveBeenCalled();
    await expect(run("browser_cdp", { tab_id: 1, method: "Page.nope" })).rejects.toThrow(
      "No such method",
    );
    expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
    await expect(run("browser_cdp", { tab_id: -1, method: "Page.enable" })).rejects.toThrow();
    await expect(
      run("browser_cdp", { tab_id: 1, method: "Page.enable", params: [] }),
    ).rejects.toThrow();
  });

  test("closes a tab by id", async () => {
    const api = fakeApi();
    await expect(createAdvanced(api).run("browser_close_tab", { tab_id: 3 })).resolves.toEqual({
      tab_id: 3,
      closed: true,
    });
    expect(api.tabs.remove).toHaveBeenCalledWith(3);
    await expect(createAdvanced(api).run("browser_close_tab", { tab_id: "3" })).rejects.toThrow();
  });
});

describe("full access gate and action log", () => {
  function setup(local) {
    const session = {};
    const api = fakeApi({
      storage: {
        local: { get: async () => local },
        session: {
          get: async () => session,
          set: async (values) => Object.assign(session, values),
        },
      },
    });
    const workspace = createWorkspace(api, {}, browserUrlAllowed, async () => false);
    const request = (tool, args, over = {}) => ({
      tool,
      args,
      capability: "browser.control",
      connection_id: "con_" + "a".repeat(32),
      grant_revision: 1,
      deadline: new Date(Date.now() + 60_000).toISOString(),
      ...over,
    });
    return { api, workspace, session, request };
  }

  test("is a closed set of full-access tools", () => {
    expect([...ADVANCED_TOOLS].sort()).toEqual([
      "browser_api",
      "browser_capture",
      "browser_cdp",
      "browser_close_tab",
      "browser_dialog",
      "browser_emulate",
      "browser_evaluate",
      "browser_pdf",
    ]);
  });

  test("refuses everything until the user turns full access on", async () => {
    const { api, workspace, request } = setup({ fullAccess: false, paused: false });
    await expect(
      workspace.execute(request("browser_api", { namespace: "tabs", method: "query" }), policy),
    ).rejects.toThrow("Not permitted");
    expect(api.tabs.query).not.toHaveBeenCalled();
  });

  test("refuses while paused, without browser.control, or after the deadline", async () => {
    const paused = setup({ fullAccess: true, paused: true });
    await expect(
      paused.workspace.execute(paused.request("browser_close_tab", { tab_id: 1 }), policy),
    ).rejects.toThrow();
    const on = setup({ fullAccess: true, paused: false });
    await expect(
      on.workspace.execute(on.request("browser_close_tab", { tab_id: 1 }), {
        capabilities: { "browser.read": true, "browser.control": false },
      }),
    ).rejects.toThrow();
    await expect(
      on.workspace.execute(
        on.request(
          "browser_close_tab",
          { tab_id: 1 },
          { deadline: new Date(Date.now() - 1000).toISOString() },
        ),
        policy,
      ),
    ).rejects.toThrow();
    await expect(
      on.workspace.execute(
        on.request("browser_close_tab", { tab_id: 1 }, { capability: "browser.read" }),
        policy,
      ),
    ).rejects.toThrow();
    expect(on.api.tabs.remove).not.toHaveBeenCalled();
  });

  test("runs with full access and logs names only, never arguments", async () => {
    const { workspace, session, request } = setup({ fullAccess: true, paused: false });
    await workspace
      .execute(
        request("browser_api", {
          namespace: "cookies",
          method: "getAll",
          args: [{ name: "secret-session" }],
        }),
        policy,
      )
      .catch(() => {});
    await workspace.execute(
      request("browser_api", { namespace: "tabs", method: "query", args: [{}] }),
      policy,
    );
    const log = session.actionLog;
    expect(log.map((entry) => [entry.what, entry.ok])).toEqual([
      ["tabs.query", true],
      ["cookies.getAll", false],
    ]);
    expect(JSON.stringify(log)).not.toContain("secret-session");
  });
});
