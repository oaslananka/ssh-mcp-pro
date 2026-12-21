import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const origin = "https://fixture.example";
const authority = {
  connection_id: "fixture",
  grant_revision: 1,
  can_read: true,
  can_control: true,
  allowed_origins: [origin],
};
let listener;
let receive;
let sent;
let tab;
let executeScript;
let capture;
let disconnect;
let lastErrorReads;

beforeEach(async () => {
  vi.resetModules();
  sent = [];
  lastErrorReads = 0;
  tab = { id: 7, windowId: 1, url: origin + "/docs", title: "Fixture", active: true };
  executeScript = vi.fn(async () => [{ result: { sensitiveVisible: false } }]);
  capture = vi.fn(async () => "data:image/png;base64,fixture");
  vi.stubGlobal("chrome", {
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    runtime: {
      id: "fixture-extension",
      getURL: (path) => "chrome-extension://fixture-extension/" + path,
      connectNative: () => ({
        onMessage: {
          addListener(fn) {
            receive = fn;
          },
        },
        onDisconnect: {
          addListener(fn) {
            disconnect = fn;
          },
        },
        postMessage(message) {
          sent.push(message);
        },
      }),
      onMessage: {
        addListener(fn) {
          listener = fn;
        },
      },
    },
    tabs: {
      get: async () => tab,
      query: vi.fn(async () => [tab]),
      update: vi.fn(async () => tab),
      captureVisibleTab: capture,
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
    },
    scripting: { executeScript },
  });
  await import("../../apps/browser-extension/prod/background.js");
  receive({ type: "bridge.ready", protocol: 1, available: true });
});

afterEach(async () => {
  await popup({ type: "session.stop" });
  if (vi.isFakeTimers()) vi.useRealTimers();
  vi.unstubAllGlobals();
});

function popup(message) {
  const selection = message.type === "session.share" ? { tabId: tab.id, tabUrl: tab.url } : {};
  return new Promise((resolve) =>
    listener(
      { ...selection, ...message },
      { id: "fixture-extension", url: "chrome-extension://fixture-extension/popup.html" },
      resolve,
    ),
  );
}

async function request(op, id, args = {}, grant = authority) {
  receive({ type: "request", id, op, authority: grant, args: { tab_id: 7, ...args } });
  await vi.waitFor(() => expect(sent.some((item) => item.id === id)).toBe(true));
  return sent.find((item) => item.id === id);
}

describe("production browser background privacy boundary", () => {
  test("keeps sharing active without a session timer, including after pause and resume", async () => {
    vi.useFakeTimers();
    await popup({ type: "session.share", mode: "control" });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: "CTRL" });
    await popup({ type: "session.pause" });
    expect(sent.filter((item) => item.type === "status").at(-1)).toMatchObject({ paused: true });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    await popup({ type: "session.resume" });
    expect((await popup({ type: "session.status" })).active).toBe(true);
    expect(sent.filter((item) => item.type === "status").at(-1)).toMatchObject({ paused: false });
    await popup({ type: "session.stop" });
    expect((await popup({ type: "session.status" })).active).toBe(false);
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: "" });
    expect(sent.filter((item) => item.type === "status").at(-1)).toMatchObject({ paused: true });
  });

  test("refuses an offline local share instead of showing a fake active session", async () => {
    receive({ type: "bridge.ready", protocol: 1, available: false });
    expect(await popup({ type: "session.share", mode: "control" })).toMatchObject({
      ok: false,
      error: "Connect SSH MCP Pro first",
    });
    expect((await popup({ type: "session.status" })).active).toBe(false);
    receive({ type: "bridge.ready", protocol: 1, available: true });
    expect((await popup({ type: "session.share", mode: "control" })).active).toBe(true);
  });

  test("revocation or an unavailable bridge ends sharing without waiting for a timer", async () => {
    await popup({ type: "session.share", mode: "control" });
    receive({ type: "bridge.revoke" });
    expect((await popup({ type: "session.status" })).active).toBe(false);
    await popup({ type: "session.share", mode: "read" });
    receive({ type: "bridge.ready", protocol: 1, available: false });
    expect((await popup({ type: "session.status" })).active).toBe(false);
  });

  test("shares the exact popup-selected tab even if the worker has no current window", async () => {
    chrome.tabs.query.mockResolvedValue([]);
    expect(await popup({ type: "session.share", mode: "read" })).toMatchObject({
      ok: true,
      active: true,
      session: { tabId: 7, origin },
    });
    expect(chrome.tabs.query).not.toHaveBeenCalled();
  });

  test("rejects missing, changed, inactive, or mismatched popup tab selections", async () => {
    expect(await popup({ type: "session.share", tabId: undefined })).toMatchObject({ ok: false });
    expect(await popup({ type: "session.share", tabId: 99 })).toMatchObject({ ok: false });
    expect(await popup({ type: "session.share", tabUrl: origin + "/old" })).toMatchObject({
      ok: false,
    });
    tab.active = false;
    expect(await popup({ type: "session.share" })).toMatchObject({ ok: false });
    expect((await popup({ type: "session.status" })).active).toBe(false);
  });

  test("ignores a sharing command from an extension sender other than the popup", () => {
    const reply = vi.fn();
    expect(
      listener(
        { type: "session.share", tabId: tab.id, tabUrl: tab.url },
        { id: "fixture-extension", url: "chrome-extension://fixture-extension/other.html" },
        reply,
      ),
    ).toBe(false);
    expect(reply).not.toHaveBeenCalled();
  });

  test("a denied first request cannot bind a locally shared session to another connection", async () => {
    await popup({ type: "session.share", mode: "read" });
    const other = { ...authority, connection_id: "other-connection" };
    expect(await request("page.read", "wrong-tab", { tab_id: 99 }, other)).toMatchObject({
      ok: false,
    });
    expect(executeScript).not.toHaveBeenCalled();
    executeScript.mockResolvedValue([{ result: { origin, text: "public fixture" } }]);
    expect(await request("page.read", "valid-read")).toMatchObject({
      ok: true,
      result: { text: "public fixture" },
    });
    expect((await popup({ type: "session.status" })).active).toBe(true);
  });

  test("never captures an active window when the exact tab cannot be guaranteed", async () => {
    expect((await popup({ type: "session.share", mode: "read" })).ok).toBe(true);
    expect((await request("tab.screenshot", "capture")).ok).toBe(false);
    expect(capture).not.toHaveBeenCalled();
  });

  test("does not release an in-flight page read after local stop", async () => {
    await popup({ type: "session.share", mode: "read" });
    let finish;
    executeScript.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = request("page.read", "read");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await popup({ type: "session.stop" });
    finish([{ result: { origin, text: "private fixture text" } }]);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private fixture text");
  });

  test("allows a completed read of the currently shared origin", async () => {
    await popup({ type: "session.share", mode: "read" });
    executeScript.mockResolvedValue([{ result: { origin, text: "public fixture" } }]);
    expect(await request("page.read", "read-ok")).toMatchObject({
      ok: true,
      result: { text: "public fixture" },
    });
  });

  test("rejects a read completed after pause and resume", async () => {
    await popup({ type: "session.share", mode: "read" });
    let finish;
    executeScript.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = request("page.read", "paused-read");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await popup({ type: "session.pause" });
    await popup({ type: "session.resume" });
    finish([{ result: { origin, text: "private fixture text" } }]);
    expect(await pending).toMatchObject({ ok: false });
  });

  test("forwards the declared singular navigation key to the isolated-world helper", async () => {
    await popup({ type: "session.share", mode: "control" });
    executeScript.mockResolvedValue([{ result: { ok: true, keys: ["ArrowDown"] } }]);
    expect(await request("page.keys", "key-down", { key: "ArrowDown" })).toMatchObject({
      ok: true,
      result: { keys: ["ArrowDown"] },
    });
    expect(executeScript.mock.calls[0][0].world).toBe("ISOLATED");
    expect(executeScript.mock.calls[0][0].args[1]).toEqual(["ArrowDown"]);
  });

  test("inspects an ordinary click without mutation, then sends a separate bound execution", async () => {
    await popup({ type: "session.share", mode: "control" });
    executeScript
      .mockResolvedValueOnce([
        {
          result: {
            ok: true,
            requiresConfirmation: false,
            summary: "Click fixture",
            fingerprint: "fixture-proof",
          },
        },
      ])
      .mockResolvedValueOnce([{ result: { ok: true, clicked: "fixture-ref" } }]);
    expect(await request("page.click", "ordinary-click")).toMatchObject({
      ok: true,
      result: { clicked: "fixture-ref" },
    });
    expect(executeScript).toHaveBeenCalledTimes(2);
    expect(executeScript.mock.calls[0][0].world).toBe("ISOLATED");
    expect(executeScript.mock.calls[0][0].args[2]).toBe(false);
    expect(executeScript.mock.calls[1][0].args.slice(2)).toEqual([true, "fixture-proof", false]);
  });
  test("rejects an old click probe before it can request approval in a replacement session", async () => {
    await popup({ type: "session.share", mode: "control" });
    let finish;
    executeScript.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = request("page.click", "old-click").catch((error) => ({ error }));
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await popup({ type: "session.stop" });
    await popup({ type: "session.share", mode: "control" });
    finish([{ result: { ok: true, requiresConfirmation: true, summary: "Click fixture" } }]);
    try {
      await vi.waitFor(async () => {
        const state = await popup({ type: "session.status" });
        expect(state.pendingApproval).toBeNull();
        expect(sent.some((item) => item.id === "old-click")).toBe(true);
      });
      expect(await pending).toMatchObject({ ok: false });
      expect(executeScript).toHaveBeenCalledTimes(1);
    } finally {
      await popup({ type: "session.stop" });
      await pending.catch(() => {});
    }
  });
  test("rejects private tab operations before dispatch and suppresses in-flight reads", async () => {
    await popup({ type: "session.share", mode: "control" });
    tab.incognito = true;
    expect(await request("page.type", "private-write")).toMatchObject({ ok: false });
    expect(executeScript).not.toHaveBeenCalled();
    tab.incognito = false;
    let finish;
    executeScript.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = request("page.read", "private-read");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    tab.incognito = true;
    finish([{ result: { origin, text: "private fixture" } }]);
    expect(await pending).toMatchObject({ ok: false });
  });

  test("ends sharing before approved cross-origin navigation even if the browser rejects it", async () => {
    await popup({ type: "session.share", mode: "control" });
    const target = "https://other.example";
    const grant = { ...authority, allowed_origins: [origin, target] };
    chrome.tabs.update.mockRejectedValueOnce(new Error("fixture navigation failure"));
    const pending = request("tab.navigate", "failed-nav", { url: target + "/docs" }, grant);
    try {
      let approval;
      await vi.waitFor(async () => {
        approval = (await popup({ type: "session.status" })).pendingApproval;
        expect(approval).toBeTruthy();
      });
      await popup({ type: "approval.decide", id: approval.id, approved: true });
      expect(await pending).toMatchObject({ ok: false });
      expect((await popup({ type: "session.status" })).active).toBe(false);
    } finally {
      await popup({ type: "session.stop" });
      await pending.catch(() => {});
    }
  });
  test("approved navigation to a new origin requires local re-sharing", async () => {
    await popup({ type: "session.share", mode: "control" });
    const target = "https://other.example";
    const grant = { ...authority, allowed_origins: [origin, target] };
    const pending = request("tab.navigate", "approved-nav", { url: target + "/docs" }, grant);
    try {
      let approval;
      await vi.waitFor(async () => {
        approval = (await popup({ type: "session.status" })).pendingApproval;
        expect(approval).toBeTruthy();
      });
      await popup({ type: "approval.decide", id: approval.id, approved: true });
      expect(await pending).toMatchObject({ ok: true, result: { origin: target } });
      expect(chrome.tabs.update).toHaveBeenCalledWith(7, { url: target + "/docs" });
      expect((await popup({ type: "session.status" })).active).toBe(false);
      expect(await request("page.read", "new-origin-read", {}, grant)).toMatchObject({ ok: false });
      expect(executeScript).not.toHaveBeenCalled();
    } finally {
      await popup({ type: "session.stop" });
      await pending.catch(() => {});
    }
  });
  test("rejects results from an unexpected origin and private tab sharing", async () => {
    await popup({ type: "session.share", mode: "read" });
    executeScript.mockResolvedValue([
      { result: { origin: "https://other.example", text: "private fixture text" } },
    ]);
    expect(await request("page.read", "foreign-read")).toMatchObject({ ok: false });
    await popup({ type: "session.stop" });
    tab.incognito = true;
    expect(await popup({ type: "session.share", mode: "read" })).toMatchObject({ ok: false });
  });
});

test("consumes native disconnect lastError and returns only a safe setup diagnosis", async () => {
  vi.useFakeTimers();
  Object.defineProperty(chrome.runtime, "lastError", {
    configurable: true,
    get() {
      lastErrorReads++;
      return { message: "Specified native messaging host not found. private fixture path" };
    },
  });
  await popup({ type: "session.share", mode: "read" });
  disconnect();
  const result = await popup({ type: "session.status" });
  expect(lastErrorReads).toBe(1);
  expect(result).toMatchObject({
    ok: true,
    agentConnected: false,
    connectionStatus: "host_missing",
    active: false,
  });
  expect(JSON.stringify(result)).not.toContain("private fixture");
  expect(vi.getTimerCount()).toBe(1);
  await popup({ type: "session.status" });
  expect(vi.getTimerCount()).toBe(1);
  vi.clearAllTimers();
});

function monitor(message, url = "chrome-extension://fixture-extension/monitor.html") {
  let response;
  const result = listener(message, { id: "fixture-extension", url }, (value) => {
    response = value;
  });
  expect(result).toBe(false);
  return response;
}

test("monitor can pause and resume the chosen session but never start or approve", async () => {
  await popup({ type: "session.share", mode: "read" });
  expect(monitor({ type: "monitor.pause" })).toMatchObject({ active: true, paused: true });
  expect(monitor({ type: "monitor.resume" })).toMatchObject({ active: true, paused: false });
  await popup({ type: "session.stop" });
  expect(monitor({ type: "monitor.resume" })).toMatchObject({ active: false });
  expect(monitor({ type: "session.share", tabId: 7, tabUrl: tab.url })).toMatchObject({
    ok: false,
  });
});

test("monitor can only observe, pause, stop and clear; no new access", async () => {
  expect(monitor({ type: "session.share", tabId: 7, tabUrl: tab.url })).toMatchObject({
    ok: false,
  });
  expect(monitor({ type: "monitor.status" })).toMatchObject({ active: false, activity: [] });
  await popup({ type: "session.share", mode: "read" });
  const before = monitor({ type: "monitor.status" });
  expect(before.session).toEqual({ origin, mode: "read" });
  expect(JSON.stringify(before)).not.toContain("documentToken");
  expect(monitor({ type: "monitor.pause" })).toMatchObject({ active: true, paused: true });
  expect(monitor({ type: "session.resume" })).toMatchObject({ ok: false });
  expect(monitor({ type: "approval.decide", approved: true })).toMatchObject({ ok: false });
  expect(monitor({ type: "monitor.stop" })).toMatchObject({ active: false, activity: [] });
  expect(
    monitor({ type: "monitor.status" }, "https://fixture.example/monitor.html"),
  ).toBeUndefined();
});

test("records only real, bounded operation outcomes and clears when sharing ends", async () => {
  await popup({ type: "session.share", mode: "read" });
  await request("tabs.list", "activity-list");
  await request("page.type", "activity-blocked", { text: "private fixture secret" });
  const result = monitor({ type: "monitor.status" });
  expect(result.activity).toEqual([
    { time: expect.any(Number), operation: "page.type", outcome: "blocked" },
    { time: expect.any(Number), operation: "tabs.list", outcome: "completed" },
  ]);
  expect(JSON.stringify(result.activity)).not.toMatch(/fixture|https|secret|connection_id|tab_id/);
  expect(monitor({ type: "monitor.clear" }).activity).toEqual([]);
  await request("tabs.list", "activity-list2");
  await popup({ type: "session.stop" });
  expect(monitor({ type: "monitor.status" }).activity).toEqual([]);
});

test("local monitor URL accepts status without consuming cloud activity messages", () => {
  const url = "chrome-extension://fixture-extension/monitor.html?view=local";
  expect(monitor({ type: "monitor.status" }, url)).toMatchObject({ ok: true, active: false });
  expect(
    monitor({ type: "monitor.status" }, url.replace("/monitor.html", "/not-monitor.html")),
  ).toBeUndefined();
  expect(monitor({ type: "direct.monitor.status" }, url)).toBeUndefined();
  expect(monitor({ type: "session.resume" }, url)).toMatchObject({ ok: false });
});
