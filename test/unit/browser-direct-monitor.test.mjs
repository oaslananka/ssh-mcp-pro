import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";

// The background worker imports files that only exist in a build (page-bridge, origins), and
// needs IndexedDB and a signed channel. Run the real worker, workspace and permission modules
// from a scratch copy whose storage, update and wire modules are small stand-ins.
const directory = mkdtempSync(join(tmpdir(), "ssh-mcp-direct-monitor-"));
for (const name of [
  "background.js",
  "workspace.js",
  "permissions.js",
  "site-review.js",
  "advanced.js",
  "inspect.js",
])
  copyFileSync(join("apps/browser-direct", name), join(directory, name));
writeFileSync(join(directory, "page-bridge.js"), "export {};\n");
writeFileSync(join(directory, "origins.js"), "export const browserUrlAllowed = () => true;\n");
writeFileSync(
  join(directory, "store.js"),
  'export const profile = async () => globalThis.unpaired ? undefined : ({ agentId: "agt_browser_x", alias: "Work", wsPath: "/ws" });\n',
);
writeFileSync(
  join(directory, "update.js"),
  "export const monitorStoreUpdates = () => ({ begin() {}, end() {} });\n",
);
writeFileSync(
  join(directory, "wire.js"),
  "export const createChannel = async () => ({ hello: async () => ({}), handle: async () => {} });\n" +
    "export const identity = async () => ({});\n",
);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// The worker trusts the monitor page that sits one level above its own directory.
const monitorUrl =
  new URL("../monitor.html", pathToFileURL(join(directory, "background.js"))).href +
  "?view=settings";
let local;
let session;
let onMessage;
let onInstalled;
let openPopup;
let createTab;
let sockets;

beforeEach(() => {
  vi.resetModules();
  local = { paused: false };
  session = {};
  sockets = [];
  openPopup = vi.fn(async () => {});
  createTab = vi.fn(async () => ({ id: 1 }));
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        sockets.push(this);
      }
      close() {
        this.closed = true;
      }
      send() {}
    },
  );
  const apiObject = {
    runtime: {
      id: "fixture",
      getManifest: () => ({ version: "1.40.3" }),
      getURL: (file) => "chrome-extension://fixture/" + file,
      onInstalled: {
        addListener: (fn) => {
          onInstalled = fn;
        },
      },
      onMessage: {
        addListener: (fn) => {
          onMessage = fn;
        },
      },
    },
    storage: {
      local: {
        get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, local[key]])),
        set: async (values) => Object.assign(local, values),
        remove: async () => {},
      },
      session: {
        get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, session[key]])),
        set: async (values) => Object.assign(session, values),
        remove: async () => {},
      },
    },
    action: { openPopup, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    tabs: { create: createTab, onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
    permissions: { onRemoved: { addListener() {} } },
    alarms: { create: async () => {}, onAlarm: { addListener() {} } },
  };
  vi.stubGlobal("chrome", apiObject);
  vi.stubGlobal("browser", undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function monitor(message) {
  return new Promise((resolve) => {
    const keep = onMessage(message, { id: "fixture", url: monitorUrl }, resolve);
    expect(keep).toBe(true);
  });
}

test("Settings can pause and then resume cloud browser access", async () => {
  await import(pathToFileURL(join(directory, "background.js")).href);
  await vi.waitFor(() => expect(sockets).toHaveLength(1));

  const paused = await monitor({ type: "direct.monitor.pause" });
  expect(paused).toMatchObject({ ok: true, paused: true, status: "Paused" });
  expect(local.paused).toBe(true);
  expect(sockets[0].closed).toBe(true);

  const resumed = await monitor({ type: "direct.monitor.resume" });
  expect(local.paused).toBe(false);
  expect(resumed).toMatchObject({ ok: true, paused: false });
  // A fresh live connection is opened without any popup or toolbar click.
  expect(sockets).toHaveLength(2);
  expect(sockets[1].closed).toBeUndefined();
});

test("a new install shows Connect browser without hunting for the icon", async () => {
  vi.stubGlobal("unpaired", true);
  await import(pathToFileURL(join(directory, "background.js")).href);
  onInstalled({ reason: "install" });
  await vi.waitFor(() => expect(openPopup).toHaveBeenCalledOnce());
  expect(createTab).not.toHaveBeenCalled();

  // Browsers that cannot open the popup by themselves get the illustrated step.
  openPopup.mockRejectedValueOnce(new Error("no active window"));
  onInstalled({ reason: "install" });
  await vi.waitFor(() =>
    expect(createTab).toHaveBeenCalledWith({
      url: "https://ssh-mcp-pro.oaslananka.dev/browser-setup#installed",
    }),
  );
});

test.each([
  ["update", true],
  ["install", undefined],
])("nothing opens on %s when it is not a first setup", async (reason, unpaired) => {
  vi.stubGlobal("unpaired", unpaired);
  await import(pathToFileURL(join(directory, "background.js")).href);
  onInstalled({ reason });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(openPopup).not.toHaveBeenCalled();
  expect(createTab).not.toHaveBeenCalled();
});
