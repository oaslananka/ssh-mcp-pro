import { dashboard, site } from "./workspace.js";
import { collectConnectionDiagnostics } from "./diagnostics.js";
import {
  addSitesForApp,
  allManagedOrigins,
  anyAppUsesAuto,
  getAppPermissionEntry,
  normalizePermissionState,
  parseBulkSiteInput,
  PERMISSIONS_SCHEMA_VERSION,
  removeSiteForApp,
  resolveLegacySites,
  revokeAppPermissions,
  setAppMode,
  toggleExcludedSite,
} from "./permissions.js";

const api = globalThis.browser ?? globalThis.chrome;
const el = (id) => document.getElementById(id);
const send = (type, extra = {}) => api.runtime.sendMessage({ type, ...extra });
const perm = (origin) => ({ origins: [origin + "/*"] });
const WIDE_PERM = { origins: ["https://*/*"] };
const TEST_URL = "https://example.com/";
const TEST_ORIGIN = "https://example.com";
const TEST_PROMPT = `Open ${TEST_URL} in a new tab in this browser and tell me the page title.`;

let alias = "";
let paused = false;
let permState = normalizePermissionState({});
let selectedScopeKey = "";
let activePromptTimer = null;

function setFeedback(text) {
  el("feedback").textContent = text || "";
}

function statusToneFor(label) {
  if (label === "Connected") return "ok";
  if (label === "Not paired") return "muted";
  return "warn";
}

function setStatusBadge(label) {
  const badge = el("status");
  badge.textContent = label;
  badge.dataset.tone = statusToneFor(label);
}

function currentAppEntry() {
  return getAppPermissionEntry(permState, selectedScopeKey);
}

function scopeFromEntry(entry) {
  return {
    scopeKey: selectedScopeKey,
    connectionId: entry.connectionId,
    userId: entry.userId,
    clientName: entry.clientName,
  };
}

async function savePermState(nextState) {
  permState = nextState;
  await api.storage.local.set({
    permissionsVersion: PERMISSIONS_SCHEMA_VERSION,
    appPermissions: nextState.appPermissions,
    legacySites: nextState.legacySites,
    sites: [],
  });
}

async function refreshStatus() {
  try {
    const diag = await send("diagnostics");
    if (diag?.status) {
      setStatusBadge(diag.paused ? "Paused" : diag.status);
      return diag;
    }
    const data = await api.storage.session.get("status");
    const fallback = alias ? "Offline" : "Not paired";
    const resolved = paused ? "Paused" : (data.status ?? fallback);
    setStatusBadge(resolved);
  } catch {
    setStatusBadge("Unavailable");
  }
  return null;
}

function localBannerTitleFor(localState) {
  if (localState.paused) return "Active tab sharing is paused";
  if (localState.session?.mode === "read") return "Sharing active tab (Read only)";
  return "Sharing active tab (Read & Control)";
}

async function refreshLocalBanner() {
  if (location.pathname !== "/direct/popup.html") return;
  try {
    const localState = await send("session.status");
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
      el("localApproveBtn").onclick = () =>
        void send("approval.decide", { id: localState.pendingApproval.id, approved: true })
          .then(() => refreshLocalBanner())
          .catch(() => setFeedback("Could not approve local tab action."));
      el("localDenyBtn").onclick = () =>
        void send("approval.decide", { id: localState.pendingApproval.id, approved: false })
          .then(() => refreshLocalBanner())
          .catch(() => setFeedback("Could not deny local tab action."));
    } else {
      approvalBox.hidden = true;
    }
    el("localStopBtn").onclick = () =>
      void send("session.stop")
        .then(() => refreshLocalBanner())
        .catch(() => setFeedback("Could not stop local tab sharing."));
  } catch {
    // Standalone browser-direct build has no local bridge worker.
  }
}

function getScopeEntries() {
  return Object.entries(permState.appPermissions ?? {}).sort(
    (a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0),
  );
}

function ensureSelectedScope() {
  const entries = getScopeEntries();
  if (selectedScopeKey && getAppPermissionEntry(permState, selectedScopeKey)) {
    return selectedScopeKey;
  }
  selectedScopeKey = entries[0]?.[0] ?? "";
  return selectedScopeKey;
}

function renderAppSelector() {
  const select = el("appSelect");
  select.innerHTML = "";
  const entries = getScopeEntries();
  if (entries.length === 0) {
    select.add(new Option("Waiting for first AI app request", ""));
    select.disabled = true;
    el("revokeAppBtn").hidden = true;
    return;
  }
  select.disabled = false;
  for (const [key, entry] of entries) {
    const suffix = entry.connectionId ? ` · ${entry.connectionId.slice(-6)}` : "";
    select.add(new Option(`${entry.clientName}${suffix}`, key));
  }
  select.value = ensureSelectedScope();
  el("revokeAppBtn").hidden = !select.value;
}

function renderLegacyCard() {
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

function renderSitesForSelectedApp() {
  const entry = currentAppEntry();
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
    removeBtn.onclick = () => {
      void handleRemoveSite(origin, entry.clientName);
    };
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
    restoreBtn.onclick = () => {
      void handleRestoreExcludedSite(origin);
    };
    li.append(host, restoreBtn);
    excludedList.append(li);
  }
}

async function handleRemoveSite(origin, clientName) {
  try {
    const { state: next, stillUsedByOtherApps } = removeSiteForApp(
      permState,
      selectedScopeKey,
      origin,
    );
    await savePermState(next);
    if (!stillUsedByOtherApps) {
      await api.permissions.remove(perm(origin)).catch(() => {});
    }
    setFeedback(`Removed ${new URL(origin).host} for ${clientName}.`);
    await renderControls();
  } catch {
    setFeedback("Could not update site access.");
  }
}

async function handleRestoreExcludedSite(origin) {
  try {
    const next = toggleExcludedSite(permState, selectedScopeKey, origin, false);
    await savePermState(next);
    await renderControls();
  } catch {
    setFeedback("Could not update excluded sites.");
  }
}

async function renderActiveTabButton(pendingOrigin) {
  const button = el("allow");
  const entry = currentAppEntry();
  if (!entry) {
    button.disabled = true;
    button.hidden = false;
    button.textContent = "Approve an AI request to manage sites";
    return;
  }
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    const origin = site(tab.url);
    const already = entry.sites.includes(origin);
    button.disabled = already || paused;
    button.hidden = pendingOrigin === origin && !already;
    button.textContent = (already ? "Allowed · " : "Allow ") + new URL(origin).hostname;
    button.onclick = () => {
      void allowOriginForScope(origin, scopeFromEntry(entry));
    };
  } catch {
    button.disabled = true;
    button.hidden = false;
    button.textContent = "Open a public HTTPS site to allow it";
  }
}

async function allowOriginForScope(origin, scope, prompt = null) {
  try {
    const granted = await api.permissions.request(perm(origin));
    if (!granted) {
      setFeedback("Browser permission was not granted. No site access was saved.");
      if (prompt) {
        el("request").hidden = true;
        await send("siteResponse", { id: prompt.id, granted: false });
      }
      return;
    }
    if (prompt) {
      const current = await send("siteRequestDetail");
      const local = await api.storage.local.get(["paused", "alias"]);
      const stale =
        current?.id !== prompt.id ||
        current.expires <= Date.now() ||
        local.paused ||
        local.alias !== alias;
      if (stale) {
        await savePermState(addSitesForApp(permState, scope, [origin]));
        selectedScopeKey = scope.scopeKey;
        setFeedback(
          "Permission saved, but the earlier request expired. Try again from your AI app.",
        );
        await renderControls();
        return;
      }
    }
    await savePermState(addSitesForApp(permState, scope, [origin]));
    selectedScopeKey = scope.scopeKey;
    if (prompt) {
      await send("siteResponse", { id: prompt.id, granted: true });
    }
    setFeedback(`Permission saved for ${scope.clientName} on ${new URL(origin).host}.`);
    await renderControls();
  } catch {
    setFeedback("Could not grant browser access. Review extension site permissions.");
  }
}

async function renderPendingSiteRequest() {
  clearTimeout(activePromptTimer);
  const card = el("request");
  if (!alias || paused) {
    card.hidden = true;
    return null;
  }
  const detail = await send("siteRequestDetail").catch(() => null);
  if (!detail?.origin || detail.expires <= Date.now()) {
    card.hidden = true;
    return null;
  }
  let origin;
  try {
    origin = site(detail.origin);
  } catch {
    card.hidden = true;
    return null;
  }
  const host = new URL(origin).host;
  card.hidden = false;
  el("requester").textContent = `${detail.client} (${detail.connection}) wants to open ${host}`;
  el("requestImpact").textContent =
    `Only ${detail.client} can use ${host} in this profile. Other AI apps will still ask separately.`;
  el("requested").textContent = `Allow ${host} for ${detail.client}`;
  el("requested").onclick = () => {
    void allowOriginForScope(
      origin,
      {
        scopeKey: detail.scopeKey,
        connectionId: detail.connectionId,
        userId: detail.userId,
        clientName: detail.client,
      },
      detail,
    );
  };
  el("dismiss").onclick = () => {
    void send("siteResponse", { id: detail.id, granted: false })
      .then(() => {
        card.hidden = true;
        setFeedback(`Denied ${host}. No page was opened.`);
      })
      .catch(() => setFeedback("Could not dismiss request."));
  };
  activePromptTimer = setTimeout(() => {
    card.hidden = true;
    setFeedback("Site request timed out. Ask your AI app to try again.");
  }, Math.max(0, detail.expires - Date.now()));
  return origin;
}

async function runConnectionDiagnostics() {
  const panel = el("diagPanel");
  const checksEl = el("diagChecks");
  panel.hidden = false;
  el("diagHeadline").textContent = "Checking connection…";
  el("diagNextStep").textContent =
    "Checking extension pairing, account session, server compatibility, and AI app permissions.";
  checksEl.innerHTML = "";
  const report = await collectConnectionDiagnostics(send, dashboard);
  for (const [tag, msg] of report.checks) {
    const li = document.createElement("li");
    li.textContent = `[${tag}] ${msg}`;
    checksEl.append(li);
  }
  el("diagHeadline").textContent = report.headline;
  el("diagNextStep").textContent = report.nextStep;
  el("diagTech").textContent = report.tech;
}

async function renderControls() {
  renderAppSelector();
  renderLegacyCard();
  renderSitesForSelectedApp();
  const pendingOrigin = await renderPendingSiteRequest();
  await renderActiveTabButton(pendingOrigin);
}

async function loadInitial() {
  const stored = await api.storage.local.get([
    "alias",
    "paused",
    "sites",
    "permissionsVersion",
    "appPermissions",
    "legacySites",
    "lastVerifiedTest",
  ]);
  alias = stored.alias || "";
  paused = Boolean(stored.paused);
  permState = normalizePermissionState(stored);
  if (stored.permissionsVersion !== PERMISSIONS_SCHEMA_VERSION || permState.migrated) {
    await savePermState(permState);
  }

  el("welcome").hidden = Boolean(alias);
  el("controls").hidden = !alias;
  el("forget").hidden = !alias;
  el("alias").textContent = alias || "Agent tabs";
  el("nativeRow").hidden = location.pathname !== "/direct/popup.html";
  el("pause").textContent = paused ? "Resume access" : "Pause access";

  await refreshStatus();
  await refreshLocalBanner();
  if (alias) await renderControls();
}

el("connect").onclick = () =>
  void send("pair").catch(() => setFeedback("Could not open pairing tab. Reopen the extension."));
el("checkWelcomeBtn").onclick = () => void runConnectionDiagnostics();
el("checkBtn").onclick = () => void runConnectionDiagnostics();
el("diagCloseBtn").onclick = () => {
  el("diagPanel").hidden = true;
};

el("pause").onclick = async () => {
  try {
    paused = !paused;
    await api.storage.local.set({ paused });
    await send("refresh");
    el("pause").textContent = paused ? "Resume access" : "Pause access";
    setFeedback(
      paused
        ? "Paused. Pending requests stopped; resuming will not replay old actions."
        : "Resumed. Waiting for new AI tab requests.",
    );
    await refreshStatus();
    await renderControls();
  } catch {
    setFeedback("Could not update pause state.");
  }
};

el("appSelect").onchange = () => {
  selectedScopeKey = el("appSelect").value;
  void renderControls();
};

el("modeSelectedBtn").onclick = async () => {
  const entry = currentAppEntry();
  if (!entry || entry.mode === "selected") return;
  const next = setAppMode(permState, scopeFromEntry(entry), "selected");
  await savePermState(next);
  if (!anyAppUsesAuto(next)) await api.permissions.remove(WIDE_PERM).catch(() => {});
  setFeedback(`${entry.clientName} now uses only your chosen sites.`);
  await renderControls();
};

el("narrowModeBtn").onclick = () => el("modeSelectedBtn").click();

el("modeAutoBtn").onclick = async () => {
  const entry = currentAppEntry();
  if (!entry || entry.mode === "auto") return;
  const confirmed = confirm(
    `Allow ${entry.clientName} to automatically open eligible public HTTPS sites in this profile?\n\nSigned-in accounts in this profile can be used. Existing open tabs, private windows, local networks, and browser settings stay excluded.`,
  );
  if (!confirmed) return;
  try {
    const granted = await api.permissions.request(WIDE_PERM);
    if (!granted) {
      setFeedback("Browser denied broad HTTPS permission. Staying on chosen sites.");
      return;
    }
    await savePermState(setAppMode(permState, scopeFromEntry(entry), "auto"));
    setFeedback(`Automatic mode enabled for ${entry.clientName}. You can switch back anytime.`);
    await renderControls();
  } catch {
    setFeedback("Browser did not allow broad site access. Use chosen sites instead.");
  }
};

el("bulkAddBtn").onclick = async () => {
  const entry = currentAppEntry();
  if (!entry) {
    setFeedback("Connect and start a request from an AI app first.");
    return;
  }
  const input = el("bulkSitesInput");
  const { valid, invalid } = parseBulkSiteInput(input.value, site);
  if (!valid.length) {
    setFeedback("Enter one or more public HTTPS domains (e.g. example.com).");
    return;
  }
  try {
    const granted = await api.permissions.request({
      origins: valid.map((origin) => origin + "/*"),
    });
    if (!granted) {
      setFeedback("Browser permission was not granted. Sites were not saved.");
      return;
    }
    await savePermState(addSitesForApp(permState, scopeFromEntry(entry), valid));
    input.value = "";
    const skippedNote = invalid.length ? ` Skipped invalid: ${invalid.join(", ")}` : "";
    setFeedback(`Saved ${valid.length} site(s) for ${entry.clientName}.${skippedNote}`);
    await renderControls();
  } catch {
    setFeedback("Could not grant browser permission for those sites.");
  }
};

el("excludeAddBtn").onclick = async () => {
  const entry = currentAppEntry();
  if (!entry) return;
  const input = el("excludeInput");
  const { valid } = parseBulkSiteInput(input.value, site);
  if (!valid.length) {
    setFeedback("Enter a valid public domain to exclude.");
    return;
  }
  let next = permState;
  for (const origin of valid) {
    next = toggleExcludedSite(next, selectedScopeKey, origin, true);
  }
  await savePermState(next);
  input.value = "";
  setFeedback(`Excluded ${valid.map((o) => new URL(o).host).join(", ")} for ${entry.clientName}.`);
  await renderControls();
};

el("legacyKeepBtn").onclick = async () => {
  const entry = currentAppEntry();
  if (!entry || !permState.legacySites.length) return;
  const granted = await api.permissions
    .request({ origins: permState.legacySites.map((o) => o + "/*") })
    .catch(() => false);
  if (!granted) {
    setFeedback("Browser permission was not granted. Legacy sites remain paused.");
    return;
  }
  await savePermState(resolveLegacySites(permState, scopeFromEntry(entry), permState.legacySites));
  setFeedback(`Assigned previous sites to ${entry.clientName}.`);
  await renderControls();
};

el("legacyClearBtn").onclick = async () => {
  const old = [...permState.legacySites];
  const next = resolveLegacySites(permState, null, []);
  await savePermState(next);
  for (const origin of old) {
    if (!allManagedOrigins(next).includes(origin)) {
      await api.permissions.remove(perm(origin)).catch(() => {});
    }
  }
  setFeedback("Cleared previous profile-wide site permissions.");
  await renderControls();
};

el("revokeAppBtn").onclick = async () => {
  const entry = currentAppEntry();
  if (!entry) return;
  if (!confirm(`Remove all site permissions for ${entry.clientName} in this profile?`)) return;
  const { state: next, unusedOrigins, stillNeedsWide } = revokeAppPermissions(
    permState,
    selectedScopeKey,
  );
  await savePermState(next);
  for (const origin of unusedOrigins) {
    await api.permissions.remove(perm(origin)).catch(() => {});
  }
  if (!stillNeedsWide) await api.permissions.remove(WIDE_PERM).catch(() => {});
  selectedScopeKey = "";
  setFeedback(`Removed site permissions for ${entry.clientName}. Other apps were not affected.`);
  await renderControls();
};

el("testPageBtn").onclick = async () => {
  const diag = await refreshStatus();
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
  const entry = currentAppEntry();
  const allowedOrigin = entry?.sites.some((origin) => origin === TEST_ORIGIN) ?? false;
  const hasExample =
    Boolean(entry) &&
    (entry.mode === "auto" || allowedOrigin) &&
    (await api.permissions.contains(perm(TEST_ORIGIN)));
  el("testTitle").textContent = hasExample
    ? "Connected · Ready to test example.com"
    : "Connected · Test in your AI app";
  el("testBody").textContent =
    `Live connection verified (existing tabs stay private). Ask your AI app: "${TEST_PROMPT}" — once it replies "Example Domain", your real end-to-end setup is verified.`;
};

el("copyPromptBtn").onclick = async () => {
  try {
    await navigator.clipboard.writeText(TEST_PROMPT);
    setFeedback("Copied test prompt. Paste it into ChatGPT or Claude.");
  } catch {
    setFeedback(TEST_PROMPT);
  }
};

el("forget").onclick = async () => {
  if (
    !confirm(
      "Disconnect this entire browser profile and remove local site permissions? Remove its device record in the dashboard too.",
    )
  ) {
    return;
  }
  const origins = [...new Set([...allManagedOrigins(permState), ...permState.legacySites])];
  await send("disconnect");
  for (const origin of origins) {
    await api.permissions.remove(perm(origin)).catch(() => {});
  }
  await api.permissions.remove(WIDE_PERM).catch(() => {});
  location.reload();
};

api.storage.onChanged.addListener((changes, area) => {
  if (area === "session") {
    if (changes.status) void refreshStatus();
    if (changes.pendingSiteRequest) void renderPendingSiteRequest();
  }
  if (area === "local") void loadInitial();
});

await loadInitial();
