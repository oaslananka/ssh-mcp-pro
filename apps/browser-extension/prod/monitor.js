const api = globalThis.browser ?? globalThis.chrome;
const el = (id) => document.getElementById(id);
const agent = el("agent");
const state = el("state");
const detail = el("scopeDetail");
const list = el("activity");
const pause = el("pause");
const stop = el("stop");
const clear = el("clear");
const feedback = el("feedback");
const manifest = api.runtime.getManifest();
const hasDirect = Boolean(
  manifest.content_scripts?.some((script) =>
    script.js?.some((path) => {
      const value = String(path);
      return value === "direct/pair.js" || value === api.runtime.getURL?.("direct/pair.js");
    }),
  ),
);
const requestedView = new URLSearchParams(globalThis.location?.search ?? "").get("view");
const view = ["activity", "settings", "local"].includes(requestedView)
  ? requestedView
  : hasDirect
    ? "settings"
    : "local";
const cloudOnly = view === "activity" || requestedView === "settings";
const navigation = el("browserNavigation");
navigation.hidden = !hasDirect && !requestedView;
// One-tab local sharing is an optional extra; only show its view when it is the one being used.
if (view !== "local") el("navLocal").hidden = true;
const viewLinks = new Map([
  ["activity", "navActivity"],
  ["settings", "navSettings"],
  ["local", "navLocal"],
]);
const viewLink = viewLinks.get(view);
if (viewLink) el(viewLink)?.setAttribute?.("aria-current", "page");
el("activityCard").hidden = view === "settings";
el("connectionCard").hidden = view === "activity";
stop.hidden = cloudOnly;
el("version").textContent = manifest.version;
let lastActivity = "";
let pollPending = false;
let revision = 0;
let commandsPending = 0;
let lastLocalActive = false;
// The Pause button doubles as Resume while access is paused.
let pauseResumes = false;

function setPauseButton(paused, enabled) {
  pauseResumes = paused;
  pause.textContent = paused ? "Resume" : "Pause";
  // Resume is the primary action while paused; Pause stays quiet.
  pause.className = paused ? "btn btn-primary" : "btn btn-secondary";
  pause.disabled = !enabled;
}

const ACTION_LABELS = {
  browser_list_tabs: "Listed open tabs",
  browser_read_page: "Read a page",
  browser_activate_tab: "Switched tab",
  browser_click: "Clicked on a page",
  browser_type: "Typed into a page",
  browser_press_keys: "Pressed a key",
  browser_scroll: "Scrolled a page",
  browser_close_tab: "Closed a tab",
  browser_evaluate: "Ran a page script",
  browser_pdf: "Saved a page as PDF",
  browser_dialog: "Handled a dialog",
  browser_capture: "Captured page activity",
  "tabs.list": "Listed the shared tab",
  "page.read": "Read the shared page",
  "tab.navigate": "Navigated the shared tab",
  "tab.activate": "Switched to the shared tab",
  "page.click": "Clicked on the shared page",
  "page.type": "Typed into the shared page",
  "page.keys": "Pressed a key",
  "page.scroll": "Scrolled the shared page",
};
// Raw tool names stay in storage; people see plain-language actions.
function actionLabel(what) {
  const [tool, ...rest] = String(what).split(" ");
  if (tool === "browser_navigate") return rest[0] ? `Opened ${rest[0]}` : "Opened a page";
  return ACTION_LABELS[tool] ?? String(what);
}

function setOptionalText(id, text) {
  const node = el(id);
  if (node) node.textContent = text;
}

function diagnose(status) {
  switch (status) {
    case "connected":
      return "The local agent bridge is ready. Sharing remains off until you choose a tab.";
    case "host_missing":
      return "Native browser host not installed. Follow the setup guide to register this browser.";
    case "host_forbidden":
      return "Browser registration does not authorize this extension.";
    case "host_version_mismatch":
      return "Registered browser host version differs from the installed agent. Re-run ssh-mcp-pro-agent browser install.";
    case "host_acl_unsafe":
      return "Local browser host or agent directory permissions are too broad. Tighten owner-only permissions and retry.";
    case "agent_not_enrolled":
      return "This device is not enrolled yet. Complete device enrollment from the setup guide.";
    case "bridge_disabled":
      return "Local browser sharing is disabled on this device. Run ssh-mcp-pro-agent browser enable and restart the agent.";
    case "browser_policy_disabled":
      return "Browser access is off in this device's dashboard policy. Enable Browser access under Manage device.";
    case "agent_offline":
      return "The native host is installed, but the device agent is not running.";
    case "agent_unavailable":
      return "The native host is installed but the agent is unavailable.";
    case "connecting":
      return "Waiting for the local agent.";
    default:
      return "Check the agent and native messaging registration.";
  }
}

function renderActivity(entries) {
  const signature = JSON.stringify(entries);
  if (signature === lastActivity) return;
  lastActivity = signature;
  const rows = entries.map((entry) => {
    const row = document.createElement("li");
    const time = document.createElement("time");
    time.textContent = new Date(entry.time).toLocaleTimeString();
    const operation = document.createElement("strong");
    operation.textContent = actionLabel(entry.operation);
    const result = document.createElement("span");
    result.className = "result " + (entry.outcome === "completed" ? "completed" : "blocked");
    result.textContent = entry.outcome === "completed" ? "Completed" : "Blocked or failed";
    row.append(time, operation, result);
    return row;
  });
  list.replaceChildren(...rows);
  el("empty").hidden = entries.length > 0;
  clear.disabled = entries.length === 0;
}

function render(response) {
  if (!response?.ok) throw new Error("Status unavailable");
  lastLocalActive = Boolean(response.active);
  agent.textContent = response.agentConnected ? "Local agent connected" : "Local agent offline";
  agent.className = response.agentConnected ? "pill pill-ok" : "pill pill-muted";
  state.textContent = !response.active ? "Not sharing" : response.paused ? "Paused" : "Sharing";
  state.className =
    "state-title " + (!response.active ? "" : response.paused ? "state-warn" : "state-ok");
  detail.textContent = response.session
    ? response.session.origin +
      " · " +
      (response.session.mode === "control" ? "Read & control" : "Read only")
    : "No tab is shared with your AI client.";
  el("approval").hidden = !response.approvalPending;
  setPauseButton(Boolean(response.active && response.paused), Boolean(response.active));
  stop.disabled = !response.active;
  el("diagnostic").textContent = diagnose(response.connectionStatus);
  if (requestedView === "local") {
    setOptionalText("introText", "Share one tab using the optional local computer connection.");
    setOptionalText("sessionHeading", "Local tab sharing");
  }
  renderActivity(response.activity);
  feedback.hidden = true;
}

const DIRECT_MONITOR_TYPES = new Map([
  ["monitor.status", "direct.monitor.status"],
  ["monitor.pause", "direct.monitor.pause"],
  ["monitor.resume", "direct.monitor.resume"],
  ["monitor.clear", "direct.monitor.clear"],
]);

function directStatusSummary(direct) {
  const alias = direct.alias || "browser";
  const suffix = direct.alias ? " · " + direct.alias : "";
  if (!direct.paired) {
    return {
      pill: "Not paired",
      pillClass: "pill pill-muted",
      title: "Not connected yet",
      detail: "Click the SSH MCP Pro toolbar icon and choose Connect browser to pair this profile.",
      diagnostic: "Ready to pair with your SSH MCP Pro account.",
    };
  }
  if (direct.paused) {
    return {
      pill: "Paused",
      pillClass: "pill pill-warn",
      title: "Paused" + suffix,
      detail: "AI access is paused. Choose Resume to continue; nothing is replayed.",
      diagnostic: `Paired as ${alias}. Access is currently paused.`,
    };
  }
  if (direct.wsConnected) {
    return {
      pill: "Connected",
      pillClass: "pill pill-ok",
      title: "Connected" + suffix,
      detail: direct.fullAccess
        ? "Authorized AI apps can list, open and use every eligible open HTTPS tab. Pause stops them instantly."
        : "Only AI-opened tabs on approved sites are active. Open the toolbar icon to enable open-tab access.",
      diagnostic: `Paired with SSH MCP Pro as ${alias}. Live connection is healthy.`,
    };
  }
  const statusText = direct.status || "Connecting";
  return {
    pill: statusText,
    pillClass: "pill pill-muted",
    title: statusText + suffix,
    detail: "Waiting for the SSH MCP Pro cloud connection.",
    diagnostic: `Paired as ${alias}. Status: ${statusText}.`,
  };
}

function renderDirectStatus(direct, local) {
  lastLocalActive = Boolean(local?.active);
  setOptionalText(
    "introText",
    view === "activity"
      ? "Follow actions from connected AI apps in this browser. New actions appear here automatically."
      : "Check this browser’s connection and access. Use Live log to review AI actions.",
  );
  setOptionalText("sessionHeading", "Browser connection");
  setOptionalText("activityHeading", "Live browser activity");
  setOptionalText("scope", direct.fullAccess ? "Full access" : "Selected sites");
  setOptionalText("transportValue", "Cloud WebSocket (Ed25519 signed)");
  setOptionalText("accessValue", direct.fullAccess ? "Open HTTPS tabs & sites" : "Approved sites");
  setOptionalText("privateValue", "Always excluded");
  setOptionalText(
    "connectionHeading",
    local?.agentConnected ? "Cloud & local connection" : "Cloud browser connection",
  );
  setOptionalText(
    "actionNote",
    "Recent action names only. No page contents, URLs with query strings, or typed text are stored.",
  );
  setOptionalText(
    "actionHint",
    "Pause or resume access here. Change open-tab permissions or approve requests from the toolbar icon.",
  );
  setOptionalText(
    "settingsNote",
    "Connected AI apps and device policies are managed in your SSH MCP Pro dashboard.",
  );

  const summary = directStatusSummary(direct);
  agent.textContent = summary.pill;
  agent.className = summary.pillClass;
  state.textContent = summary.title;
  state.className =
    "state-title " +
    (summary.pillClass.includes("pill-ok")
      ? "state-ok"
      : summary.pillClass.includes("pill-warn")
        ? "state-warn"
        : "");
  detail.textContent = summary.detail;
  el("diagnostic").textContent = summary.diagnostic;

  el("approval").hidden = !direct.pendingReview && !local?.approvalPending;
  setPauseButton(Boolean(direct.paused), Boolean(direct.paired));
  stop.disabled = !local?.active;
  const directEntries = (direct.actionLog ?? []).map((entry) => ({
    time: entry.t,
    operation: entry.what,
    outcome: entry.ok ? "completed" : "blocked",
  }));
  const merged = [...directEntries, ...(cloudOnly ? [] : (local?.activity ?? []))]
    .sort((a, b) => (b.time ?? 0) - (a.time ?? 0))
    .slice(0, 40);
  renderActivity(merged);
  feedback.hidden = true;
}

function unavailable() {
  agent.textContent = cloudOnly ? "Cloud status unavailable" : "Status unavailable";
  agent.className = "pill pill-muted";
  state.textContent = cloudOnly ? "Browser connection status unknown" : "Sharing status unknown";
  detail.textContent = "Cannot confirm current access. Check the toolbar popup.";
  setPauseButton(false, false);
  // Stop only reduces access; keep it available even when status is unknown.
  stop.disabled = cloudOnly;
  el("approval").hidden = true;
  el("diagnostic").textContent =
    hasDirect || cloudOnly
      ? "Check the toolbar popup or reload this extension."
      : "Check the agent and native messaging registration.";
  renderActivity([]);
  feedback.textContent = "Background worker unavailable.";
  feedback.hidden = false;
}

async function sendDirect(type) {
  const directType = DIRECT_MONITOR_TYPES.get(type) ?? null;
  if (type === "monitor.stop") {
    const local = await api.runtime.sendMessage({ type: "monitor.stop" }).catch(() => null);
    const direct = await api.runtime.sendMessage({ type: "direct.monitor.status" });
    return { direct, local };
  }
  const [direct, local] = await Promise.all([
    api.runtime.sendMessage({ type: directType }),
    ((type === "monitor.pause" || type === "monitor.resume") && !lastLocalActive
      ? Promise.resolve(null)
      : api.runtime.sendMessage({ type })
    ).catch(() => null),
  ]);
  return { direct, local };
}

async function requestStatus(type) {
  if (cloudOnly) {
    const directType = DIRECT_MONITOR_TYPES.get(type);
    if (!directType) throw new Error("Unsupported cloud monitor action");
    const direct = await api.runtime.sendMessage({ type: directType });
    if (!direct?.ok || typeof direct.paired !== "boolean") throw new Error("Status unavailable");
    return () => renderDirectStatus(direct, null);
  }
  if (hasDirect && requestedView !== "local") {
    const { direct, local } = await sendDirect(type);
    if (direct?.ok) return () => renderDirectStatus(direct, local);
    if (local?.ok)
      return () => {
        render(local);
        agent.textContent = "Cloud status unavailable";
        el("sessionHeading").textContent = "Optional local sharing";
        el("diagnostic").textContent =
          "Cloud connection could not be checked; local sharing is shown separately.";
      };
    throw new Error("Status unavailable");
  }
  const response = await api.runtime.sendMessage({ type });
  return () => render(response);
}

async function send(type) {
  const polling = type === "monitor.status";
  if (polling && (pollPending || commandsPending)) return;
  if (polling) pollPending = true;
  else commandsPending++;
  const requestRevision = polling ? revision : ++revision;
  try {
    const apply = await requestStatus(type);
    if (requestRevision === revision) apply();
  } catch {
    if (requestRevision === revision) unavailable();
  } finally {
    if (polling) pollPending = false;
    else commandsPending--;
  }
}

for (const [button, type] of [
  [pause, () => (pauseResumes ? "monitor.resume" : "monitor.pause")],
  [stop, () => "monitor.stop"],
  [clear, () => "monitor.clear"],
]) {
  button.addEventListener("click", (event) => {
    if (event.isTrusted) void send(type());
  });
}
await send("monitor.status");
setInterval(() => {
  void send("monitor.status");
}, 1000);
