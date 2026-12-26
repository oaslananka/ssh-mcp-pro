import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const read = (name) =>
  readFileSync(new URL(`../../apps/browser-direct/${name}`, import.meta.url), "utf8");

let elements;
let stored;
let sent;
let requests;
let alreadyGranted;

function fakeElement() {
  return {
    hidden: false,
    checked: false,
    textContent: "",
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {} },
    append() {},
    add() {},
    replaceChildren() {},
    setAttribute() {},
    addEventListener() {},
    querySelectorAll: () => [],
  };
}

function storageArea(values) {
  return {
    get: async (keys) =>
      Object.fromEntries(
        [keys]
          .flat()
          .filter((key) => key in values)
          .map((key) => [key, values[key]]),
      ),
    set: async (next) => void Object.assign(values, next),
    remove: async (keys) => {
      for (const key of [keys].flat()) delete values[key];
    },
  };
}

async function openPopup() {
  elements = new Map();
  vi.resetModules();
  await import("../../apps/browser-direct/popup.js");
  await vi.waitFor(() =>
    expect(globalThis.document.getElementById("connect").onclick).toBeTruthy(),
  );
}

async function connect(checked) {
  const box = globalThis.document.getElementById("connectFullAccess");
  box.checked = checked;
  globalThis.document.getElementById("connect").onclick();
  await vi.waitFor(() => expect(sent).toContain("pair"));
}

beforeEach(() => {
  stored = {};
  sent = [];
  requests = [];
  alreadyGranted = false;
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, fakeElement());
    return elements.get(id);
  };
  vi.stubGlobal("document", {
    getElementById: el,
    querySelector: (selector) => el(selector.replace(/^#/u, "")),
    querySelectorAll: () => [],
    createElement: fakeElement,
    addEventListener() {},
  });
  vi.stubGlobal("location", { pathname: "/direct/popup.html", search: "" });
  vi.stubGlobal("Option", class {});
  const api = {
    runtime: {
      getManifest: () => ({
        optional_permissions: ["tabs", "cookies", "nativeMessaging"],
        optional_host_permissions: ["https://*/*"],
      }),
      getURL: (path) => `chrome-extension://test/${path}`,
      sendMessage: async (message) => {
        sent.push(message.type);
        return {};
      },
      onMessage: { addListener() {} },
    },
    permissions: {
      request: async (wanted) => {
        requests.push(wanted);
        return true;
      },
      contains: async () => alreadyGranted,
      remove: async () => true,
    },
    storage: {
      local: storageArea(stored),
      session: storageArea({}),
      onChanged: { addListener() {} },
    },
    tabs: { query: async () => [], create: async () => ({}) },
  };
  vi.stubGlobal("chrome", api);
  vi.stubGlobal("browser", api);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test("Full access starts clear, matching the privacy policy", () => {
  const box = read("popup.html").match(/<input id="connectFullAccess"[^>]*>/u)?.[0];
  expect(box).toBeTruthy();
  expect(box).not.toContain("checked");
});

test("connecting without Full access asks the browser for nothing extra", async () => {
  await openPopup();
  await connect(false);
  expect(requests).toEqual([]);
  expect(stored).toMatchObject({ fullAccess: false, accessDefault: "selected" });
});

test("a clear box wins over access left from an earlier pairing", async () => {
  stored.fullAccess = true;
  await openPopup();
  await connect(false);
  expect(stored.fullAccess).toBe(false);

  // The next popup must not turn it back on because the browser still has the permission.
  alreadyGranted = true;
  stored.alias = "Laptop";
  sent.length = 0;
  await openPopup();
  await vi.waitFor(() => expect(sent).toContain("diagnostics"));
  expect(stored.fullAccess).toBe(false);
});

test("ticking Full access requests it once and records it", async () => {
  await openPopup();
  await connect(true);
  expect(requests).toEqual([{ permissions: ["tabs", "cookies"], origins: ["https://*/*"] }]);
  expect(stored).toMatchObject({ fullAccess: true, accessDefault: "auto" });
  expect(stored).not.toHaveProperty("pairAfterGrant");
});
