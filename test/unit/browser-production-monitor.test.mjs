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
  expect(elements.get("state").textContent).toBe("Not sharing");
  resolve(connected);
  await Promise.resolve();
  expect(elements.get("state").textContent).toBe("Not sharing");
});
test("unknown status never appears connected and still allows safe stop", async () => {
  sendMessage.mockRejectedValueOnce(new Error("private error"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(elements.get("state").textContent).toBe("Sharing status unknown");
  expect(elements.get("stop").disabled).toBe(false);
  expect(elements.get("feedback").textContent).not.toContain("private error");
});
