import { ADVANCED_TOOLS, createAdvanced } from "./advanced.js";
import {
  getAppPermissionEntry,
  isOriginAllowedByAppPolicy,
  normalizePermissionState,
  setAppMode,
} from "./permissions.js";

export const dashboard = "https://ssh-mcp-pro.oaslananka.dev";
export function site(raw) {
  const url = new URL(raw);
  const host = url.hostname;
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/u.test(host) ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    [
      "chromewebstore.google.com",
      "addons.mozilla.org",
      "microsoftedge.microsoft.com",
      "chrome.google.com",
    ].includes(host)
  )
    throw Error("Choose a public HTTPS site");
  return url.origin;
}
const reads = new Set(["browser_list_tabs", "browser_read_page"]);
const controls = new Set([
  "browser_navigate",
  "browser_activate_tab",
  "browser_click",
  "browser_scroll",
  "browser_type",
  "browser_press_keys",
]);
function requireAccess(ok) {
  if (!ok) throw Error("Not permitted");
}

// Ownership is per OAuth grant, in memory, and only assigned at tabs.create.
const LOG_LIMIT = 40;

// Plain-language names for the popup and live log; the raw name stays in `what`.
const ACTION_LABELS = new Map([
  ["browser_list_tabs", "Listed open tabs"],
  ["browser_read_page", "Read a page"],
  ["browser_activate_tab", "Switched tab"],
  ["browser_click", "Clicked on a page"],
  ["browser_type", "Typed into a page"],
  ["browser_press_keys", "Pressed a key"],
  ["browser_scroll", "Scrolled a page"],
  ["browser_close_tab", "Closed a tab"],
  ["browser_evaluate", "Ran a page script"],
  ["browser_pdf", "Saved a page as PDF"],
  ["browser_dialog", "Handled a dialog"],
  ["browser_capture", "Captured page activity"],
]);

function actionLabel(tool, args) {
  if (tool === "browser_navigate") {
    try {
      return `Opened ${new URL(args?.url).host}`;
    } catch {
      return "Opened a page";
    }
  }
  return ACTION_LABELS.get(tool) ?? describeAction(tool, args);
}

function describeAction(tool, args) {
  if (tool === "browser_api") return `${args?.namespace ?? "?"}.${args?.method ?? "?"}`;
  if (tool === "browser_cdp") return String(args?.method ?? "cdp");
  if (tool === "browser_capture") return `capture ${args?.action ?? "?"}`;
  try {
    return typeof args?.url === "string" ? `${tool} ${new URL(args.url).host}` : tool;
  } catch {
    return tool;
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A missing tab or a page that cannot be tracked ends the wait; otherwise wait for the new site to load.
function hasSettled(tab, origin) {
  if (!tab) return true;
  if (tab.status !== "complete") return false;
  try {
    return site(tab.url) === origin;
  } catch {
    return true;
  }
}

export function createWorkspace(api, page, allowed, requestSite = async () => {}) {
  const owned = new Map();
  // Existing tabs are visible only after a Full access listing for this grant.
  const listed = new Map();
  const advanced = createAdvanced(api);
  let stopped = false;
  function forget(tabId) {
    owned.delete(tabId);
    listed.delete(tabId);
    advanced.forget(tabId);
  }
  // Names and hosts only; arguments and page content never reach this log.
  function record(tool, args, ok) {
    return Promise.resolve()
      .then(async () => {
        const { actionLog = [] } = await api.storage.session.get("actionLog");
        const entry = {
          t: Date.now(),
          what: describeAction(tool, args),
          label: actionLabel(tool, args),
          ok,
        };
        await api.storage.session.set({ actionLog: [entry, ...actionLog].slice(0, LOG_LIMIT) });
        return true;
      })
      .catch(() => false); // Logging must never change the outcome of an action.
  }
  async function executeAdvanced(request, policy) {
    requireAccess(
      request.capability === "browser.control" &&
        policy.capabilities["browser.read"] &&
        policy.capabilities["browser.control"] &&
        !stopped &&
        Date.parse(request.deadline) > Date.now(),
    );
    const settings = await api.storage.local.get(["fullAccess", "paused"]);
    requireAccess(settings.fullAccess === true && !settings.paused);
    return advanced.run(request.tool, request.args ?? {});
  }
  async function execute(request, policy) {
    const advancedTool = ADVANCED_TOOLS.has(request.tool);
    try {
      const output = await (advancedTool
        ? executeAdvanced(request, policy)
        : executeBasic(request, policy));
      await record(request.tool, request.args, true);
      return output;
    } catch (error) {
      await record(request.tool, request.args, false);
      throw error;
    }
  }
  function changed(tabId, change, tab) {
    const entry = owned.get(tabId) ?? listed.get(tabId);
    if (!entry) return;
    if (change.url || change.status === "loading") entry.token = null;
    try {
      const destination = change.url ?? (change.status === "complete" ? tab?.url : undefined);
      if (change.status === "complete" && !destination) forget(tabId);
      if (destination && site(destination) !== entry.site) forget(tabId);
    } catch {
      forget(tabId);
    }
  }
  function buildEmptyTabsNextStep(fullAccessEnabled, canOpen) {
    if (fullAccessEnabled) {
      return canOpen
        ? "No eligible public HTTPS tabs are open (internal pages, extension stores, and private windows are excluded). Open a public HTTPS test page such as https://example.com/ or call browser_navigate with tab_id 0."
        : "No eligible public HTTPS tabs are open. Open a permitted public HTTPS page in this browser profile to read it.";
    }
    return canOpen
      ? "No agent tabs are open yet in this session. Call browser_navigate with tab_id 0 and a permitted public HTTPS URL such as https://example.com/."
      : "No permitted tabs are open for this read-only connection.";
  }

  async function listTabs(grant, current, policy, fullAccessEnabled, counts) {
    const tabs = [];
    let unavailable = counts.unavailable;
    for (const [id, item] of [...owned, ...listed]) {
      if (item.grant !== grant) continue;
      try {
        const { entry, tab } = await current(id);
        tabs.push({
          tab_id: id,
          title: (tab.title ?? "").slice(0, 160),
          origin: entry.site,
          url: entry.site,
          active: !!tab.active,
          mode: policy.capabilities["browser.control"] ? "control" : "read",
        });
      } catch {
        // Do not disclose why a specific tab failed revalidation or return its metadata.
        if (listed.has(id)) unavailable++;
      }
    }
    const accessMode = fullAccessEnabled ? "full_access" : "agent_tabs";
    const visibility = fullAccessEnabled
      ? {
          inspected: tabs.length + counts.restricted + unavailable,
          available: tabs.length,
          restricted: counts.restricted,
          unavailable,
        }
      : undefined;
    const result = { tabs, access_mode: accessMode, ...(visibility ? { visibility } : {}) };
    if (tabs.length > 0) return result;
    const canOpen = policy.capabilities["browser.control"] === true;
    return {
      ...result,
      empty_reason: fullAccessEnabled ? "no_eligible_tabs" : "no_agent_tabs_yet",
      next_step: buildEmptyTabsNextStep(fullAccessEnabled, canOpen),
    };
  }
  async function executeBasic(request, policy) {
    const { tool, args, connection_id: connection, grant_revision: revision } = request;
    const read = reads.has(tool);
    const grant = connection + "/" + revision;
    const capability = read ? "browser.read" : "browser.control";
    requireAccess(
      (read || controls.has(tool)) &&
        request.capability === capability &&
        policy.capabilities["browser.read"] &&
        (read || policy.capabilities["browser.control"]),
    );
    function active() {
      requireAccess(!stopped && Date.parse(request.deadline) > Date.now());
    }
    async function permitted(raw, origin) {
      const settings = await api.storage.local.get([
        "sites",
        "paused",
        "permissionsVersion",
        "appPermissions",
        "legacySites",
        "accessDefault",
        "fullAccess",
      ]);
      active();
      requireAccess(!settings.paused && allowed(raw, policy.allowBrowserOrigins ?? []));
      const normalized = normalizePermissionState(settings);
      let decision = isOriginAllowedByAppPolicy(normalized, request, origin);
      // Full access is the person's own switch for this whole browser: every authorized AI app
      // may use any eligible public HTTPS site without a per-app site list. Only the app's
      // explicit exclusions and the SSH MCP Pro dashboard itself keep needing their own choice.
      if (!decision.allowed && settings.fullAccess === true && decision.scopeKey) {
        const entry = getAppPermissionEntry(normalized, decision.scopeKey);
        if (!entry?.excludedSites.includes(origin) && origin !== dashboard) {
          decision = {
            allowed: true,
            requiresWidePermission: true,
            mode: "auto",
            scopeKey: decision.scopeKey,
          };
        }
      }
      if (!decision.allowed) return false;
      const hasOrigin = await api.permissions.contains({ origins: [origin + "/*"] });
      if (hasOrigin) return true;
      if (decision.requiresWidePermission) {
        const wide = await api.permissions.contains({ origins: ["https://*/*"] });
        // Make a new app visible in the popup so its sites can be excluded.
        if (wide && !getAppPermissionEntry(normalized, decision.scopeKey)) {
          const next = setAppMode(
            normalized,
            {
              scopeKey: decision.scopeKey,
              connectionId: request.connection_id ?? "",
              userId: request.user_id ?? "",
              clientName: request.site_client ?? "",
            },
            "auto",
          );
          await api.storage.local.set({ appPermissions: next.appPermissions });
        }
        return wide;
      }
      return false;
    }
    async function check(raw) {
      const origin = site(raw);
      if (!(await permitted(raw, origin))) {
        active();
        if (!(tool === "browser_navigate" && args.tab_id === 0)) {
          throw new Error(`Site permission required for ${new URL(origin).host}`);
        }
        const approved = await requestSite(origin, request);
        if (!approved) {
          throw new Error(`Site permission required for ${new URL(origin).host}`);
        }
        requireAccess(await permitted(raw, origin));
      }
      active();
      return origin;
    }
    // tabs.update resolves before the new page commits. Wait briefly so the next call sees the new site.
    function settle(tabId, origin, attempts = 50) {
      active();
      return api.tabs
        .get(tabId)
        .catch(() => null)
        .then((tab) =>
          hasSettled(tab, origin) || attempts <= 1
            ? undefined
            : settleAgain(tabId, origin, attempts),
        );
    }
    function settleAgain(tabId, origin, attempts) {
      return pause(100).then(() => settle(tabId, origin, attempts - 1));
    }
    // A tab stays on its own site unless Full access lets this app move it anywhere eligible.
    async function moveTab(tabId, url, origin) {
      const { entry } = await current(tabId);
      const previous = entry.site;
      const crossSite = previous !== origin;
      requireAccess(!crossSite || (await fullAccess()));
      entry.token = null;
      entry.site = origin;
      try {
        await api.tabs.update(tabId, { url });
      } catch (error) {
        entry.site = previous;
        throw error;
      }
      if (crossSite) await settle(tabId, origin);
      return { tab_id: tabId, url, origin };
    }
    async function fullAccess() {
      const state = await api.storage.local.get(["fullAccess", "paused"]);
      active();
      return (
        state.fullAccess === true && !state.paused && policy.capabilities["browser.read"] === true
      );
    }
    async function refreshTabs() {
      listed.clear();
      const counts = { restricted: 0, unavailable: 0 };
      if (!(await fullAccess())) return counts;
      const candidates = await api.tabs.query({ status: "complete" });
      active();
      for (const tab of candidates) {
        // Do not return or count private windows, including unknown privacy state.
        if (tab.incognito !== false || owned.has(tab.id)) continue;
        if (tab.pendingUrl || !Number.isSafeInteger(tab.id) || tab.id <= 0 || !tab.url) {
          counts.unavailable++;
          continue;
        }
        try {
          listed.set(tab.id, { site: site(tab.url), grant, token: null });
        } catch {
          counts.restricted++;
        }
      }
      return counts;
    }
    async function current(id) {
      const external = !owned.has(id);
      const entry = owned.get(id) ?? listed.get(id);
      requireAccess(entry && entry.grant === grant);
      if (external) requireAccess(await fullAccess());
      const tab = await api.tabs.get(id);
      requireAccess(
        !tab.incognito &&
          !tab.pendingUrl &&
          tab.status === "complete" &&
          (await check(tab.url)) === entry.site &&
          (external
            ? tab.incognito === false && listed.get(id) === entry && (await fullAccess())
            : owned.get(id) === entry),
      );
      return { entry, tab };
    }
    active();
    if (tool === "browser_list_tabs") {
      const fullAccessEnabled = await fullAccess();
      const counts = await refreshTabs();
      const result = await listTabs(grant, current, policy, fullAccessEnabled, counts);
      if (fullAccessEnabled) requireAccess(await fullAccess());
      return result;
    }
    const id = args.tab_id;
    requireAccess(Number.isSafeInteger(id) && id >= 0);
    if (tool === "browser_navigate") {
      requireAccess(typeof args.url === "string" && args.url.length <= 2048);
      const origin = await check(args.url);
      if (id === 0) {
        requireAccess(owned.size < 12);
        const tab = await api.tabs.create({ url: args.url, active: true });
        active();
        requireAccess(!tab.incognito && Number.isInteger(tab.id));
        owned.set(tab.id, { site: origin, grant, token: null });
        return { tab_id: tab.id, url: args.url, origin };
      }
      return moveTab(id, args.url, origin);
    }
    const { entry } = await current(id);
    if (tool === "browser_activate_tab") {
      await api.tabs.update(id, { active: true });
      return { tab_id: id, activated: true, origin: entry.site };
    }
    return documentAction(id, entry, current, tool, args);
  }
  async function documentAction(id, entry, current, tool, args) {
    // Bind every script including the final mutation to the same top document.
    const [probe] = await api.scripting.executeScript({
      target: { tabId: id, frameIds: [0] },
      func: () => location.origin,
    });
    requireAccess(probe?.result === entry.site && probe.documentId);
    async function run(func, ...params) {
      requireAccess((await current(id)).entry === entry);
      const [injection] = await api.scripting.executeScript({
        target: { tabId: id, documentIds: [probe.documentId] },
        func,
        args: params,
      });
      requireAccess(
        injection?.documentId === probe.documentId &&
          injection.result &&
          injection.result.ok !== false,
      );
      return injection.result;
    }
    requireAccess((await run(page.detectSensitivePageState)).sensitiveVisible === false);
    if (tool === "browser_read_page") {
      const token = crypto.randomUUID();
      const snapshot = await run(page.extractPageSnapshot, token);
      requireAccess(snapshot.origin === entry.site && (await current(id)).entry === entry);
      entry.token = token;
      return { ...snapshot, url: entry.site };
    }
    return interact(tool, args, run, entry.token);
  }
  async function interact(tool, args, run, token) {
    requireAccess(token);
    if (tool === "browser_click") {
      const preview = await run(page.inspectOrClickElement, args.ref, token, false, null);
      requireAccess(preview.requiresConfirmation === false && preview.fingerprint);
      return run(page.inspectOrClickElement, args.ref, token, true, preview.fingerprint, false);
    }
    if (tool === "browser_type") {
      requireAccess(typeof args.text === "string" && args.text.length <= 4096);
      return run(page.typeIntoElement, args.ref, token, args.text);
    }
    if (tool === "browser_press_keys") {
      requireAccess(typeof args.key === "string");
      return run(page.pressAllowedKeys, token, [args.key]);
    }
    requireAccess(
      tool === "browser_scroll" && Number.isInteger(args.delta_y) && Math.abs(args.delta_y) <= 2000,
    );
    return run(page.scrollPageBounded, token, 0, args.delta_y);
  }
  return {
    execute,
    hasOwnedTabs: () => owned.size > 0,
    changed,
    forget,
    stop() {
      stopped = true;
      owned.clear();
      listed.clear();
    },
  };
}
