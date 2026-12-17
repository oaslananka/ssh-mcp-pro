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

function inspectApi(commands = {}) {
  const listeners = { event: [], detach: [] };
  const api = fakeApi();
  api.debugger.onEvent = { addListener: (fn) => listeners.event.push(fn) };
  api.debugger.onDetach = { addListener: (fn) => listeners.detach.push(fn) };
  api.debugger.sendCommand = vi.fn(async (_target, method, params) => {
    if (commands[method]) return commands[method](params);
    return {};
  });
  const emit = (method, params, tabId = 7) =>
    listeners.event.forEach((fn) => fn({ tabId }, method, params));
  const sent = () => api.debugger.sendCommand.mock.calls.map((call) => call[1]);
  return { api, emit, sent, listeners };
}

describe("browser_capture", () => {
  test("records console, errors, network and dialogs without headers or bodies", async () => {
    const { api, emit, sent } = inspectApi();
    const { run, attachedCount } = createAdvanced(api);
    const started = await run("browser_capture", { tab_id: 7, action: "start" });
    expect(started).toMatchObject({
      tab_id: 7,
      capturing: ["console", "network", "errors", "dialogs"],
    });
    expect(sent()).toEqual(["Runtime.enable", "Log.enable", "Network.enable", "Page.enable"]);
    expect(api.debugger.detach).not.toHaveBeenCalled();

    emit("Runtime.consoleAPICalled", {
      type: "error",
      args: [
        { type: "string", value: "boom" },
        { type: "number", value: 3 },
        { type: "object", description: "Error: x" },
      ],
      stackTrace: { callFrames: [{ url: "https://a.example/app.js", lineNumber: 12 }] },
    });
    emit("Runtime.exceptionThrown", {
      exceptionDetails: {
        text: "Uncaught",
        exception: { description: "TypeError: nope" },
        url: "https://a.example/x.js",
        lineNumber: 4,
      },
    });
    emit("Network.requestWillBeSent", {
      requestId: "r1",
      type: "Fetch",
      request: {
        method: "POST",
        url: "https://a.example/api?x=1",
        headers: { authorization: "secret" },
      },
    });
    emit("Network.responseReceived", {
      requestId: "r1",
      response: { status: 201, mimeType: "application/json", headers: { "set-cookie": "s" } },
    });
    emit("Network.requestWillBeSent", {
      requestId: "r2",
      type: "Image",
      request: { method: "GET", url: "https://a.example/pic.png" },
    });
    emit("Network.loadingFinished", { requestId: "r1", encodedDataLength: 321 });
    emit("Network.loadingFailed", {
      requestId: "r2",
      errorText: "net::ERR_BLOCKED",
      canceled: false,
    });
    emit("Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Delete it?",
      defaultPrompt: "",
    });

    const read = await run("browser_capture", { tab_id: 7, action: "read" });
    expect(read.entries.map((entry) => entry.kind)).toEqual([
      "console",
      "errors",
      "network",
      "network",
      "dialogs",
    ]);
    expect(read.entries[0]).toMatchObject({
      level: "error",
      text: "boom 3 Error: x",
      url: "https://a.example/app.js",
      line: 12,
    });
    expect(read.entries[2]).toMatchObject({
      method: "POST",
      status: 201,
      mime: "application/json",
      bytes: 321,
    });
    expect(read.entries[3]).toMatchObject({ error: "net::ERR_BLOCKED" });
    expect(read.open_dialog).toEqual({
      type: "confirm",
      message: "Delete it?",
      default_prompt: "",
    });
    expect(JSON.stringify(read)).not.toMatch(/secret|set-cookie|authorization/iu);

    const next = await run("browser_capture", { tab_id: 7, action: "read", since: read.next });
    expect(next.entries).toEqual([]);
    const onlyNetwork = await run("browser_capture", {
      tab_id: 7,
      action: "read",
      kind: "network",
      limit: 1,
    });
    expect(onlyNetwork).toMatchObject({
      more: true,
      entries: [expect.objectContaining({ kind: "network" })],
    });

    await run("browser_capture", { tab_id: 7, action: "stop" });
    expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 7 });
    expect(attachedCount()).toBe(0);
    await expect(run("browser_capture", { tab_id: 7, action: "read" })).rejects.toThrow(
      /start one first/u,
    );
  });

  test("keeps only the newest entries and counts what it dropped", async () => {
    const { api, emit } = inspectApi();
    const { run } = createAdvanced(api);
    await run("browser_capture", { tab_id: 7, action: "start", kinds: ["console"] });
    for (let i = 0; i < 305; i++)
      emit("Runtime.consoleAPICalled", { type: "log", args: [{ value: `m${i}` }] });
    const read = await run("browser_capture", { tab_id: 7, action: "read", limit: 200 });
    expect(read.dropped).toBe(5);
    expect(read.entries[0].text).toBe("m5");
    expect(read.more).toBe(true);
  });

  test("ignores kinds that were not requested and survives a user cancelling the debugger", async () => {
    const { api, emit, listeners } = inspectApi();
    const { run } = createAdvanced(api);
    await run("browser_capture", { tab_id: 7, action: "start", kinds: ["errors"] });
    emit("Runtime.consoleAPICalled", { type: "log", args: [{ value: "x" }] });
    expect((await run("browser_capture", { tab_id: 7, action: "read" })).entries).toEqual([]);
    listeners.detach.forEach((fn) => fn({ tabId: 7 }, "canceled_by_user"));
    await expect(run("browser_capture", { tab_id: 7, action: "read" })).rejects.toThrow();
  });

  test("rejects bad input and cleans up when enabling fails", async () => {
    const { api } = inspectApi({
      "Network.enable": () => {
        throw Error("nope");
      },
    });
    const { run, attachedCount } = createAdvanced(api);
    await expect(
      run("browser_capture", { tab_id: 7, action: "start", kinds: ["cookies"] }),
    ).rejects.toThrow(/kinds/u);
    await expect(run("browser_capture", { tab_id: 7, action: "start", kinds: [] })).rejects.toThrow(
      /kinds/u,
    );
    await expect(run("browser_capture", { tab_id: -1, action: "start" })).rejects.toThrow(
      /tab_id/u,
    );
    await expect(run("browser_capture", { tab_id: 7, action: "pause" })).rejects.toThrow(/action/u);
    await expect(
      run("browser_capture", { tab_id: 7, action: "start", kinds: ["network"] }),
    ).rejects.toThrow("nope");
    expect(attachedCount()).toBe(0);
  });

  test("a held capture survives other one-shot DevTools calls", async () => {
    const { api } = inspectApi();
    const { run, attachedCount } = createAdvanced(api);
    await run("browser_capture", { tab_id: 7, action: "start", kinds: ["console"] });
    await run("browser_cdp", { tab_id: 7, method: "Page.reload" });
    expect(api.debugger.detach).not.toHaveBeenCalled();
    expect(attachedCount()).toBe(1);
  });
});

describe("browser_dialog, browser_pdf, browser_evaluate and browser_emulate", () => {
  test("answers a dialog and releases the debugger", async () => {
    const { api, sent } = inspectApi();
    const { run } = createAdvanced(api);
    await expect(
      run("browser_dialog", { tab_id: 7, action: "accept", prompt_text: "yes" }),
    ).resolves.toEqual({ tab_id: 7, handled: "accept" });
    expect(api.debugger.sendCommand).toHaveBeenLastCalledWith(
      { tabId: 7 },
      "Page.handleJavaScriptDialog",
      { accept: true, promptText: "yes" },
    );
    expect(sent()).toEqual(["Page.enable", "Page.handleJavaScriptDialog"]);
    expect(api.debugger.detach).toHaveBeenCalled();
    await expect(run("browser_dialog", { tab_id: 7, action: "maybe" })).rejects.toThrow(
      /accept or dismiss/u,
    );
    const missing = inspectApi({
      "Page.handleJavaScriptDialog": () => {
        throw Error("No dialog is showing");
      },
    });
    await expect(
      createAdvanced(missing.api).run("browser_dialog", { tab_id: 7, action: "dismiss" }),
    ).rejects.toThrow(/Start browser_capture/u);
    expect(missing.api.debugger.detach).toHaveBeenCalled();
  });

  test("exports a PDF and refuses one that is too large", async () => {
    const { api } = inspectApi({ "Page.printToPDF": () => ({ data: "JVBERi0=" }) });
    const { run } = createAdvanced(api);
    await expect(
      run("browser_pdf", { tab_id: 7, landscape: true, scale: 0.5, page_ranges: "1-2" }),
    ).resolves.toMatchObject({ mime_type: "application/pdf", data: "JVBERi0=", bytes: 6 });
    expect(api.debugger.sendCommand).toHaveBeenCalledWith({ tabId: 7 }, "Page.printToPDF", {
      landscape: true,
      printBackground: true,
      scale: 0.5,
      pageRanges: "1-2",
    });
    await expect(run("browser_pdf", { tab_id: 7, scale: 5 })).rejects.toThrow(/scale/u);
    await expect(run("browser_pdf", { tab_id: 7, page_ranges: "1;rm" })).rejects.toThrow(
      /page_ranges/u,
    );
    const big = inspectApi({ "Page.printToPDF": () => ({ data: "A".repeat(800_000) }) });
    await expect(createAdvanced(big.api).run("browser_pdf", { tab_id: 7 })).rejects.toThrow(
      /too large/u,
    );
    expect(big.api.debugger.detach).toHaveBeenCalled();
  });

  test("evaluates an expression and reports thrown errors as data", async () => {
    const { api } = inspectApi({
      "Runtime.evaluate": (params) =>
        params.expression === "throw"
          ? {
              result: {},
              exceptionDetails: { text: "Uncaught", exception: { description: "Error: bad" } },
            }
          : { result: { type: "number", value: 42 } },
    });
    const { run } = createAdvanced(api);
    await expect(run("browser_evaluate", { tab_id: 7, expression: "6*7" })).resolves.toEqual({
      tab_id: 7,
      ok: true,
      type: "number",
      value: 42,
    });
    await expect(run("browser_evaluate", { tab_id: 7, expression: "throw" })).resolves.toEqual({
      tab_id: 7,
      ok: false,
      error: "Error: bad",
    });
    await expect(run("browser_evaluate", { tab_id: 7, expression: "" })).rejects.toThrow(
      /expression/u,
    );
    await expect(
      run("browser_evaluate", { tab_id: 7, expression: "1", timeout_ms: 5 }),
    ).rejects.toThrow(/timeout_ms/u);
    expect(api.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 7 },
      "Runtime.evaluate",
      expect.objectContaining({ awaitPromise: true, returnByValue: true }),
    );
  });

  test("emulates a device, stays attached, and restores everything on reset", async () => {
    const { api, sent } = inspectApi();
    const { run, attachedCount } = createAdvanced(api);
    const result = await run("browser_emulate", {
      tab_id: 7,
      width: 390,
      height: 844,
      device_scale_factor: 3,
      mobile: true,
      user_agent: "Mozilla/5.0 (iPhone)",
      geolocation: { latitude: 41, longitude: 29 },
      color_scheme: "dark",
      offline: false,
      network: { latency_ms: 100, download_kbps: 400, upload_kbps: 100 },
    });
    expect(result).toEqual({
      tab_id: 7,
      active: true,
      applied: ["viewport", "user_agent", "geolocation", "color_scheme", "network"],
    });
    expect(api.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 7 },
      "Emulation.setDeviceMetricsOverride",
      { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
    );
    expect(api.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 7 },
      "Network.emulateNetworkConditions",
      { offline: false, latency: 100, downloadThroughput: 51200, uploadThroughput: 12800 },
    );
    expect(attachedCount()).toBe(1);
    expect(api.debugger.detach).not.toHaveBeenCalled();
    await expect(run("browser_emulate", { tab_id: 7, reset: true })).resolves.toEqual({
      tab_id: 7,
      applied: [],
      active: false,
    });
    expect(sent().slice(-5)).toEqual([
      "Emulation.clearDeviceMetricsOverride",
      "Emulation.setUserAgentOverride",
      "Emulation.clearGeolocationOverride",
      "Emulation.setEmulatedMedia",
      "Network.emulateNetworkConditions",
    ]);
    expect(api.debugger.detach).toHaveBeenCalledWith({ tabId: 7 });
  });

  test("rejects an empty or invalid emulation without leaving the debugger attached", async () => {
    const { api } = inspectApi();
    const { run, attachedCount } = createAdvanced(api);
    await expect(run("browser_emulate", { tab_id: 7 })).rejects.toThrow(/Nothing to emulate/u);
    await expect(run("browser_emulate", { tab_id: 7, width: 500 })).rejects.toThrow(/height/u);
    await expect(run("browser_emulate", { tab_id: 7, user_agent: "bad\nagent" })).rejects.toThrow(
      /user_agent/u,
    );
    await expect(run("browser_emulate", { tab_id: 7, color_scheme: "sepia" })).rejects.toThrow(
      /color_scheme/u,
    );
    await expect(
      run("browser_emulate", { tab_id: 7, geolocation: { latitude: 99, longitude: 0 } }),
    ).rejects.toThrow(/latitude/u);
    expect(attachedCount()).toBe(0);
  });

  test("the new tools are Full access tools and never run without it", () => {
    for (const tool of [
      "browser_capture",
      "browser_dialog",
      "browser_pdf",
      "browser_emulate",
      "browser_evaluate",
    ]) {
      expect(ADVANCED_TOOLS.has(tool)).toBe(true);
    }
  });
});
