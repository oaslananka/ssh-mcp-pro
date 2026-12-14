import {
  ExtensionSessionController,
  canonicalOrigin,
  originMatchesAllowlist,
} from "./session-core.js";
import {
  detectSensitivePageState,
  extractPageSnapshot,
  inspectOrClickElement,
  pressAllowedKeys,
  scrollPageBounded,
  typeIntoElement,
} from "./page-bridge.js";

const api = globalThis.browser ?? globalThis.chrome;
const NATIVE_HOST_NAME = "io.github.oaslananka.ssh_mcp_pro";
const PROTOCOL = "ssh-mcp-pro.browser.v1";

const controller = new ExtensionSessionController();
let nativePort = null;
let agentConnected = false;
let reconnectTimer = null;

function browserLabel() {
  const ua = globalThis.navigator?.userAgent || "";
  if (ua.includes("Firefox/")) return "firefox";
  if (ua.includes("Edg/")) return "edge";
  return "chrome";
}

function updateBadge() {
  const state = controller.getState();
  if (!api.action?.setBadgeText) return;
  if (state.pendingApproval) {
    api.action.setBadgeText({ text: "WAIT" });
    api.action.setBadgeBackgroundColor({ color: "#b45309" });
    return;
  }
  if (!state.active) {
    api.action.setBadgeText({ text: "" });
    return;
  }
  if (state.paused) {
    api.action.setBadgeText({ text: "PAUS" });
    api.action.setBadgeBackgroundColor({ color: "#475569" });
    return;
  }
  api.action.setBadgeText({ text: state.session.mode === "control" ? "CTRL" : "READ" });
  api.action.setBadgeBackgroundColor({
    color: state.session.mode === "control" ? "#0369a1" : "#15803d",
  });
}

function postNative(message) {
  if (!nativePort) return;
  try {
    nativePort.postMessage(message);
  } catch {
    agentConnected = false;
  }
}

function sendStatusToAgent() {
  const state = controller.getState();
  postNative({ type: "status", protocol: PROTOCOL, paused: !state.active || state.paused });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNative();
  }, 3_000);
}

function connectNative() {
  if (nativePort) return;
  try {
    nativePort = api.runtime.connectNative(NATIVE_HOST_NAME);
  } catch {
    agentConnected = false;
    scheduleReconnect();
    return;
  }
  nativePort.onMessage.addListener((message) => {
    void handleNativeMessage(message);
  });
  nativePort.onDisconnect.addListener(() => {
    nativePort = null;
    agentConnected = false;
    controller.stop("Native host disconnected");
    updateBadge();
    scheduleReconnect();
  });
  const state = controller.getState();
  postNative({
    type: "hello",
    protocol: PROTOCOL,
    browser: { name: browserLabel() },
    paused: !state.active || state.paused,
  });
}

async function execInTab(tabId, func, args = []) {
  const results = await api.scripting.executeScript({ target: { tabId }, func, args });
  return results?.[0]?.result;
}

function fail(message, code = "POLICY_DENIED") {
  return Object.assign(new Error(message), { code });
}

async function handleScreenshot(session, tab) {
  const check = await execInTab(session.tabId, detectSensitivePageState, []);
  if (check?.sensitiveVisible) {
    throw fail("Screenshot blocked because a password or sensitive field is visible");
  }
  await api.tabs.update(session.tabId, { active: true });
  const dataUrl = await api.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const base64 = dataUrl.replace(/^data:image\/png;base64,/u, "");
  if (base64.length > 700_000) throw fail("Screenshot exceeds safe transfer size");
  return {
    tab_id: session.tabId,
    origin: session.origin,
    title: tab.title || session.title,
    image: { data: base64, mime_type: "image/png" },
  };
}

async function handleNavigate(args, authority, session) {
  const targetUrl = typeof args?.url === "string" ? args.url : "";
  const targetOrigin = canonicalOrigin(targetUrl);
  if (!targetOrigin || !originMatchesAllowlist(targetUrl, authority.allowed_origins)) {
    throw fail("Navigation target origin is not allowed by device policy");
  }
  if (targetOrigin !== session.origin) {
    const decision = await controller.requestApproval({
      op: "tab.navigate",
      summary: `Navigate shared tab to ${targetOrigin}`,
      origin: targetOrigin,
    });
    updateBadge();
    if (!decision.approved) throw fail(decision.reason || "Navigation denied locally");
    session.origin = targetOrigin;
  }
  controller.rotateDocumentToken();
  await api.tabs.update(session.tabId, { url: targetUrl });
  return { tab_id: session.tabId, url: targetUrl, origin: targetOrigin };
}

async function handleClick(args, session) {
  const ref = typeof args?.ref === "string" ? args.ref : "";
  const probe = await execInTab(session.tabId, inspectOrClickElement, [
    ref,
    session.documentToken,
    false,
  ]);
  if (!probe?.ok) throw fail(probe?.message || "Click denied", probe?.code);
  if (!probe.requiresConfirmation) return probe;
  updateBadge();
  const decision = await controller.requestApproval({
    op: "page.click",
    summary: probe.summary,
    origin: session.origin,
  });
  updateBadge();
  if (!decision.approved) throw fail(decision.reason || "Consequential click denied locally");
  const clicked = await execInTab(session.tabId, inspectOrClickElement, [
    ref,
    session.documentToken,
    true,
  ]);
  if (!clicked?.ok) throw fail(clicked?.message || "Click failed after approval", clicked?.code);
  return clicked;
}

async function runScriptCheck(tabId, func, args, fallbackMessage) {
  const res = await execInTab(tabId, func, args);
  if (!res?.ok) throw fail(res?.message || fallbackMessage, res?.code);
  return res;
}

async function runAuthorizedOp(op, args, authority, session, tab) {
  switch (op) {
    case "tabs.list":
      return {
        tabs: [
          {
            tab_id: session.tabId,
            title: tab.title || session.title,
            url: tab.url,
            origin: session.origin,
            mode: session.mode,
            active: Boolean(tab.active),
          },
        ],
      };
    case "tab.activate":
      await api.tabs.update(session.tabId, { active: true });
      return { tab_id: session.tabId, activated: true, origin: session.origin };
    case "page.read":
      return execInTab(session.tabId, extractPageSnapshot, [session.documentToken, 16_000, 64]);
    case "tab.screenshot":
      return handleScreenshot(session, tab);
    case "tab.navigate":
      return handleNavigate(args, authority, session);
    case "page.click":
      return handleClick(args, session);
    case "page.type":
      return runScriptCheck(
        session.tabId,
        typeIntoElement,
        [String(args?.ref || ""), session.documentToken, String(args?.text || "")],
        "Type denied",
      );
    case "page.keys":
      return runScriptCheck(
        session.tabId,
        pressAllowedKeys,
        [session.documentToken, args?.keys ?? []],
        "Key input denied",
      );
    case "page.scroll":
      return runScriptCheck(
        session.tabId,
        scrollPageBounded,
        [session.documentToken, args?.delta_x ?? 0, args?.delta_y ?? 400],
        "Scroll denied",
      );
    default:
      throw fail("Unsupported browser operation");
  }
}

async function handleNativeMessage(message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "bridge.ready") {
    agentConnected = message.available === true;
    sendStatusToAgent();
    return;
  }
  if (message.type === "bridge.revoke") {
    controller.stop("Revoked by agent");
    updateBadge();
    sendStatusToAgent();
    return;
  }
  if (message.type !== "request" || typeof message.id !== "string") return;
  try {
    const state = controller.getState();
    const tab = state.session ? await api.tabs.get(state.session.tabId).catch(() => null) : null;
    const requestedTabId = typeof message.args?.tab_id === "number" ? message.args.tab_id : undefined;
    const auth = controller.authorize(message.op, message.authority, requestedTabId, tab?.url);
    if (!auth.ok || !tab) {
      postNative({
        type: "response",
        protocol: PROTOCOL,
        id: message.id,
        ok: false,
        error: { code: auth.code || "POLICY_DENIED", message: auth.message || "Tab unavailable" },
      });
      return;
    }
    const result = await runAuthorizedOp(
      message.op,
      message.args || {},
      message.authority,
      auth.session,
      tab,
    );
    postNative({ type: "response", protocol: PROTOCOL, id: message.id, ok: true, result });
  } catch (error) {
    postNative({
      type: "response",
      protocol: PROTOCOL,
      id: message.id,
      ok: false,
      error: {
        code: error?.code === "CAPABILITY_DENIED" ? "CAPABILITY_DENIED" : "POLICY_DENIED",
        message: error instanceof Error ? error.message.slice(0, 200) : "Browser action failed",
      },
    });
  } finally {
    updateBadge();
  }
}

async function handlePopupCommand(message) {
  switch (message?.type) {
    case "session.status":
      if (!nativePort) connectNative();
      return { ok: true, agentConnected, ...controller.getState() };
    case "session.share": {
      const tabs = await api.tabs.query({ active: true, currentWindow: true });
      const tab = tabs?.[0];
      if (!tab || typeof tab.id !== "number") return { ok: false, error: "No active tab to share" };
      const next = controller.startShare({
        tabId: tab.id,
        url: tab.url,
        title: tab.title,
        mode: message.mode,
        durationMs: message.durationMs,
      });
      updateBadge();
      sendStatusToAgent();
      return { ok: true, agentConnected, ...next };
    }
    case "session.pause":
    case "session.resume":
    case "session.stop": {
      const next =
        message.type === "session.pause"
          ? controller.pause()
          : message.type === "session.resume"
            ? controller.resume()
            : controller.stop("Stopped by user");
      updateBadge();
      sendStatusToAgent();
      return { ok: true, agentConnected, ...next };
    }
    case "approval.decide": {
      const handled = controller.decideApproval(message.id, Boolean(message.approved));
      updateBadge();
      return { ok: handled, agentConnected, ...controller.getState() };
    }
    default:
      return { ok: false, error: "Unknown popup command" };
  }
}

api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "loading") {
    if (controller.handleTabUpdated(tabId, changeInfo.url ?? tab?.url, changeInfo.title ?? tab?.title)) {
      updateBadge();
      sendStatusToAgent();
    }
  }
});

api.tabs.onRemoved.addListener((tabId) => {
  if (controller.handleTabRemoved(tabId)) {
    updateBadge();
    sendStatusToAgent();
  }
});

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== api.runtime.id) return false;
  void handlePopupCommand(message)
    .then((result) => sendResponse(result))
    .catch((error) =>
      sendResponse({ ok: false, error: error instanceof Error ? error.message : "Operation failed" }),
    );
  return true;
});

connectNative();
updateBadge();
