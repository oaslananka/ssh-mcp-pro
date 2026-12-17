import { describe, expect, test, vi } from "vitest";
import { ADVANCED_TOOLS, createAdvanced } from "../../apps/browser-direct/advanced.js";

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

function inspectApi(commands = {}) {
  const listeners = { event: [], detach: [] };
  const api = fakeApi();
  api.debugger.onEvent = { addListener: (fn) => listeners.event.push(fn) };
  api.debugger.onDetach = { addListener: (fn) => listeners.detach.push(fn) };
  const handlers = new Map(Object.entries(commands));
  api.debugger.sendCommand = vi.fn(async (_target, method, params) => {
    const handler = handlers.get(method);
    return handler ? handler(params) : {};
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
