import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

let click;
let button;
let output;
let tabs;
let scripting;
const chosen = {
  id: 7,
  active: true,
  incognito: false,
  url: "http://127.0.0.1:5321/demo",
};

beforeEach(async () => {
  vi.resetModules();
  click = undefined;
  button = {
    disabled: false,
    addEventListener(type, callback) {
      if (type === "click") click = callback;
    },
  };
  output = { textContent: "" };
  globalThis.document = {
    querySelector(selector) {
      return selector === "#read" ? button : output;
    },
  };
  tabs = {
    query: vi.fn(async () => [{ ...chosen }]),
    get: vi.fn(async () => ({ ...chosen })),
  };
  scripting = {
    executeScript: vi.fn(async () => [
      {
        frameId: 0,
        result: {
          ok: true,
          origin: "http://127.0.0.1:5321",
          title: "Public research fixture",
          entries: ["Public heading", "Public text"],
          truncated: false,
        },
      },
    ]),
  };
  globalThis.chrome = { tabs, scripting };
  await import("../../apps/browser-extension/local-read-popup.js");
});

afterEach(() => {
  delete globalThis.document;
  delete globalThis.chrome;
  delete globalThis.browser;
  vi.restoreAllMocks();
});

async function press(trusted = true) {
  click({ isTrusted: trusted });
  await new Promise((resolve) => setImmediate(resolve));
}

describe("local-only explicit tab reader", () => {
  test("does nothing before a trusted button gesture", async () => {
    await press(false);
    expect(tabs.query).not.toHaveBeenCalled();
    expect(scripting.executeScript).not.toHaveBeenCalled();
    expect(output.textContent).toBe("");
  });
  test("renders a bounded summary only inside its local popup", async () => {
    await press();
    expect(tabs.query).toHaveBeenCalledWith({ active: true, currentWindow: true });
    expect(scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: chosen.id, allFrames: false },
      func: expect.any(Function),
    });
    expect(output.textContent).toContain("Public heading");
    expect(output.textContent).toContain("Local preview only");
    expect(output.textContent).not.toContain("demo");
    expect(button.disabled).toBe(false);
  });
  test("rejects changed tab URLs after injection", async () => {
    tabs.get
      .mockResolvedValueOnce({ ...chosen })
      .mockResolvedValueOnce({ ...chosen, url: "https://other.example/private" });
    await press();
    expect(scripting.executeScript).toHaveBeenCalledOnce();
    expect(output.textContent).toContain("No local page preview");
    expect(output.textContent).not.toContain("Public heading");
  });
  test("rejects incognito, ineligible URLs and missing temporary active-tab grants", async () => {
    for (const change of [
      { incognito: true },
      { url: "file:///secret" },
      { url: undefined },
      { active: false },
    ]) {
      tabs.query.mockResolvedValueOnce([{ ...chosen, ...change }]);
      await press();
      expect(output.textContent).toContain("No local page preview");
    }
    expect(scripting.executeScript).not.toHaveBeenCalled();
  });
  test("fails closed on sensitive-page refusal, extension errors and fake results", async () => {
    scripting.executeScript.mockResolvedValueOnce([
      {
        frameId: 0,
        result: {
          ok: false,
          reason: "SENSITIVE_PAGE",
        },
      },
    ]);
    await press();
    expect(output.textContent).toContain("No local page preview");
    scripting.executeScript.mockRejectedValueOnce(new Error("private browser secret"));
    await press();
    expect(output.textContent).not.toContain("private browser secret");
    scripting.executeScript.mockResolvedValueOnce([
      {
        frameId: 0,
        result: {
          ok: true,
          origin: "http://127.0.0.1:5321",
          entries: ["A".repeat(5000)],
          title: "Invalid",
          truncated: false,
        },
      },
    ]);
    await press();
    expect(output.textContent).not.toContain("A".repeat(300));
  });
});
