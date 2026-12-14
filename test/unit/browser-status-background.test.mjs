import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

let listener;
let nativeMessage;
let sent;
let disconnected;
let connectNative;

beforeEach(async () => {
  vi.resetModules();
  sent = [];
  disconnected = 0;
  const port = {
    onMessage: {
      addListener(callback) {
        nativeMessage = callback;
      },
    },
    onDisconnect: { addListener() {} },
    postMessage(message) {
      sent.push(message);
    },
    disconnect() {
      disconnected++;
    },
  };
  connectNative = vi.fn(() => port);
  globalThis.chrome = {
    runtime: {
      id: "local-extension-id",
      onMessage: {
        addListener(callback) {
          listener = callback;
        },
      },
      connectNative,
    },
  };
  await import("../../apps/browser-extension/status-background.js");
});

afterEach(() => {
  delete globalThis.chrome;
  delete globalThis.browser;
  vi.restoreAllMocks();
});

describe("local-only status background", () => {
  test("does not expose native APIs to external senders or non-status messages", () => {
    const callback = vi.fn();
    expect(listener({ type: "localAgent.check" }, { id: "other" }, callback)).toBe(false);
    expect(listener({ type: "page.read" }, { id: "local-extension-id" }, callback)).toBe(false);
    expect(
      listener({ type: "localAgent.check", allow: true }, { id: "local-extension-id" }, callback),
    ).toBe(false);
    expect(connectNative).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  test("verifies the two status-only native frames before reporting connectivity", () => {
    const callback = vi.fn();
    expect(listener({ type: "localAgent.check" }, { id: "local-extension-id" }, callback)).toBe(
      true,
    );
    expect(connectNative).toHaveBeenCalledWith("io.github.oaslananka.ssh_mcp_pro");
    nativeMessage({ type: "bridge.ready", protocol: 1, available: false });
    expect(sent).toEqual([{ type: "status", paused: true }]);
    nativeMessage({ type: "bridge.status", protocol: 1, available: false, paused: true });
    expect(callback).toHaveBeenCalledExactlyOnceWith({ connected: true, browserAccess: false });
    expect(disconnected).toBe(1);
  });

  test("fails closed if a native response claims actual browser access", () => {
    const callback = vi.fn();
    listener({ type: "localAgent.check" }, { id: "local-extension-id" }, callback);
    nativeMessage({ type: "bridge.ready", protocol: 1, available: true });
    expect(callback).toHaveBeenCalledExactlyOnceWith({ connected: false, browserAccess: false });
    expect(sent).toEqual([]);
  });

  test("fails closed when the native host is absent", () => {
    connectNative.mockImplementation(() => {
      throw new Error("Private fixture with credentials");
    });
    const callback = vi.fn();
    listener({ type: "localAgent.check" }, { id: "local-extension-id" }, callback);
    expect(callback).toHaveBeenCalledExactlyOnceWith({ connected: false, browserAccess: false });
  });
});
