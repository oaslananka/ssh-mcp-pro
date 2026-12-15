const api = globalThis.browser ?? globalThis.chrome;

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

let currentState = null;

function showFeedback(text) {
  feedback.textContent = text;
  feedback.hidden = !text;
}

function shareStateLabel(state) {
  if (state.paused) return "Paused";
  if (state.session.mode === "control") return "Sharing (Read & Control)";
  return "Sharing (Read only)";
}

function render(state) {
  currentState = state;
  agentPill.textContent = state.agentConnected ? "Agent connected" : "Agent offline";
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
    shareBtn.disabled = !state.agentConnected;
    shareBtn.textContent = "Start sharing";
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

function sendCommand(payload) {
  return api.runtime.sendMessage(payload).then(
    (response) => {
      if (!response?.ok) {
        showFeedback(response?.error || "Could not update sharing state");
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

function refresh() {
  return api.runtime.sendMessage({ type: "session.status" }).then(
    (response) => {
      if (response?.ok) render(response);
    },
    () => {
      showFeedback("Background worker unavailable");
    },
  );
}

await refresh();
setInterval(() => {
  void refresh();
}, 1_000);
