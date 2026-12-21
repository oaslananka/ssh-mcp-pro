import { handleMonitorCommand } from "./monitor-command.js";
import { createActivityLog } from "./activity.js";
import {
  ExtensionSessionController,
  canonicalOrigin,
  originMatchesAllowlist,
} from "./session-core.js";
import {
  extractPageSnapshot,
  inspectOrClickElement,
  pressAllowedKeys,
  scrollPageBounded,
  typeIntoElement,
} from "./page-bridge.js";

const api = globalThis.browser ?? globalThis.chrome;
const NATIVE_HOST_NAME = "io.github.oaslananka.ssh_mcp_pro";
const PROTOCOL = "ssh-mcp-pro.browser.v1";

const DIAGNOSTIC_REASONS = new Set([
  "agent_not_enrolled",
  "agent_offline",
  "bridge_disabled",
  "browser_policy_disabled",
  "host_version_mismatch",
  "host_acl_unsafe",
  "agent_unavailable",
]);
const controller = new ExtensionSessionController();
const activity = createActivityLog();
let nativePort = null;
let agentConnected = false;
let connectionStatus = "connecting";
let portDiagnostic = null;
let reconnectTimer = null;
let reportedPaused = null;

function browserLabel() {
  const ua = globalThis.navigator?.userAgent || "";
  if (ua.includes("Firefox/")) return "firefox";
  if (ua.includes("Edg/")) return "edge";
  return "chrome";
}

function syncSharingState() {
  const state = controller.getState();
  if (!state.active) activity.clear();
  sendStatusToAgent(state);
  renderBadge(state);
  return state;
}

// The shared tab takes badge priority while it is active.
globalThis.sshNativeSharing = () => controller.getState().active;
function renderBadge(state) {
  if (!api.action?.setBadgeText) return;
  if (state.pendingApproval) {
    api.action.setBadgeText({ text: "WAIT" });
    api.action.setBadgeBackgroundColor({ color: "#b45309" });
    return;
  }
  if (!state.active) {
    if (api.storage?.session) {
      void api.storage.session.get(["status"]).then(({ status }) => {
        const requested = globalThis.sshSiteReview?.();
        if (!controller.getState().active)
          api.action.setBadgeText({
            text:
              status === "Connected" ? (requested ? "?" : "ON") : status === "Paused" ? "II" : "",
          });
      });
    } else api.action.setBadgeText({ text: "" });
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
  if (!nativePort) return false;
  try {
    nativePort.postMessage(message);
    return true;
  } catch {
    agentConnected = false;
    return false;
  }
}

function sendStatusToAgent(state) {
  const paused = !state.active || state.paused;
  if (!agentConnected || paused === reportedPaused) return;
  if (postNative({ type: "status", protocol: PROTOCOL, paused })) {
    reportedPaused = paused;
  }
}

function scheduleReconnect() {
  const unavailable = connectionStatus === "host_missing" || connectionStatus === "host_forbidden";
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(
    () => {
      reconnectTimer = null;
      connectNative();
    },
    unavailable ? 60_000 : 3_000,
  );
}

function nativeFailure(message) {
  const text = typeof message === "string" ? message.slice(0, 256).toLowerCase() : "";
  if (text.includes("host not found") || text.includes("no such native application"))
    return "host_missing";
  if (text.includes("forbidden") || text.includes("not allowed") || text.includes("access denied"))
    return "host_forbidden";
  return "disconnected";
}

function connectNative() {
  if (nativePort || reconnectTimer) return;
  // Local sharing is opt-in: until the user grants the optional permissions the
  // native messaging API does not exist, so do not retry in a loop.
  if (typeof api.runtime.connectNative !== "function") {
    agentConnected = false;
    connectionStatus = "permission_needed";
    return;
  }
  if (connectionStatus === "disconnected" || connectionStatus === "permission_needed")
    connectionStatus = "connecting";
  portDiagnostic = null;
  try {
    nativePort = api.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (error) {
    agentConnected = false;
    connectionStatus = nativeFailure(error?.message);
    scheduleReconnect();
    return;
  }
  nativePort.onMessage.addListener((message) => {
    void handleNativeMessage(message);
  });
  const port = nativePort;
  nativePort.onDisconnect.addListener(() => {
    // Chromium exposes lastError only inside this callback. Reading it prevents
    // unchecked runtime.lastError noise. Firefox reports the error on the port.
    // Export only the fixed diagnostic category, never the native error text.
    const error = api.runtime.lastError?.message ?? port.error?.message;
    if (nativePort !== port) return;
    connectionStatus = portDiagnostic ?? nativeFailure(error);
    portDiagnostic = null;
    nativePort = null;
    agentConnected = false;
    reportedPaused = null;
    controller.stop("Native host disconnected");
    activity.clear();
    syncSharingState();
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

function execInTab(tabId, func, args = []) {
  return api.scripting.executeScript({ target: { tabId }, world: "ISOLATED", func, args }).then(
    (results) => results?.[0]?.result,
    () => undefined,
  );
}

function fail(message, code = "POLICY_DENIED") {
  return Object.assign(new Error(message), { code });
}

function handleScreenshot() {
  // captureVisibleTab targets the active window tab, not a stable document ID.
  // Never return a potentially unrelated tab or an unverified image.
  throw fail(
    "Browser screenshots are disabled until safe exact-tab capture is available",
    "CAPABILITY_DENIED",
  );
}

async function handleNavigate(args, authority, session, revalidate) {
  const targetUrl = typeof args?.url === "string" ? args.url : "";
  const targetOrigin = canonicalOrigin(targetUrl);
  if (!targetOrigin || !originMatchesAllowlist(targetUrl, authority.allowed_origins)) {
    throw fail("Navigation target origin is not allowed by device policy");
  }
  const changesOrigin = targetOrigin !== session.origin;
  if (changesOrigin) {
    const pending = controller.requestApproval({
      op: "tab.navigate",
      summary:
        "Navigate shared tab to " + targetOrigin + " (sharing ends; share the new site locally)",
      origin: targetOrigin,
    });
    syncSharingState();
    const decision = await pending;
    syncSharingState();
    if (!decision.approved) throw fail(decision.reason || "Navigation denied locally");
  }
  await revalidate();
  if (changesOrigin) {
    // Approval permits navigation, not ongoing access to a different origin.
    // Stop before dispatch so a rejected update cannot corrupt the sharing grant.
    controller.stop("Cross-origin navigation approved; share the new site locally");
    syncSharingState();
  } else {
    controller.rotateDocumentToken();
  }
  await api.tabs.update(session.tabId, { url: targetUrl });
  return { tab_id: session.tabId, url: targetUrl, origin: targetOrigin };
}

async function handleClick(args, session, revalidate) {
  const ref = typeof args?.ref === "string" ? args.ref : "";
  const probe = await execInTab(session.tabId, inspectOrClickElement, [
    ref,
    session.documentToken,
    false,
  ]);
  if (!probe?.ok) throw fail(probe?.message || "Click denied", probe?.code);
  await revalidate();
  if (typeof probe.fingerprint !== "string" || !probe.fingerprint)
    throw fail("Missing click target proof");
  let approved = false;
  if (probe.requiresConfirmation) {
    const pending = controller.requestApproval({
      op: "page.click",
      summary: probe.summary,
      origin: session.origin,
    });
    syncSharingState();
    const decision = await pending;
    syncSharingState();
    if (!decision.approved) throw fail(decision.reason || "Consequential click denied locally");
    approved = true;
    await revalidate();
  }
  const clicked = await execInTab(session.tabId, inspectOrClickElement, [
    ref,
    session.documentToken,
    true,
    probe.fingerprint,
    approved,
  ]);
  if (!clicked?.ok) throw fail(clicked?.message || "Click failed after approval", clicked?.code);
  return clicked;
}

async function runScriptCheck(tabId, func, args, fallbackMessage) {
  const res = await execInTab(tabId, func, args);
  if (!res?.ok) throw fail(res?.message || fallbackMessage, res?.code);
  return res;
}

const OP_HANDLERS = new Map([
  [
    "tabs.list",
    async (_args, _authority, session, tab) => ({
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
    }),
  ],
  [
    "tab.activate",
    async (_args, _authority, session) => {
      await api.tabs.update(session.tabId, { active: true });
      return { tab_id: session.tabId, activated: true, origin: session.origin };
    },
  ],
  [
    "page.read",
    (_args, _authority, session) =>
      execInTab(session.tabId, extractPageSnapshot, [session.documentToken, 16_000, 64]),
  ],
  ["tab.screenshot", handleScreenshot],
  [
    "tab.navigate",
    (args, authority, session, _tab, revalidate) =>
      handleNavigate(args, authority, session, revalidate),
  ],
  [
    "page.click",
    (args, _authority, session, _tab, revalidate) => handleClick(args, session, revalidate),
  ],
  [
    "page.type",
    (args, _authority, session) =>
      runScriptCheck(
        session.tabId,
        typeIntoElement,
        [String(args?.ref || ""), session.documentToken, String(args?.text || "")],
        "Type denied",
      ),
  ],
  [
    "page.keys",
    (args, _authority, session) =>
      runScriptCheck(
        session.tabId,
        pressAllowedKeys,
        [session.documentToken, [args?.key]],
        "Key input denied",
      ),
  ],
  [
    "page.scroll",
    (args, _authority, session) =>
      runScriptCheck(
        session.tabId,
        scrollPageBounded,
        [session.documentToken, args?.delta_x ?? 0, args?.delta_y ?? 400],
        "Scroll denied",
      ),
  ],
]);

async function handleBridgeRequest(message) {
  const port = nativePort;
  const requestToken = controller.getState().session?.documentToken;
  try {
    const state = controller.getState();
    const tab = state.session ? await api.tabs.get(state.session.tabId).catch(() => null) : null;
    const current = controller.getState();
    if (
      !state.session ||
      !current.session ||
      current.paused ||
      nativePort !== port ||
      current.session.documentToken !== state.session.documentToken
    ) {
      throw fail("Sharing changed before the browser request could start");
    }
    if (!tab || tab.incognito) throw fail("Shared tab is unavailable or private");
    const requestedTabId =
      typeof message.args?.tab_id === "number" ? message.args.tab_id : undefined;
    const auth = controller.authorize(message.op, message.authority, requestedTabId, tab?.url);
    if (!auth.ok) {
      if (requestToken && controller.getState().session?.documentToken === requestToken)
        activity.record(message.op, "blocked");
      postNative({
        type: "response",
        protocol: PROTOCOL,
        id: message.id,
        ok: false,
        error: { code: auth.code || "POLICY_DENIED", message: auth.message || "Tab unavailable" },
      });
      return;
    }
    const handler = OP_HANDLERS.get(message.op);
    if (!handler) throw fail("Unsupported browser operation");
    const documentToken = auth.session.documentToken;
    const sharedOrigin = auth.session.origin;
    const sharedTab = auth.session.tabId;
    const revalidate = async () => {
      const liveTab = await api.tabs.get(sharedTab).catch(() => null);
      const live = controller.getState();
      if (
        !liveTab ||
        liveTab.incognito ||
        !live.session ||
        live.paused ||
        live.session.tabId !== sharedTab ||
        live.session.documentToken !== documentToken ||
        canonicalOrigin(liveTab.url) !== sharedOrigin ||
        nativePort !== port
      ) {
        throw fail("Sharing changed before the browser operation could continue");
      }
      const check = controller.authorize(message.op, message.authority, sharedTab, liveTab.url);
      if (!check.ok) throw fail(check.message, check.code);
    };
    const result = await handler(
      message.args || {},
      message.authority,
      auth.session,
      tab,
      revalidate,
    );
    if (message.op === "page.read" || message.op === "tabs.list") {
      const liveTab = await api.tabs.get(auth.session.tabId).catch(() => null);
      const liveState = controller.getState();
      if (
        !liveTab ||
        liveTab.incognito ||
        !liveState.session ||
        liveState.paused ||
        liveState.session.documentToken !== documentToken ||
        nativePort !== port ||
        canonicalOrigin(liveTab.url) !== sharedOrigin ||
        (message.op === "page.read" && (!result || result.origin !== sharedOrigin))
      ) {
        throw fail("Sharing changed before the browser result could be returned");
      }
    }
    if (nativePort === port) {
      if (controller.getState().session?.documentToken === documentToken)
        activity.record(message.op, "completed");
      postNative({ type: "response", protocol: PROTOCOL, id: message.id, ok: true, result });
    }
  } catch (error) {
    if (nativePort !== port) return;
    if (requestToken && controller.getState().session?.documentToken === requestToken)
      activity.record(message.op, "blocked");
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
    syncSharingState();
  }
}

async function handleNativeMessage(message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "bridge.diagnostic") {
    const reason =
      typeof message.reason === "string" && DIAGNOSTIC_REASONS.has(message.reason)
        ? message.reason
        : "agent_unavailable";
    portDiagnostic = reason;
    agentConnected = false;
    connectionStatus = reason;
    controller.stop("Agent bridge unavailable");
    activity.clear();
    reportedPaused = null;
    syncSharingState();
    return;
  }
  if (message.type === "bridge.ready") {
    portDiagnostic = null;
    agentConnected = message.available === true;
    connectionStatus = agentConnected ? "connected" : "agent_unavailable";
    if (!agentConnected) {
      controller.stop("Agent bridge unavailable");
      activity.clear();
    }
    reportedPaused = null;
    syncSharingState();
    return;
  }
  if (message.type === "bridge.revoke") {
    controller.stop("Revoked by agent");
    activity.clear();
    syncSharingState();
    return;
  }
  if (message.type === "request" && typeof message.id === "string") {
    await handleBridgeRequest(message);
  }
}

function applySessionToggle(type) {
  if (type === "session.pause") return controller.pause();
  if (type === "session.resume") return controller.resume();
  activity.clear();
  return controller.stop("Stopped by user");
}

async function handlePopupCommand(message) {
  try {
    if (message?.type === "session.status") {
      if (!nativePort) connectNative();
      return { ok: true, agentConnected, connectionStatus, ...syncSharingState() };
    }
    if (message?.type === "session.share") {
      if (!agentConnected) return { ok: false, error: "Connect SSH MCP Pro first" };
      if (
        !Number.isInteger(message.tabId) ||
        message.tabId < 0 ||
        typeof message.tabUrl !== "string"
      )
        return { ok: false, error: "No eligible active tab to share" };
      // The popup has a current window; the background worker may not.
      // Re-read only the exact selection, never fall back to another active tab.
      const tab = await api.tabs.get(message.tabId).catch(() => null);
      if (
        !tab ||
        tab.id !== message.tabId ||
        !tab.active ||
        tab.incognito ||
        tab.url !== message.tabUrl
      )
        return { ok: false, error: "Selected tab changed or is unavailable; share it again" };
      const next = controller.startShare({
        tabId: tab.id,
        url: tab.url,
        title: tab.title,
        mode: message.mode,
      });
      activity.clear();
      syncSharingState();
      return { ok: true, agentConnected, connectionStatus, ...next };
    }
    if (
      message?.type === "session.pause" ||
      message?.type === "session.resume" ||
      message?.type === "session.stop"
    ) {
      const next = applySessionToggle(message.type);
      syncSharingState();
      return { ok: true, agentConnected, connectionStatus, ...next };
    }
    if (message?.type === "approval.decide") {
      const handled = controller.decideApproval(message.id, Boolean(message.approved));
      syncSharingState();
      return { ok: handled, agentConnected, connectionStatus, ...controller.getState() };
    }
    return { ok: false, error: "Unknown popup command" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Operation failed" };
  }
}

api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "loading") {
    if (
      controller.handleTabUpdated(tabId, changeInfo.url ?? tab?.url, changeInfo.title ?? tab?.title)
    ) {
      if (!controller.getState().active) activity.clear();
      syncSharingState();
    }
  }
});

api.tabs.onRemoved.addListener((tabId) => {
  if (controller.handleTabRemoved(tabId)) {
    activity.clear();
    syncSharingState();
  }
});

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== api.runtime.id) return false;
  if (sender.url?.split(/[?#]/u)[0] === api.runtime.getURL("monitor.html")) {
    // The direct extension listener owns cloud commands; do not answer them from the native bridge.
    if (typeof message?.type === "string" && message.type.startsWith("direct.monitor."))
      return false;
    sendResponse(
      handleMonitorCommand(message, {
        controller,
        activity,
        connection: { agentConnected, connectionStatus },
        syncSharingState,
        applySessionToggle,
      }),
    );
    return false;
  }
  const directPopupUrl = api.runtime.getURL("direct/popup.html");
  if (sender.url === directPopupUrl) {
    if (
      ![
        "session.status",
        "session.stop",
        "session.pause",
        "session.resume",
        "approval.decide",
      ].includes(message?.type)
    ) {
      return false;
    }
    void handlePopupCommand(message).then((result) => {
      sendResponse(result);
    });
    return true;
  }
  if (sender.url !== api.runtime.getURL("popup.html")) return false;
  void handlePopupCommand(message).then((result) => {
    sendResponse(result);
  });
  return true;
});

api.permissions?.onAdded?.addListener((granted) => {
  if (granted?.permissions?.includes("nativeMessaging")) {
    connectionStatus = "connecting";
    connectNative();
  }
});

connectNative();
syncSharingState();
