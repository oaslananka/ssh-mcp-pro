import { afterEach, describe, expect, test, vi } from "vitest";

afterEach(() => {
  delete globalThis.document;
  delete globalThis.browser;
  delete globalThis.chrome;
  vi.resetModules();
  vi.restoreAllMocks();
});

function setup() {
  const output = { textContent: "" };
  let handleClick;
  const button = {
    disabled: false,
    addEventListener(type, callback) {
      if (type === "click") handleClick = callback;
    },
  };
  globalThis.document = {
    querySelector(selector) {
      return selector === "#check" ? button : output;
    },
  };
  return { button, output, click: (trusted = true) => handleClick({ isTrusted: trusted }) };
}

describe("status-only popup event handling", () => {
  test("Firefox resolves a content-free status check without browser access", async () => {
    const ui = setup();
    const sendMessage = vi.fn(async () => ({ connected: true, browserAccess: false }));
    globalThis.browser = { runtime: { sendMessage } };
    await import("../../apps/browser-extension/status-popup.js");
    ui.click(false);
    expect(sendMessage).not.toHaveBeenCalled();
    ui.click(true);
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledWith({ type: "localAgent.check" });
    expect(ui.output.textContent).toContain("Browser access is not enabled");
    expect(ui.button.disabled).toBe(false);
  });

  test("Firefox rejection is handled and the button remains usable", async () => {
    const ui = setup();
    const sendMessage = vi.fn(() => Promise.reject(new Error("private detail")));
    globalThis.browser = { runtime: { sendMessage } };
    await import("../../apps/browser-extension/status-popup.js");
    ui.click();
    await Promise.resolve();
    expect(ui.output.textContent).toContain("Local agent unavailable");
    expect(ui.output.textContent).not.toContain("private detail");
    expect(ui.button.disabled).toBe(false);
  });

  test("Chromium callback reports unavailable status without revealing runtime errors", async () => {
    const ui = setup();
    const runtime = {
      sendMessage(message, callback) {
        expect(message).toEqual({ type: "localAgent.check" });
        runtime.lastError = { message: "private detail" };
        callback(undefined);
      },
      lastError: undefined,
    };
    globalThis.chrome = { runtime };
    await import("../../apps/browser-extension/status-popup.js");
    ui.click();
    expect(ui.output.textContent).toContain("Local agent unavailable");
    expect(ui.output.textContent).not.toContain("private detail");
    expect(ui.button.disabled).toBe(false);
  });
});
