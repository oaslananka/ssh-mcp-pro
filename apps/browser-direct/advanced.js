// Full-control tools. The caller must already have checked the server grant,
// the pause switch and the profile's local Full access switch.
import { INSPECT_TOOLS, createInspector } from "./inspect.js";

export const ADVANCED_TOOLS = new Set([
  "browser_close_tab",
  "browser_api",
  "browser_cdp",
  ...INSPECT_TOOLS,
]);

// Keep in step with BROWSER_API_NAMESPACES in src/remote/mcp-tools-browser.ts.
const NAMESPACES = new Set([
  "tabs",
  "windows",
  "tabGroups",
  "cookies",
  "downloads",
  "history",
  "bookmarks",
  "sessions",
  "readingList",
  "webNavigation",
  "scripting",
  "search",
  "topSites",
  "browsingData",
  "contentSettings",
  "notifications",
  "idle",
  "system",
  "management",
  "contextualIdentities",
  "find",
  "i18n",
]);

// Never let an AI switch off, remove or relaunch other extensions or this one.
const BLOCKED_METHODS = new Set([
  "management.uninstall",
  "management.uninstallSelf",
  "management.setEnabled",
  "management.launchApp",
  "management.createAppShortcut",
  "management.setLaunchType",
  "management.generateAppForLink",
]);
// Commands that would end the whole browser rather than act on a tab.
const BLOCKED_CDP = new Set(["Browser.close", "Browser.crash", "Browser.crashGpuProcess"]);
const EVENT_SEGMENT = /^(on[A-Z]|(add|remove)Listener$|hasListeners?$|(add|remove|get)Rules$)/u;
const UNSAFE_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const CDP_VERSION = "1.3";

// Only properties the browser put on the API object itself; never Object.prototype members.
function ownProperty(object, name) {
  return Object.hasOwn(object, name) ? Reflect.get(object, name) : undefined;
}

function reject(message) {
  throw new Error(message);
}

function integerId(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) reject(`${label} must be a non-negative integer`);
  return value;
}

// Round-trips through JSON so the result is exactly what the wire can carry.
function jsonSafe(value) {
  if (value === undefined) return null;
  return JSON.parse(
    JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? String(item) : item)),
  );
}

export function createAdvanced(api) {
  const attached = new Set();

  function resolveMethod(namespace, method) {
    if (!NAMESPACES.has(namespace)) reject(`Unknown namespace ${namespace}`);
    if (BLOCKED_METHODS.has(`${namespace}.${method}`)) reject("This method is not available");
    const segments = method.split(".");
    if (segments.some((segment) => UNSAFE_SEGMENTS.has(segment))) reject("Invalid method");
    // Events (onUpdated.addListener and friends) cannot deliver anything back over a one-shot call.
    if (segments.some((segment) => EVENT_SEGMENT.test(segment))) reject("Events are not supported");
    let parent = ownProperty(api, namespace);
    if (!parent) reject(`${namespace} is not available in this browser or its permission is off`);
    for (const segment of segments.slice(0, -1)) {
      parent = ownProperty(parent, segment);
      if (!parent || typeof parent !== "object") reject(`Unknown method ${namespace}.${method}`);
    }
    const name = segments.at(-1);
    const fn = ownProperty(parent, name);
    // Event objects (addListener and friends) are objects, so they are refused here.
    if (typeof fn !== "function") reject(`Unknown method ${namespace}.${method}`);
    return { parent, fn };
  }

  async function callApi(args) {
    const namespace = typeof args.namespace === "string" ? args.namespace : "";
    const method = typeof args.method === "string" ? args.method : "";
    const list = args.args === undefined ? [] : args.args;
    if (!Array.isArray(list) || list.length > 8) reject("args must be an array of up to 8 items");
    const { parent, fn } = resolveMethod(namespace, method);
    const result = await fn.apply(parent, list);
    return { namespace, method, result: jsonSafe(result) };
  }

  // Capture and emulation need the debugger to stay attached between calls.
  const holds = new Map();

  async function ensureAttached(tabId) {
    if (!api.debugger) reject("The debugger is not available in this browser");
    if (attached.has(tabId)) return;
    try {
      await api.debugger.attach({ tabId }, CDP_VERSION);
    } catch (error) {
      // Another client of ours may already own it; anything else is a real failure.
      if (!/already attached/iu.test(String(error?.message))) throw error;
    }
    attached.add(tabId);
  }

  async function detach(tabId) {
    attached.delete(tabId);
    try {
      await api.debugger.detach({ tabId });
    } catch {
      // The tab may already be gone.
    }
  }

  // Detaches unless a capture or emulation still needs the tab.
  function release(tabId) {
    return holds.has(tabId) ? Promise.resolve() : detach(tabId);
  }

  function hold(tabId, reason) {
    holds.set(tabId, (holds.get(tabId) ?? new Set()).add(reason));
  }

  function unhold(tabId, reason) {
    const reasons = holds.get(tabId);
    reasons?.delete(reason);
    if (reasons?.size === 0) holds.delete(tabId);
  }

  const inspector = createInspector({
    attach: ensureAttached,
    send: async (tabId, method, params = {}) => api.debugger.sendCommand({ tabId }, method, params),
    hold,
    unhold,
    release,
  });
  api.debugger?.onEvent?.addListener((source, method, params) => {
    if (Number.isSafeInteger(source?.tabId)) inspector.onEvent(source.tabId, method, params ?? {});
  });

  function forget(tabId) {
    attached.delete(tabId);
    holds.delete(tabId);
    inspector.forget(tabId);
  }
  // The user can cancel debugging from the browser's banner, or the tab can close.
  api.debugger?.onDetach?.addListener((source) => {
    if (Number.isSafeInteger(source?.tabId)) forget(source.tabId);
  });

  async function callCdp(args) {
    const tabId = integerId(args.tab_id, "tab_id");
    const method = typeof args.method === "string" ? args.method : "";
    if (
      !/^[A-Z][A-Za-z0-9]{0,63}\.[a-z][A-Za-z0-9]{0,63}$/u.test(method) ||
      BLOCKED_CDP.has(method)
    )
      reject("Unsupported DevTools command");
    const params = args.params === undefined ? {} : args.params;
    if (params === null || typeof params !== "object" || Array.isArray(params))
      reject("params must be an object");
    await ensureAttached(tabId);
    try {
      const result = await api.debugger.sendCommand({ tabId }, method, params);
      return { method, result: jsonSafe(result) };
    } finally {
      if (args.keep_attached !== true) await release(tabId);
    }
  }

  async function closeTab(args) {
    const tabId = integerId(args.tab_id, "tab_id");
    await api.tabs.remove(tabId);
    forget(tabId);
    return { tab_id: tabId, closed: true };
  }

  return {
    run(tool, args) {
      if (tool === "browser_api") return callApi(args);
      if (tool === "browser_cdp") return callCdp(args);
      if (tool === "browser_close_tab") return closeTab(args);
      if (INSPECT_TOOLS.has(tool)) return inspector.run(tool, args);
      return Promise.reject(new Error("Not permitted"));
    },
    // Tabs we attached to must be released if the browser closes the session.
    forget,
    attachedCount: () => attached.size,
  };
}
