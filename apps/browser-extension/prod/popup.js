const api = globalThis.browser ?? globalThis.chrome;

const agentPill = document.getElementById("agentPill");
const shareState = document.getElementById("shareState");
const countdown = document.getElementById("countdown");
const tabDetail = document.getElementById("tabDetail");
const approvalCard = document.getElementById("approvalCard");
const approvalSummary = document.getElementById("approvalSummary");
const approveBtn = document.getElementById("approveBtn");
const denyBtn = document.getElementById("denyBtn");
const shareBtn = document.getElementById("shareBtn");
const pauseBtn = document.getElementById("pauseBtn");
const stopBtn = document.getElementById("stopBtn");
const durationSelect = document.getElementById("durationSelect");
const feedback = document.getElementById("feedback");

let currentState = null;

function showFeedback(text) {
  feedback.textContent = text;
  feedback.hidden = !text;
}

function formatRemaining(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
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
    countdown.textContent = formatRemaining(state.session.remainingMs);
    tabDetail.textContent = `${state.session.title} — ${state.session.origin}`;
    shareBtn.textContent = "Switch to this tab";
    pauseBtn.hidden = false;
    pauseBtn.textContent = state.paused ? "Resume" : "Pause";
    stopBtn.hidden = false;
  } else {
    shareState.textContent = "Not sharing";
    countdown.textContent = "";
    tabDetail.textContent = "No tab is shared with your AI client.";
    shareBtn.textContent = "Share this tab";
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

function shareSelectedTab(mode, durationMs) {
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
        durationMs,
      });
    })
    .catch(() => {
      showFeedback("Could not identify the selected tab");
    });
}

shareBtn.addEventListener("click", (event) => {
  if (!event.isTrusted) return;
  const selected = document.querySelector('input[name="mode"]:checked');
  const mode = selected ? selected.value : "read";
  const durationMs = Number(durationSelect.value) || 900_000;
  void shareSelectedTab(mode, durationMs);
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
