const api = globalThis.browser ?? globalThis.chrome;

// Firefox expands manifest script paths to extension URLs.
const pairScript = "direct/pair.js";
const directLink = document.getElementById("directLink");
if (
  directLink &&
  api.runtime
    .getManifest?.()
    .content_scripts?.some(
      ({ js }) => js?.includes(pairScript) || js?.includes(api.runtime.getURL(pairScript)),
    )
)
  directLink.hidden = false;
const agentPill = document.getElementById("agentPill");
const shareState = document.getElementById("shareState");
const tabDetail = document.getElementById("tabDetail");
const approvalCard = document.getElementById("approvalCard");
const approvalSummary = document.getElementById("approvalSummary");
const approveBtn = document.getElementById("approveBtn");
const denyBtn = document.getElementById("denyBtn");
const shareBtn = document.getElementById("shareBtn");
const pauseBtn = document.getElementById("pauseBtn");
const stopBtn = document.getElementById("stopBtn");
const readOnly = document.getElementById("readOnly");
const modeChoice = document.getElementById("modeChoice");
const shareHint = document.getElementById("shareHint");
const feedback = document.getElementById("feedback");
const monitorBtn = document.getElementById("monitorBtn");

let currentState = null;
let stateRevision = 0;
let refreshPending = false;

function showFeedback(text) {
  feedback.textContent = text;
  feedback.hidden = !text;
}

function shareStateLabel(state) {
  if (state.paused) return "Paused";
  if (state.session.mode === "control") return "Sharing (Read & Control)";
  return "Sharing (Read only)";
}

function connectionPillLabel(state) {
  if (state.agentConnected) return "Agent connected";
  switch (state.connectionStatus) {
    case "permission_needed":
      return "Not enabled";
    case "connecting":
      return "Connecting…";
    case "host_missing":
      return "Host missing";
    case "host_forbidden":
      return "Not authorized";
    case "host_version_mismatch":
      return "Update needed";
    case "host_acl_unsafe":
      return "Permission check";
    case "agent_not_enrolled":
      return "Setup needed";
    case "bridge_disabled":
      return "Bridge off";
    case "browser_policy_disabled":
      return "Policy off";
    default:
      return "Agent offline";
  }
}

function connectionHint(reason) {
  switch (reason) {
    case "permission_needed":
      return "Optional: let this browser talk to the SSH MCP Pro agent on this computer so you can share a tab you already have open. Most people use Agent tabs instead.";
    case "host_missing":
      return "Local browser host is not installed. Install the SSH MCP Pro agent and register this browser using the setup guide.";
    case "host_forbidden":
      return "This extension is not authorized by the local host. Check browser registration in the setup guide.";
    case "host_version_mismatch":
      return "The registered browser host version does not match the installed agent. Re-run ssh-mcp-pro-agent browser install.";
    case "host_acl_unsafe":
      return "Local host or agent directory permissions are too broad. Tighten owner-only permissions and re-run browser install.";
    case "agent_not_enrolled":
      return "This computer is not enrolled with SSH MCP Pro yet. Enroll the device agent using the setup guide.";
    case "bridge_disabled":
      return "The local browser bridge is disabled on this device. Run ssh-mcp-pro-agent browser enable and restart the agent.";
    case "browser_policy_disabled":
      return "Browser access is off in this device's dashboard policy. Enable Browser access under Manage device.";
    case "agent_offline":
      return "The local host is installed, but the SSH MCP Pro agent is not running. Start the device agent and retry.";
    case "agent_unavailable":
      return "The local host is installed, but the agent is unavailable. Check that the agent is running and browser access is enabled.";
    case "connecting":
      return "Waiting for the local agent to respond…";
    default:
      return "Connect SSH MCP Pro to enable sharing. Check the local agent and browser registration.";
  }
}

function render(state) {
  stateRevision += 1;
  currentState = state;
  if (feedback.textContent === "Background worker unavailable") showFeedback("");
  agentPill.textContent = connectionPillLabel(state);
  agentPill.className = state.agentConnected ? "pill pill-ok" : "pill pill-muted";

  if (state.active && state.session) {
    shareState.textContent = shareStateLabel(state);
    tabDetail.textContent = `${state.session.title} — ${state.session.origin}`;
    shareBtn.hidden = true;
    modeChoice.hidden = true;
    shareHint.hidden = true;
    pauseBtn.hidden = false;
    pauseBtn.textContent = state.paused ? "Resume" : "Pause";
    stopBtn.hidden = false;
  } else {
    shareState.textContent = "Not sharing";
    tabDetail.textContent = "No tab is shared with your AI client.";
    shareBtn.hidden = false;
    modeChoice.hidden = !state.agentConnected;
    shareHint.hidden = state.agentConnected;
    shareHint.textContent = state.agentConnected ? "" : connectionHint(state.connectionStatus);
    const needsPermission = state.connectionStatus === "permission_needed";
    shareBtn.disabled = !state.agentConnected && !needsPermission;
    shareBtn.textContent = needsPermission ? "Enable local sharing" : "Start sharing";
    pauseBtn.hidden = true;
    stopBtn.hidden = true;
  }

  if (state.pendingApproval) {
    approvalCard.hidden = false;
    approvalSummary.textContent = `${state.pendingApproval.summary} (${state.pendingApproval.origin})`;
  } else {
    approvalCard.hidden = true;
    approvalSummary.textContent = "";
  }
}

function commandFailureMessage(error) {
  // The background bridge can forward browser/runtime exceptions. Do not
  // print arbitrary exception strings, tab contents or local host paths.
  const known = new Set([
    "Connect SSH MCP Pro first",
    "No eligible active tab to share",
    "Selected tab changed or is unavailable; share it again",
  ]);
  return known.has(error) ? error : "Could not update sharing. Check the agent and retry.";
}

function sendCommand(payload) {
  return api.runtime.sendMessage(payload).then(
    (response) => {
      if (!response?.ok) {
        showFeedback(commandFailureMessage(response?.error));
        return;
      }
      showFeedback("");
      render(response);
    },
    () => {
      showFeedback("Background worker unavailable");
    },
  );
}

function isProtectedBrowserPage(url) {
  if (typeof url !== "string") return true;
  if (!/^https?:\/\//iu.test(url)) return true;
  try {
    const host = new URL(url).hostname;
    return [
      "chromewebstore.google.com",
      "addons.mozilla.org",
      "microsoftedge.microsoft.com",
      "chrome.google.com",
    ].includes(host);
  } catch {
    return true;
  }
}

function shareSelectedTab(mode) {
  return Promise.resolve()
    .then(() => api.tabs.query({ active: true, currentWindow: true }))
    .then((tabs) => {
      const tab = tabs?.length === 1 ? tabs[0] : undefined;
      if (
        !tab ||
        !Number.isInteger(tab.id) ||
        !tab.active ||
        tab.incognito ||
        typeof tab.url !== "string"
      ) {
        showFeedback("No eligible active tab to share");
        return;
      }
      if (isProtectedBrowserPage(tab.url)) {
        showFeedback(
          "This browser page is protected and cannot be shared. Open a regular website or use Agent tabs.",
        );
        return;
      }
      return sendCommand({
        type: "session.share",
        tabId: tab.id,
        tabUrl: tab.url,
        mode,
      });
    })
    .catch(() => {
      showFeedback("Could not identify the selected tab");
    });
}

shareBtn.addEventListener("click", (event) => {
  if (!event.isTrusted) return;
  if (currentState?.connectionStatus === "permission_needed") {
    // permissions.request must run directly inside the click gesture.
    shareBtn.disabled = true;
    Promise.resolve(api.permissions.request({ permissions: ["nativeMessaging", "tabs"] }))
      .then((granted) => {
        if (!granted) showFeedback("Local sharing stays off. You can enable it any time.");
      })
      .catch(() => showFeedback("Could not request local sharing permission"))
      .finally(() => {
        shareBtn.disabled = false;
        void refresh();
      });
    return;
  }
  void shareSelectedTab(readOnly.checked ? "read" : "control");
});

pauseBtn.addEventListener("click", (event) => {
  if (!event.isTrusted) return;
  void sendCommand({ type: currentState?.paused ? "session.resume" : "session.pause" });
});

stopBtn.addEventListener("click", (event) => {
  if (!event.isTrusted) return;
  void sendCommand({ type: "session.stop" });
});

approveBtn.addEventListener("click", (event) => {
  if (!event.isTrusted || !currentState?.pendingApproval) return;
  void sendCommand({
    type: "approval.decide",
    id: currentState.pendingApproval.id,
    approved: true,
  });
});

denyBtn.addEventListener("click", (event) => {
  if (!event.isTrusted || !currentState?.pendingApproval) return;
  void sendCommand({
    type: "approval.decide",
    id: currentState.pendingApproval.id,
    approved: false,
  });
});

function markUnavailable() {
  stateRevision += 1;
  agentPill.textContent = "Status unavailable";
  agentPill.className = "pill pill-muted";
  shareBtn.disabled = true;
  modeChoice.hidden = true;
  shareHint.hidden = false;
  shareHint.textContent =
    "Cannot confirm agent status. Reopen this panel or check the setup guide.";
  shareState.textContent = "Sharing status unknown";
  tabDetail.textContent =
    "The background worker did not respond. Check the agent before continuing.";
  showFeedback("Background worker unavailable");
}

async function refresh() {
  if (refreshPending) return;
  refreshPending = true;
  const revisionBefore = stateRevision;
  try {
    const response = await api.runtime.sendMessage({ type: "session.status" });
    // A newer user action must not be undone by a delayed poll response.
    if (revisionBefore !== stateRevision) return;
    if (response?.ok) render(response);
    else markUnavailable();
  } catch {
    if (revisionBefore === stateRevision) markUnavailable();
  } finally {
    refreshPending = false;
  }
}

monitorBtn.addEventListener("click", (event) => {
  if (!event.isTrusted) return;
  Promise.resolve()
    .then(() => {
      const url = new URL(api.runtime.getURL("monitor.html"));
      url.searchParams.set("view", "local");
      return api.tabs.create({ url: url.href });
    })
    .catch(() => showFeedback("Could not open local sharing activity"));
});

await refresh();
setInterval(() => {
  void refresh();
}, 1_000);
