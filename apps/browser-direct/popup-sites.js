import { getAppPermissionEntry } from "./permissions.js";

export function statusToneFor(label) {
  if (label === "Connected") return "ok";
  if (label === "Not paired") return "muted";
  return "warn";
}

export function getSortedScopeEntries(permState) {
  return Object.entries(permState.appPermissions ?? {}).sort(
    (a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0),
  );
}

export function renderAppSelectorView(el, permState, selectedScopeKey) {
  const select = el("appSelect");
  select.innerHTML = "";
  const entries = getSortedScopeEntries(permState);
  if (entries.length === 0) {
    select.add(new Option("No site permissions registered yet", ""));
    select.disabled = true;
    el("revokeAppBtn").hidden = true;
    return "";
  }
  select.disabled = false;
  for (const [key, entry] of entries) {
    const suffix = entry.connectionId ? ` · ${entry.connectionId.slice(-6)}` : "";
    select.add(new Option(`${entry.clientName}${suffix}`, key));
  }
  const activeKey =
    selectedScopeKey && getAppPermissionEntry(permState, selectedScopeKey)
      ? selectedScopeKey
      : (entries[0]?.[0] ?? "");
  select.value = activeKey;
  el("revokeAppBtn").hidden = !activeKey;
  return activeKey;
}

export function renderLegacyReviewView(el, permState, selectedScopeKey) {
  const card = el("legacyReview");
  if (!permState.legacySites?.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  el("legacyList").textContent = permState.legacySites
    .map((origin) => new URL(origin).host)
    .join(", ");
  el("legacyKeepBtn").disabled = !selectedScopeKey;
}

export function renderSiteListsView(el, entry, paused, handlers) {
  const isAuto = entry?.mode === "auto";
  el("scopeBadge").textContent = isAuto ? "Auto eligible sites" : "Chosen sites";
  el("modeSelectedBtn").setAttribute("aria-pressed", String(!isAuto));
  el("modeAutoBtn").setAttribute("aria-pressed", String(isAuto));
  el("modeSelectedBtn").disabled = !entry || paused;
  el("modeAutoBtn").disabled = !entry || paused;
  el("autoNotice").hidden = !isAuto;
  el("selectedSitesBox").hidden = isAuto;

  const list = el("sites");
  list.innerHTML = "";
  for (const origin of entry?.sites ?? []) {
    const li = document.createElement("li");
    const host = document.createElement("span");
    host.textContent = new URL(origin).host;
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.textContent = "Remove";
    removeBtn.onclick = () => handlers.onRemoveSite(origin, entry.clientName);
    li.append(host, removeBtn);
    list.append(li);
  }

  const excludedList = el("excludedSites");
  excludedList.innerHTML = "";
  for (const origin of entry?.excludedSites ?? []) {
    const li = document.createElement("li");
    const host = document.createElement("span");
    host.textContent = "Excluded · " + new URL(origin).host;
    const restoreBtn = document.createElement("button");
    restoreBtn.type = "button";
    restoreBtn.textContent = "Remove";
    restoreBtn.onclick = () => handlers.onRestoreExcluded(origin);
    li.append(host, restoreBtn);
    excludedList.append(li);
  }
}

function localBannerTitleFor(localState) {
  if (localState.paused) return "Active tab sharing is paused";
  if (localState.session?.mode === "read") return "Sharing active tab (Read only)";
  return "Sharing active tab (Read & Control)";
}

export function renderLocalBannerView(el, localState, handlers) {
  const banner = el("localBanner");
  if (!localState?.ok || (!localState.active && !localState.pendingApproval)) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  el("localBannerTitle").textContent = localBannerTitleFor(localState);
  el("localBannerDetail").textContent = localState.session
    ? `${localState.session.title} — ${localState.session.origin}`
    : "Local tab sharing session active.";
  const approvalBox = el("localApprovalBox");
  if (localState.pendingApproval) {
    approvalBox.hidden = false;
    el("localApprovalSummary").textContent =
      `${localState.pendingApproval.summary} (${localState.pendingApproval.origin})`;
    el("localApproveBtn").onclick = () => handlers.onApprove(localState.pendingApproval.id);
    el("localDenyBtn").onclick = () => handlers.onDeny(localState.pendingApproval.id);
  } else {
    approvalBox.hidden = true;
  }
  el("localStopBtn").onclick = () => handlers.onStop();
}

export function renderDiagnosticsView(el, report) {
  const checksEl = el("diagChecks");
  checksEl.innerHTML = "";
  for (const [tag, msg] of report.checks) {
    const li = document.createElement("li");
    li.textContent = `[${tag}] ${msg}`;
    checksEl.append(li);
  }
  el("diagHeadline").textContent = report.headline;
  el("diagNextStep").textContent = report.nextStep;
  el("diagTech").textContent = report.tech;
}

export function renderTestCardView(el, { paused, diag, hasExample, testPrompt }) {
  const card = el("testCard");
  card.hidden = false;
  if (paused) {
    el("testTitle").textContent = "Browser access is paused";
    el("testBody").textContent = "Resume access first, then run the test.";
    return;
  }
  if (!diag?.wsConnected) {
    el("testTitle").textContent = "Not connected yet";
    el("testBody").textContent =
      "The live browser socket is not connected. Run Check my connection to see the next step.";
    return;
  }
  el("testTitle").textContent = hasExample
    ? "Connected · Ready to test example.com"
    : "Connected · Test in your AI app";
  el("testBody").textContent =
    `Live connection verified. Existing tabs require Full access. Ask your AI app: "${testPrompt}" — once it replies "Example Domain", your real end-to-end setup is verified.`;
}
