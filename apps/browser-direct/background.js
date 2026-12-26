import { monitorStoreUpdates } from "./update.js";
import { createSiteReview } from "./site-review.js";
import { profile } from "./store.js";
import { createChannel, identity } from "./wire.js";
import { createWorkspace, dashboard } from "./workspace.js";
import {
  normalizePermissionState,
  PERMISSIONS_SCHEMA_VERSION,
  pruneRevokedBrowserPermissions,
} from "./permissions.js";
import * as page from "./page-bridge.js";
import { browserUrlAllowed } from "./origins.js";
const api = globalThis.browser ?? globalThis.chrome;
const popupUrl = new URL("popup.html", import.meta.url).href;
const monitorUrl = new URL("../monitor.html", import.meta.url).href;
const directPopupMessages = new Set([
  "siteRequest",
  "siteRequestDetail",
  "diagnostics",
  "siteResponse",
  "pair",
  "disconnect",
  "refresh",
]);
const version = api.runtime.getManifest().version;
const seen = new Map();
const dashboardUrl = dashboard + "/dashboard";
let active,
  generation = 0,
  delay = 1000,
  retry;

const updates = monitorStoreUpdates(api, () =>
  Boolean(
    globalThis.sshNativeSharing?.() ||
    active?.review.current() ||
    active?.workspace.hasOwnedTabs() ||
    active?.socket.bufferedAmount,
  ),
);
globalThis.sshSiteReview = () => !!active?.review.current();
async function show(status) {
  await api.storage.session.set({ status });
  if (globalThis.sshNativeSharing?.()) return;
  await api.action.setBadgeText({
    text: status === "Connected" ? "ON" : status === "Paused" ? "II" : "",
  });
  await api.action.setBadgeBackgroundColor({
    color: status === "Connected" ? "#08755e" : "#92571c",
  });
}
function stop() {
  generation++;
  clearTimeout(retry);
  const previous = active;
  active = null;
  previous?.review.cancel();
  previous?.workspace.stop();
  clearInterval(previous?.timer);
  previous?.socket.close();
}
function reconnect() {
  stop();
  void show("Reconnecting");
  retry = setTimeout(() => void connect(), delay);
  delay = Math.min(delay * 2, 30000);
}
async function ensureMigratedPermissions() {
  const stored = await api.storage.local.get([
    "sites",
    "permissionsVersion",
    "appPermissions",
    "legacySites",
    "accessDefault",
  ]);
  const normalized = normalizePermissionState(stored);
  if (stored.permissionsVersion !== PERMISSIONS_SCHEMA_VERSION || normalized.migrated) {
    await api.storage.local.set({
      permissionsVersion: PERMISSIONS_SCHEMA_VERSION,
      appPermissions: normalized.appPermissions,
      legacySites: normalized.legacySites,
      sites: [],
    });
  }
}

async function connect() {
  if (active) return;
  const epoch = ++generation;
  try {
    await ensureMigratedPermissions();
    const pair = await profile();
    const { paused } = await api.storage.local.get("paused");
    if (epoch !== generation) return;
    if (!pair || pair.pending) return show("Not paired");
    if (paused) return show("Paused");
    const url = new URL(pair.wsPath, dashboard);
    if (url.origin !== dashboard || url.username || url.password) throw Error("Invalid endpoint");
    url.protocol = "wss:";
    const review = createSiteReview(
      async (visible) => {
        if (epoch !== generation) return;
        await api.storage.session.set({
          pendingSiteRequest: visible ? (review.detail() ?? null) : null,
        });
        if (globalThis.sshNativeSharing?.()) return;
        await api.action.setBadgeText({ text: visible ? "REQ" : "ON" });
        await api.action.setBadgeBackgroundColor({ color: visible ? "#b45309" : "#08755e" });
      },
      (msg) => socket.send(JSON.stringify(msg)),
    );
    const workspace = createWorkspace(api, page, browserUrlAllowed, review.request);
    const channel = await createChannel(pair, version, workspace, seen, review);
    if (epoch !== generation) return;
    const socket = new WebSocket(url.href);
    const current = { socket, workspace, review, alive: Date.now(), ready: false };
    active = current;
    void show("Connecting");
    current.timer = setInterval(() => {
      if (Date.now() - current.alive > 45000 || !current.ready) return socket.close();
      if (socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: "browser.ping" }));
    }, 20000);
    socket.onopen = async () => {
      try {
        const hello = await channel.hello();
        if (active === current) socket.send(JSON.stringify(hello));
      } catch {
        socket.close();
      }
    };
    socket.onmessage = async (event) => {
      if (active !== current) return;
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "error" && msg.code === "AGENT_NOT_FOUND") {
          stop();
          await api.storage.local.set({ paused: true });
          return await show("Revoked");
        }
        const action = msg.type === "action.request";
        if (action) updates.begin();
        let reply;
        try {
          reply = await channel.handle(msg);
        } finally {
          if (action) updates.end();
        }
        if (active !== current) return;
        current.alive = Date.now();
        if (reply) socket.send(JSON.stringify(reply));
        if (reply?.type === "policy.applied") {
          delay = 1000;
          current.ready = true;
          await show("Connected");
        }
      } catch {
        review.cancel();
        socket.close();
      }
    };
    socket.onclose = () => {
      if (active === current) reconnect();
    };
    socket.onerror = () => socket.close();
  } catch {
    if (epoch === generation) reconnect();
  }
}

let pairingStart;
/** Start pairing once. The popup and the permission listener can both ask for it
 * (Firefox closes the popup when its permission prompt takes focus), so a second
 * request joins or focuses the first instead of opening another dashboard tab. */
function startPairing() {
  pairingStart ??= beginPairing().finally(() => {
    pairingStart = undefined;
  });
  return pairingStart;
}
async function beginPairing() {
  const existing = await profile();
  if (existing && !existing.pending) throw Error("Already connected");
  const { pairing } = await api.storage.session.get("pairing");
  if (pairing?.until > Date.now()) {
    const open = await api.tabs.get(pairing.id).catch(() => undefined);
    if (open) {
      await api.tabs.update(open.id, { active: true });
      return;
    }
  }
  if (existing?.pending) await profile(null);
  const tab = await api.tabs.create({ url: "about:blank" });
  await api.storage.session.set({ pairing: { id: tab.id, until: Date.now() + 300000 } });
  await api.tabs.update(tab.id, { url: dashboardUrl });
}
async function acceptPairing(message, sender) {
  const { pairing } = await api.storage.session.get("pairing");
  if (
    !pairing ||
    sender.tab?.id !== pairing.id ||
    sender.frameId !== 0 ||
    pairing.until < Date.now() ||
    sender.url?.split(/[?#]/u)[0] !== dashboardUrl ||
    (await profile())
  )
    return;
  if (message.type === "pending") return true;
  if (message.type === "identity") {
    const key = await identity();
    await profile({ ...key, pending: true, tabId: pairing.id, until: pairing.until });
    return key.publicKey;
  }
}
async function finish(message, sender) {
  const pending = await profile();
  if (
    !pending?.pending ||
    pending.tabId !== sender.tab?.id ||
    sender.frameId !== 0 ||
    sender.url?.split(/[?#]/u)[0] !== dashboardUrl
  )
    return false;
  if (message.type === "failed" || pending.until < Date.now()) {
    await profile(null);
    return false;
  }
  const { agentId, alias, serverKey, wsPath } = message.data;
  if (
    !/^agt_browser_[a-f0-9]{32}$/u.test(agentId) ||
    typeof serverKey !== "string" ||
    typeof wsPath !== "string" ||
    !wsPath.startsWith("/")
  )
    throw Error("Invalid pairing");
  const prior = await api.storage.local.get(["fullAccess", "accessDefault", "appPermissions"]);
  await profile({ privateKey: pending.privateKey, agentId, alias, serverKey, wsPath });
  await api.storage.session.remove(["pairing", "pendingSiteRequest"]);
  const accessDefault =
    prior.accessDefault === "auto" || prior.accessDefault === "selected" ? prior.accessDefault : "";
  await api.storage.local.set({
    alias,
    paused: false,
    sites: [],
    permissionsVersion: PERMISSIONS_SCHEMA_VERSION,
    appPermissions:
      prior.appPermissions && typeof prior.appPermissions === "object" ? prior.appPermissions : {},
    legacySites: [],
    fullAccess: prior.fullAccess === true,
    ...(accessDefault ? { accessDefault } : {}),
  });
  await connect();
  return true;
}
async function buildDiagnostics() {
  const pair = await profile();
  const { paused } = await api.storage.local.get("paused");
  const { status } = await api.storage.session.get("status");
  const paired = Boolean(pair && !pair.pending);
  let resolvedStatus = "Not paired";
  if (paused) resolvedStatus = "Paused";
  else if (status) resolvedStatus = status;
  else if (paired) resolvedStatus = "Offline";
  return {
    paired,
    alias: pair?.alias ?? null,
    agentId: pair?.agentId ?? null,
    paused: Boolean(paused),
    status: resolvedStatus,
    wsConnected: Boolean(active?.ready),
    pendingReview: Boolean(active?.review.current()),
    version,
  };
}

async function disconnectProfile() {
  stop();
  await profile(null);
  seen.clear();
  await api.storage.local.remove([
    "alias",
    "paused",
    "sites",
    "permissionsVersion",
    "appPermissions",
    "legacySites",
    "accessDefault",
    "fullAccess",
    "lastVerifiedTest",
  ]);
  await api.storage.session.remove(["status", "pairing", "requested", "pendingSiteRequest"]);
  return show("Not paired");
}

function handlePopupMessage(message) {
  switch (message.type) {
    case "siteRequest":
      return active?.review.current();
    case "siteRequestDetail":
      return active?.review.detail();
    case "diagnostics":
      return buildDiagnostics();
    case "siteResponse":
      return active?.review.respond(message.id, message.granted === true);
    case "pair":
      return startPairing();
    case "disconnect":
      return disconnectProfile();
    case "refresh":
      stop();
      return connect();
    default:
      return undefined;
  }
}

async function buildMonitorStatus() {
  const [diag, local, session] = await Promise.all([
    buildDiagnostics(),
    api.storage.local.get(["fullAccess", "accessDefault", "appPermissions"]),
    api.storage.session.get("actionLog"),
  ]);
  return {
    ok: true,
    ...diag,
    fullAccess: local.fullAccess === true,
    accessDefault:
      local.accessDefault === "auto" || local.accessDefault === "selected"
        ? local.accessDefault
        : "",
    appCount:
      local.appPermissions && typeof local.appPermissions === "object"
        ? Object.keys(local.appPermissions).length
        : 0,
    actionLog: Array.isArray(session.actionLog) ? session.actionLog : [],
  };
}

async function pauseFromMonitor() {
  await api.storage.local.set({ paused: true });
  stop();
  await show("Paused");
  return buildMonitorStatus();
}

async function resumeFromMonitor() {
  await api.storage.local.set({ paused: false });
  stop();
  await connect();
  return buildMonitorStatus();
}

async function clearActionLog() {
  await api.storage.session.set({ actionLog: [] });
  return buildMonitorStatus();
}

function handleMonitorMessage(message) {
  switch (message.type) {
    case "direct.monitor.status":
      return buildMonitorStatus();
    case "direct.monitor.pause":
      return pauseFromMonitor();
    case "direct.monitor.resume":
      return resumeFromMonitor();
    case "direct.monitor.clear":
      return clearActionLog();
    default:
      return undefined;
  }
}

async function handle(message, sender) {
  if (sender.id !== api.runtime.id) return;
  if (sender.url === popupUrl) return handlePopupMessage(message);
  if (sender.url?.split(/[?#]/u)[0] === monitorUrl) return handleMonitorMessage(message);
  if (["finish", "failed"].includes(message.type)) return finish(message, sender);
  return acceptPairing(message, sender);
}
function ownsRuntimeMessage(message, sender) {
  const type = typeof message?.type === "string" ? message.type : "";
  if (sender.url === popupUrl) return directPopupMessages.has(type);
  const baseUrl = sender.url?.split(/[?#]/u)[0];
  if (baseUrl === monitorUrl) return type.startsWith("direct.monitor.");
  return baseUrl === dashboardUrl;
}
api.runtime.onMessage.addListener((message, sender, respond) => {
  if (!ownsRuntimeMessage(message, sender)) return false;
  updates.begin();
  handle(message, sender)
    .finally(() => updates.end())
    .then(
      (value) => respond(value ?? null),
      () => respond(null),
    );
  return true;
});
/** Right after installing, show the next step instead of leaving people to find the icon. */
async function showNextStep(details) {
  if (details.reason !== "install") return;
  const pair = await profile();
  if (pair && !pair.pending) return;
  try {
    await api.action.openPopup();
  } catch {
    // Older browsers, or no focused window: open the step that shows the icon.
    await api.tabs.create({ url: dashboard + "/browser-setup#installed" });
  }
}
api.runtime.onInstalled?.addListener((details) => void showNextStep(details).catch(() => {}));
api.tabs.onRemoved.addListener((id) => active?.workspace.forget(id));
api.tabs.onUpdated.addListener((id, change, tab) => active?.workspace.changed(id, change, tab));
// A permission prompt can close the popup before its click handler continues.
// The popup records the intent first, so granting access still starts pairing.
api.permissions.onAdded?.addListener(async () => {
  const { pairAfterGrant } = await api.storage.local.get("pairAfterGrant");
  if (!pairAfterGrant) return;
  await api.storage.local.remove("pairAfterGrant");
  await startPairing().catch(() => {});
});
api.permissions.onRemoved.addListener(async () => {
  try {
    stop();
    const stored = await api.storage.local.get([
      "sites",
      "permissionsVersion",
      "appPermissions",
      "legacySites",
      "accessDefault",
      "fullAccess",
    ]);
    const normalized = normalizePermissionState(stored);
    const hasWide = () => api.permissions.contains({ origins: ["https://*/*"] });
    const hasTabs = () => api.permissions.contains({ permissions: ["tabs"] }).catch(() => true);
    const [wideGranted, tabsGranted] = await Promise.all([hasWide(), hasTabs()]);
    const pruned = await pruneRevokedBrowserPermissions(
      normalized,
      (origin) => api.permissions.contains({ origins: [origin + "/*"] }),
      async () => wideGranted,
    );
    await api.storage.local.set({
      permissionsVersion: PERMISSIONS_SCHEMA_VERSION,
      appPermissions: pruned.appPermissions,
      legacySites: pruned.legacySites,
      fullAccess: stored.fullAccess === true && wideGranted && tabsGranted,
      ...(pruned.accessDefault ? { accessDefault: pruned.accessDefault } : {}),
      sites: [],
    });
    await connect();
  } catch {
    void show("Reconnecting");
  }
});
api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "connection" && !active) void connect();
});
void api.alarms.create("connection", { periodInMinutes: 1 });
void connect();
