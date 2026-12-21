import { site } from "./workspace.js";
import { collectConnectionDiagnostics } from "./diagnostics.js";
import {
  renderAppSelectorView,
  renderDiagnosticsView,
  renderLegacyReviewView,
  renderLocalBannerView,
  renderSiteListsView,
  renderTestCardView,
  statusToneFor,
} from "./popup-sites.js";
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
  setAccessDefault,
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
    ...(nextState.accessDefault ? { accessDefault: nextState.accessDefault } : {}),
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
    setStatusBadge(paused ? "Paused" : (data.status ?? fallback));
  } catch (error) {
    setStatusBadge("Unavailable");
    if (error instanceof Error && error.message) setFeedback(error.message);
  }
  return null;
}

async function refreshLocalBanner() {
  if (location.pathname !== "/direct/popup.html") return;
  try {
    const localState = await send("session.status");
    renderLocalBannerView(el, localState, {
      onApprove: (id) =>
        void send("approval.decide", { id, approved: true })
          .then(() => refreshLocalBanner())
          .catch(() => setFeedback("Could not approve local tab action.")),
      onDeny: (id) =>
        void send("approval.decide", { id, approved: false })
          .then(() => refreshLocalBanner())
          .catch(() => setFeedback("Could not deny local tab action.")),
      onStop: () =>
        void send("session.stop")
          .then(() => refreshLocalBanner())
          .catch(() => setFeedback("Could not stop local tab sharing.")),
    });
  } catch {
    // Standalone browser-direct build has no local bridge worker.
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
    if (!stillUsedByOtherApps) await api.permissions.remove(perm(origin)).catch(() => {});
    setFeedback(`Removed ${new URL(origin).host} for ${clientName}.`);
    await renderControls();
  } catch (error) {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
    setFeedback(`Could not update site access.${detail}`);
  }
}

async function handleRestoreExcluded(origin) {
  try {
    await savePermState(toggleExcludedSite(permState, selectedScopeKey, origin, false));
    await renderControls();
  } catch (error) {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
    setFeedback(`Could not update excluded sites.${detail}`);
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
    button.onclick = () => void allowOriginForScope(origin, scopeFromEntry(entry));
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
    if (prompt) await send("siteResponse", { id: prompt.id, granted: true });
    setFeedback(`Permission saved for ${scope.clientName} on ${new URL(origin).host}.`);
    await renderControls();
  } catch (error) {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
    setFeedback(`Could not grant browser access. Review extension site permissions.${detail}`);
  }
}

async function renderPendingSiteRequest() {
  clearTimeout(activePromptTimer);
  const card = el("request");
  if (!alias || paused) {
    card.hidden = true;
    return null;
  }
  try {
    const detail = await send("siteRequestDetail");
    if (!detail?.origin || detail.expires <= Date.now()) {
      card.hidden = true;
      return null;
    }
    const origin = site(detail.origin);
    const host = new URL(origin).host;
    card.hidden = false;
    el("requester").textContent = `${detail.client} (${detail.connection}) wants to open ${host}`;
    el("requestImpact").textContent =
      `Only ${detail.client} can use ${host} in this profile. Other AI apps will still ask separately.`;
    el("requested").textContent = `Allow ${host} for ${detail.client}`;
    el("requested").onclick = () =>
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
    el("dismiss").onclick = () =>
      void send("siteResponse", { id: detail.id, granted: false })
        .then(() => {
          card.hidden = true;
          setFeedback(`Denied ${host}. No page was opened.`);
        })
        .catch(() => setFeedback("Could not dismiss request."));
    activePromptTimer = setTimeout(
      () => {
        card.hidden = true;
        setFeedback("Site request timed out. Ask your AI app to try again.");
      },
      Math.max(0, detail.expires - Date.now()),
    );
    return origin;
  } catch {
    card.hidden = true;
    return null;
  }
}

async function runConnectionDiagnostics() {
  try {
    el("diagPanel").hidden = false;
    el("diagHeadline").textContent = "Checking connection…";
    el("diagNextStep").textContent =
      "Checking extension pairing, account session, server compatibility, and AI app permissions.";
    el("diagChecks").innerHTML = "";
    renderDiagnosticsView(el, await collectConnectionDiagnostics(send));
  } catch (error) {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
    setFeedback(`Could not run connection diagnostics.${detail}`);
  }
}

let fullAccess = false;

function renderFullAccess() {
  el("controls").classList.toggle("full-on", fullAccess);
  el("fullCard").hidden = !fullAccess;
  // The setup card is a one-time choice: shown until the user picks either option.
  el("accessCard").hidden = !alias || fullAccess || Boolean(permState.accessDefault);
  el("fullToggleBtn").textContent = fullAccess ? "Turn off full control" : "Turn on full control";
  el("pauseFull").textContent = paused ? "Resume browser access" : "Pause browser access";
  // Resume is the one primary action while paused; Pause stays a quiet, secondary choice.
  el("pauseFull").className = paused ? "big-btn" : "big-btn secondary";
  el("fullCard").dataset.state = paused ? "paused" : "on";
  el("fullLabel").textContent = paused ? "Paused" : "Connected \u00b7 full access";
  el("engineNote").textContent = paused
    ? "Your AI cannot see or use this browser until you resume."
    : "Your AI apps can list, open, read and control every eligible HTTPS tab. Turn off full control to choose sites per app.";
  // Per-app site modes only matter while Full access is off.
  for (const id of ["modeSelectedBtn", "modeAutoBtn", "narrowModeBtn"]) {
    if (fullAccess) el(id).disabled = true;
  }
  // One-tab local sharing is a separate, optional path; Full access already covers every tab.
  el("nativeRow").hidden = fullAccess || location.pathname !== "/direct/popup.html";
  if (fullAccess) el("scopeBadge").textContent = "Full access";
  else el("scopeBadge").textContent = anyAppUsesAuto(permState) ? "Auto sites" : "Selected sites";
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

function formatActionTime(ms) {
  return new Date(ms).toLocaleTimeString([], { hour12: false });
}

async function renderActionLog() {
  const list = el("actionLog");
  list.textContent = "";
  let entries = [];
  try {
    entries = (await api.storage.session.get("actionLog")).actionLog ?? [];
  } catch {
    // The log is optional.
  }
  if (!entries.length) {
    const li = document.createElement("li");
    li.textContent = "Nothing yet. Actions your AI takes will appear here.";
    list.append(li);
    return;
  }
  for (const entry of entries.slice(0, 12)) {
    const li = document.createElement("li");
    li.dataset.ok = String(entry.ok);
    li.textContent = `${entry.ok ? "✓" : "✗"} ${formatActionTime(entry.t)} ${actionLabel(entry.what)}`;
    list.append(li);
  }
}

function startFullPermissionRequest() {
  const manifest = api.runtime.getManifest();
  const permissions = (manifest.optional_permissions ?? []).filter((p) => p !== "nativeMessaging");
  const origins = manifest.optional_host_permissions ?? [];
  return api.permissions.request({ permissions, origins });
}

function requestFullBrowserPermissions() {
  // The executor runs synchronously, so the request stays inside the click gesture.
  return new Promise((resolve) => {
    resolve(startFullPermissionRequest());
  }).then(Boolean, () => false);
}

async function setFullControl(on) {
  if (on) {
    // One browser prompt for everything. Only a click in this popup may trigger it.
    const granted = await requestFullBrowserPermissions();
    if (!granted) {
      setFeedback("The browser did not grant full control, so nothing changed.");
      return;
    }
  }
  fullAccess = on;
  await api.storage.local.set({ fullAccess: on });
  await savePermState(setAccessDefault(permState, on ? "auto" : "selected"));
  setFeedback(
    on
      ? "Open-tab access is on. Authorized AI apps can access eligible HTTPS tabs until you pause it."
      : "Full access is off. Your AI is limited to sites you allow.",
  );
  await renderControls();
}

async function chooseAccessDefault(mode) {
  await setFullControl(mode === "auto");
}

async function renderControls() {
  try {
    await renderActionLog();
    selectedScopeKey = renderAppSelectorView(el, permState, selectedScopeKey);
    renderLegacyReviewView(el, permState, selectedScopeKey);
    renderSiteListsView(el, currentAppEntry(), paused, {
      onRemoveSite: (origin, clientName) => void handleRemoveSite(origin, clientName),
      onRestoreExcluded: (origin) => void handleRestoreExcluded(origin),
    });
    renderFullAccess();
    const pendingOrigin = await renderPendingSiteRequest();
    await renderActiveTabButton(pendingOrigin);
  } catch (error) {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
    setFeedback(`Could not refresh extension controls.${detail}`);
  }
}

async function loadInitial() {
  try {
    const stored = await api.storage.local.get([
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
    alias = stored.alias || "";
    paused = Boolean(stored.paused);
    fullAccess = stored.fullAccess === true;
    permState = normalizePermissionState(stored);
    if (stored.permissionsVersion !== PERMISSIONS_SCHEMA_VERSION || permState.migrated) {
      await savePermState(permState);
    }
    if (alias && !fullAccess && !permState.accessDefault && api.permissions?.contains) {
      const alreadyGranted = await api.permissions
        .contains({ permissions: ["tabs"], origins: ["https://*/*"] })
        .catch(() => false);
      if (alreadyGranted) {
        fullAccess = true;
        await api.storage.local.set({ fullAccess: true });
        await savePermState(setAccessDefault(permState, "auto"));
      }
    }
    el("welcome").hidden = Boolean(alias);
    el("controls").hidden = !alias;
    el("forget").hidden = !alias;
    el("alias").textContent = alias || "Browser companion";
    el("nativeRow").hidden = location.pathname !== "/direct/popup.html";
    el("pause").textContent = paused ? "Resume access" : "Pause access";
    await refreshStatus();
    await refreshLocalBanner();
    if (alias) await renderControls();
  } catch (error) {
    setStatusBadge("Unavailable");
    if (error instanceof Error && error.message) setFeedback(error.message);
  }
}

function bindClick(id, fn) {
  el(id).onclick = () => {
    void Promise.resolve(fn()).catch(() => setFeedback("Action failed. Reopen the extension."));
  };
}

bindClick("connect", async () => {
  const wantFull = el("connectFullAccess")?.checked !== false;
  // Must stay the first await inside the click gesture so browsers allow the prompt.
  const granted = wantFull ? await requestFullBrowserPermissions() : false;
  if (granted) {
    fullAccess = true;
    await api.storage.local.set({ fullAccess: true });
    await savePermState(setAccessDefault(permState, "auto"));
  }
  await send("pair");
});
bindClick("accessAutoBtn", () => chooseAccessDefault("auto"));
bindClick("accessAskBtn", () => chooseAccessDefault("selected"));
bindClick("checkWelcomeBtn", runConnectionDiagnostics);
bindClick("checkBtn", runConnectionDiagnostics);
bindClick("diagCloseBtn", () => {
  el("diagPanel").hidden = true;
});
function openMonitor(view) {
  const url = new URL(api.runtime.getURL("monitor.html"));
  url.searchParams.set("view", view);
  return api.tabs.create({ url: url.href });
}
bindClick("settingsBtn", () => openMonitor("settings"));
bindClick("liveLogBtn", () => openMonitor("activity"));
bindClick("fullToggleBtn", () => setFullControl(!fullAccess));
async function togglePause() {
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
}
bindClick("pause", togglePause);
bindClick("pauseFull", togglePause);

el("appSelect").onchange = () => {
  selectedScopeKey = el("appSelect").value;
  void renderControls();
};

bindClick("modeSelectedBtn", async () => {
  const entry = currentAppEntry();
  if (!entry || entry.mode === "selected") return;
  const next = setAppMode(permState, scopeFromEntry(entry), "selected");
  await savePermState(next);
  if (!anyAppUsesAuto(next) && !fullAccess) await api.permissions.remove(WIDE_PERM).catch(() => {});
  setFeedback(`${entry.clientName} now uses only your chosen sites.`);
  await renderControls();
});

bindClick("narrowModeBtn", () => el("modeSelectedBtn").click());

bindClick("modeAutoBtn", async () => {
  const entry = currentAppEntry();
  if (!entry || entry.mode === "auto") return;
  const ok = confirm(
    `Allow ${entry.clientName} to automatically open eligible public HTTPS sites in this profile?\n\nSigned-in accounts in this profile can be used. Existing open tabs, private windows, local networks, and browser settings stay excluded.`,
  );
  if (!ok) return;
  const granted = await api.permissions.request(WIDE_PERM);
  if (!granted) {
    setFeedback("Browser denied broad HTTPS permission. Staying on chosen sites.");
    return;
  }
  await savePermState(setAppMode(permState, scopeFromEntry(entry), "auto"));
  setFeedback(`Automatic mode enabled for ${entry.clientName}. You can switch back anytime.`);
  await renderControls();
});

bindClick("bulkAddBtn", async () => {
  const entry = currentAppEntry();
  if (!entry) return setFeedback("Connect and start a request from an AI app first.");
  const input = el("bulkSitesInput");
  const { valid, invalid } = parseBulkSiteInput(input.value, site);
  if (!valid.length)
    return setFeedback("Enter one or more public HTTPS domains (e.g. example.com).");
  const granted = await api.permissions.request({ origins: valid.map((o) => o + "/*") });
  if (!granted) return setFeedback("Browser permission was not granted. Sites were not saved.");
  await savePermState(addSitesForApp(permState, scopeFromEntry(entry), valid));
  input.value = "";
  const skippedNote = invalid.length ? ` Skipped invalid: ${invalid.join(", ")}` : "";
  setFeedback(`Saved ${valid.length} site(s) for ${entry.clientName}.${skippedNote}`);
  await renderControls();
});

bindClick("excludeAddBtn", async () => {
  const entry = currentAppEntry();
  if (!entry) return;
  const input = el("excludeInput");
  const { valid } = parseBulkSiteInput(input.value, site);
  if (!valid.length) return setFeedback("Enter a valid public domain to exclude.");
  let next = permState;
  for (const origin of valid) next = toggleExcludedSite(next, selectedScopeKey, origin, true);
  await savePermState(next);
  input.value = "";
  setFeedback(`Excluded ${valid.map((o) => new URL(o).host).join(", ")} for ${entry.clientName}.`);
  await renderControls();
});

bindClick("legacyKeepBtn", async () => {
  const entry = currentAppEntry();
  if (!entry || !permState.legacySites.length) return;
  const granted = await api.permissions
    .request({ origins: permState.legacySites.map((o) => o + "/*") })
    .catch(() => false);
  if (!granted)
    return setFeedback("Browser permission was not granted. Legacy sites remain paused.");
  await savePermState(resolveLegacySites(permState, scopeFromEntry(entry), permState.legacySites));
  setFeedback(`Assigned previous sites to ${entry.clientName}.`);
  await renderControls();
});

bindClick("legacyClearBtn", async () => {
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
});

bindClick("revokeAppBtn", async () => {
  const entry = currentAppEntry();
  if (!entry) return;
  if (!confirm(`Remove all site permissions for ${entry.clientName} in this profile?`)) return;
  const {
    state: next,
    unusedOrigins,
    stillNeedsWide,
  } = revokeAppPermissions(permState, selectedScopeKey);
  await savePermState(next);
  for (const origin of unusedOrigins) await api.permissions.remove(perm(origin)).catch(() => {});
  // Full access owns the broad permission; removing one app must never switch it off.
  if (!stillNeedsWide && !fullAccess) await api.permissions.remove(WIDE_PERM).catch(() => {});
  selectedScopeKey = "";
  setFeedback(`Removed site permissions for ${entry.clientName}. Other apps were not affected.`);
  await renderControls();
});

bindClick("testPageBtn", async () => {
  const diag = await refreshStatus();
  const entry = currentAppEntry();
  const allowedOrigin = entry?.sites.some((origin) => origin === TEST_ORIGIN) ?? false;
  const hasExample =
    !paused &&
    Boolean(diag?.wsConnected) &&
    Boolean(entry) &&
    (entry.mode === "auto" || allowedOrigin) &&
    (await api.permissions.contains(perm(TEST_ORIGIN)));
  renderTestCardView(el, { paused, diag, hasExample, testPrompt: TEST_PROMPT });
});

bindClick("copyPromptBtn", async () => {
  try {
    await navigator.clipboard.writeText(TEST_PROMPT);
    setFeedback("Copied test prompt. Paste it into ChatGPT or Claude.");
  } catch {
    setFeedback(TEST_PROMPT);
  }
});

bindClick("forget", async () => {
  if (
    !confirm(
      "Disconnect this entire browser profile and remove local site permissions? Remove its device record in the dashboard too.",
    )
  ) {
    return;
  }
  const origins = [...new Set([...allManagedOrigins(permState), ...permState.legacySites])];
  await send("disconnect");
  for (const origin of origins) await api.permissions.remove(perm(origin)).catch(() => {});
  await api.permissions.remove(WIDE_PERM).catch(() => {});
  location.reload();
});

api.storage.onChanged.addListener((changes, area) => {
  if (area === "session") {
    if (changes.actionLog) void renderActionLog();
    if (changes.status) void refreshStatus();
    if (changes.pendingSiteRequest) void renderPendingSiteRequest();
  }
  if (area === "local") void loadInitial();
});

await loadInitial();
