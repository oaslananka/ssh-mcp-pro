import { afterEach, beforeEach, expect, test, vi } from "vitest";
let elements;
let listeners;
let sendMessage;
const connected = {
  ok: true,
  agentConnected: true,
  connectionStatus: "connected",
  active: true,
  paused: false,
  session: { origin: "https://fixture.example", mode: "read" },
  activity: [],
};
const stopped = { ...connected, active: false, paused: true, session: null };
function node() {
  return {
    textContent: "",
    hidden: false,
    disabled: false,
    append() {},
    replaceChildren() {},
    addEventListener() {},
  };
}
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  elements = new Map();
  listeners = new Map();
  sendMessage = vi.fn(async () => connected);
  vi.stubGlobal("document", {
    getElementById(id) {
      if (!elements.has(id))
        elements.set(id, {
          ...node(),
          addEventListener(type, callback) {
            if (type === "click") listeners.set(id, callback);
          },
        });
      return elements.get(id);
    },
    createElement: node,
  });
  vi.stubGlobal("browser", {
    runtime: { getManifest: () => ({ version: "1.27.0" }), sendMessage },
  });
  await import("../../apps/browser-extension/prod/monitor.js");
  sendMessage.mockClear();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
test("stop is not dropped during a delayed poll; stale response cannot restore active UI", async () => {
  let resolve;
  sendMessage.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  await vi.advanceTimersByTimeAsync(1000);
  sendMessage.mockResolvedValueOnce(stopped);
  listeners.get("stop")({ isTrusted: false });
  expect(sendMessage).toHaveBeenCalledTimes(1);
  listeners.get("stop")({ isTrusted: true });
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({ type: "monitor.stop" }));
  await vi.waitFor(() => expect(elements.get("state").textContent).toBe("Not sharing"));
  resolve(connected);
  await vi.advanceTimersByTimeAsync(0);
  expect(elements.get("state").textContent).toBe("Not sharing");
});
test("unknown status never appears connected and still allows safe stop", async () => {
  sendMessage.mockRejectedValueOnce(new Error("private error"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(elements.get("state").textContent).toBe("Sharing status unknown");
  expect(elements.get("stop").disabled).toBe(false);
  expect(elements.get("feedback").textContent).not.toContain("private error");
});

test("unified build displays paired cloud browser status instead of Agent offline", async () => {
  vi.resetModules();
  elements = new Map();
  listeners = new Map();
  sendMessage = vi.fn(async (msg) => {
    if (msg.type === "direct.monitor.status") {
      return {
        ok: true,
        paired: true,
        alias: "Work Chrome",
        paused: false,
        wsConnected: true,
        status: "Connected",
        fullAccess: true,
        pendingReview: false,
        actionLog: [{ t: Date.now(), what: "browser_list_tabs", ok: true }],
      };
    }
    return { ok: true, active: false, agentConnected: false, activity: [] };
  });
  vi.stubGlobal("browser", {
    runtime: {
      getManifest: () => ({ version: "1.38.0", content_scripts: [{ js: ["direct/pair.js"] }] }),
      getURL: (file) => "moz-extension://fixture/" + file,
      sendMessage,
    },
  });
  await import("../../apps/browser-extension/prod/monitor.js");
  await vi.waitFor(() => expect(elements.get("agent").textContent).toBe("Connected"));
  expect(elements.get("state").textContent).toBe("Connected · Work Chrome");
  expect(elements.get("scope").textContent).toBe("Full access");
  expect(elements.get("transportValue").textContent).toContain("Cloud WebSocket");
  expect(elements.get("pause").disabled).toBe(false);
  expect(elements.get("stop").disabled).toBe(true);
});

test("explicit live log uses cloud events even if manifest metadata is unavailable", async () => {
  vi.resetModules();
  elements = new Map();
  listeners = new Map();
  vi.stubGlobal("location", { search: "?view=activity" });
  sendMessage = vi.fn(async (message) =>
    message.type === "direct.monitor.status"
      ? {
          ok: true,
          paired: true,
          wsConnected: true,
          alias: "Firefox",
          fullAccess: true,
          actionLog: [{ t: 5000, what: "browser_list_tabs", ok: true }],
        }
      : { ...connected, agentConnected: false, active: false },
  );
  vi.stubGlobal("browser", {
    runtime: { getManifest: () => ({ version: "1.40.2" }), sendMessage },
  });
  await import("../../apps/browser-extension/prod/monitor.js");
  expect(elements.get("agent").textContent).toBe("Connected");
  expect(elements.get("activityHeading").textContent).toBe("Live browser activity");
  expect(elements.get("connectionCard").hidden).toBe(true);
  expect(elements.get("empty").hidden).toBe(true);
  expect(sendMessage).not.toHaveBeenCalledWith({ type: "monitor.status" });
});

test("cloud log failure is not shown as a local offline session", async () => {
  vi.resetModules();
  elements = new Map();
  listeners = new Map();
  vi.stubGlobal("location", { search: "?view=activity" });
  sendMessage = vi.fn(async (message) => {
    if (message.type === "direct.monitor.status") throw Error("unavailable");
    return { ...connected, agentConnected: false, active: false };
  });
  vi.stubGlobal("browser", {
    runtime: { getManifest: () => ({ version: "1.40.2" }), sendMessage },
  });
  await import("../../apps/browser-extension/prod/monitor.js");
  expect(elements.get("agent").textContent).toBe("Cloud status unavailable");
  expect(elements.get("state").textContent).not.toBe("Not sharing");
  expect(sendMessage).not.toHaveBeenCalledWith({ type: "monitor.status" });
});

test("settings shows connection details without the activity card", async () => {
  vi.resetModules();
  elements = new Map();
  listeners = new Map();
  vi.stubGlobal("location", { search: "?view=settings" });
  sendMessage = vi.fn(async () => ({ ok: true, paired: false, wsConnected: false }));
  vi.stubGlobal("browser", {
    runtime: { getManifest: () => ({ version: "1.40.2" }), sendMessage },
  });
  await import("../../apps/browser-extension/prod/monitor.js");
  expect(elements.get("activityCard").hidden).toBe(true);
  expect(elements.get("connectionCard").hidden).toBe(false);
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ type: "direct.monitor.status" });
});

test("settings Pause becomes Resume and sends the cloud resume command", async () => {
  vi.resetModules();
  elements = new Map();
  listeners = new Map();
  vi.stubGlobal("location", { search: "?view=settings" });
  let paused = false;
  sendMessage = vi.fn(async (message) => {
    if (message.type === "direct.monitor.pause") paused = true;
    if (message.type === "direct.monitor.resume") paused = false;
    return { ok: true, paired: true, alias: "Work", paused, wsConnected: !paused };
  });
  vi.stubGlobal("browser", {
    runtime: { getManifest: () => ({ version: "1.40.3" }), sendMessage },
  });
  await import("../../apps/browser-extension/prod/monitor.js");
  expect(elements.get("pause").textContent).toBe("Pause");
  listeners.get("pause")({ isTrusted: true });
  await vi.waitFor(() => expect(elements.get("pause").textContent).toBe("Resume"));
  expect(elements.get("pause").disabled).toBe(false);
  expect(elements.get("state").textContent).toContain("Paused");
  listeners.get("pause")({ isTrusted: true });
  await vi.waitFor(() => expect(elements.get("pause").textContent).toBe("Pause"));
  expect(sendMessage).toHaveBeenCalledWith({ type: "direct.monitor.resume" });
});
