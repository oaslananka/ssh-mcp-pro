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
el("version").textContent = api.runtime.getManifest().version;
let lastActivity = "";
let pollPending = false;
let revision = 0;
let commandsPending = 0;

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
    operation.textContent = entry.operation;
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
  agent.textContent = response.agentConnected ? "Agent connected" : "Agent offline";
  agent.className = response.agentConnected ? "pill pill-ok" : "pill pill-muted";
  state.textContent = !response.active ? "Not sharing" : response.paused ? "Paused" : "Sharing";
  detail.textContent = response.session
    ? response.session.origin +
      " · " +
      (response.session.mode === "control" ? "Read & control" : "Read only")
    : "No tab is shared with your AI client.";
  el("approval").hidden = !response.approvalPending;
  pause.disabled = !response.active || response.paused;
  stop.disabled = !response.active;
  el("diagnostic").textContent = diagnose(response.connectionStatus);
  renderActivity(response.activity);
  feedback.hidden = true;
}

function unavailable() {
  agent.textContent = "Status unavailable";
  agent.className = "pill pill-muted";
  state.textContent = "Sharing status unknown";
  detail.textContent = "Cannot confirm current access. Check the toolbar popup.";
  pause.disabled = true;
  // Stop only reduces access; keep it available even when status is unknown.
  stop.disabled = false;
  el("approval").hidden = true;
  el("diagnostic").textContent = "Check the agent and native messaging registration.";
  renderActivity([]);
  feedback.textContent = "Background worker unavailable.";
  feedback.hidden = false;
}

async function send(type) {
  const polling = type === "monitor.status";
  if (polling && (pollPending || commandsPending)) return;
  if (polling) pollPending = true;
  else commandsPending++;
  const requestRevision = polling ? revision : ++revision;
  try {
    const response = await api.runtime.sendMessage({ type });
    if (requestRevision === revision) render(response);
  } catch {
    if (requestRevision === revision) unavailable();
  } finally {
    if (polling) pollPending = false;
    else commandsPending--;
  }
}

for (const [button, type] of [
  [pause, "monitor.pause"],
  [stop, "monitor.stop"],
  [clear, "monitor.clear"],
]) {
  button.addEventListener("click", (event) => {
    if (event.isTrusted) void send(type);
  });
}
await send("monitor.status");
setInterval(() => {
  void send("monitor.status");
}, 1000);
