/**
 * Self-contained MCP Apps view. The sandbox communicates only through its
 * host's JSON-RPC bridge. In particular, no bearer credentials or direct
 * network permissions are available to the view.
 *
 * https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
 */
import { MCP_APP_BASE_CSS, MCP_APP_MIME } from "./mcp-app-shared.js";

export const DEVICE_OVERVIEW_RESOURCE_URI = "ui://ssh-mcp-pro/device-overview.html";
export const DEVICE_OVERVIEW_MIME = MCP_APP_MIME;

const DEVICE_OVERVIEW_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>My devices · SSH MCP Pro</title>
  <style>${MCP_APP_BASE_CSS}
    body { padding: 12px; }
    main { max-width: 680px; margin: auto; display: grid; gap: 12px; }
    header { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 10px; }
    h1 { font-size: 1.05rem; margin: 0; letter-spacing: -.01em; }
    .sub { margin: 2px 0 0; }
    .toolbar { display: flex; gap: 6px; flex-wrap: wrap; }
    ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
    .device { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 12px; padding: 12px 14px;
      border: 1px solid var(--color-border-secondary); border-radius: var(--border-radius-md);
      background: var(--color-background-primary); box-shadow: var(--shadow-sm); }
    .tile { width: 38px; height: 38px; border-radius: 10px; display: grid; place-items: center; font-size: 18px;
      background: var(--color-background-secondary); border: 1px solid var(--color-border-secondary); }
    .label { font-weight: var(--font-weight-semibold); overflow-wrap: anywhere; }
    .details { font-size: var(--font-text-sm-size); color: var(--color-text-secondary); }
    .badges { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
    .state, .badge { padding: 2px 10px; border-radius: var(--border-radius-full); font-size: .75rem; font-weight: var(--font-weight-medium);
      border: 1px solid currentColor; white-space: nowrap; }
    .badge { color: var(--color-text-info); }
    .state::before { content: ""; display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: currentColor; margin-right: 6px; vertical-align: middle; }
    .online { color: var(--color-text-success); } .offline { color: var(--color-text-secondary); }
    .pending { color: var(--color-text-warning); } .revoked { color: var(--color-text-danger); }
    #message { min-height: 1.4em; margin: 0; }
    .updated, .help { margin: 0; }
    @media (max-width: 380px) { .device { grid-template-columns: auto 1fr; } .badges { grid-column: 1 / -1; justify-content: flex-start; } }
  </style>
</head>
<body>
  <main>
    <header>
      <div><h1>My devices</h1><p class="sub muted">Only devices granted to this AI connection are shown.</p></div>
      <div class="toolbar">
        <button id="refresh" type="button" disabled>↻ Refresh</button>
        <button id="dashboard" type="button" disabled>Open dashboard ↗</button>
      </div>
    </header>
    <p id="message" role="status" aria-live="polite">Connecting to your AI host…</p>
    <ul id="devices" aria-label="Your devices"></ul>
    <p id="updated" class="updated muted"></p>
    <p class="help muted">If controls are unavailable, use the text device list or your browser dashboard.</p>
  </main>
  <script>
    (() => {
      "use strict";
      const dashboardUrl = __DASHBOARD_JSON__;
      const refreshButton = document.getElementById("refresh");
      const dashboardButton = document.getElementById("dashboard");
      const status = document.getElementById("message");
      const list = document.getElementById("devices");
      const updated = document.getElementById("updated");
      const pending = new Map();
      let nextId = 1, canRefresh = false, canOpen = false, refreshing = false, opening = false;
      let displayedRevision = 0;
      const requestTimeoutMs = 15000;
      refreshButton.disabled = true;
      dashboardButton.disabled = true;
      function sendRequest(method, params) {
        const id = nextId++;
        const promise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error("Host request timed out"));
          }, requestTimeoutMs);
          pending.set(id, { resolve, reject, timer });
        });
        window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
        return promise;
      }
      function notify(method, params = {}) {
        window.parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
      }
      function setStatus(message) { status.textContent = message; }
      function applyHostContext(context) {
        const root = document.documentElement;
        if (!root || !root.style || !context || typeof context !== "object") return;
        if (context.theme === "light" || context.theme === "dark") root.dataset.theme = context.theme;
        const variables = context.styles && context.styles.variables;
        if (variables && typeof variables === "object") {
          for (const [name, value] of Object.entries(variables)) {
            if (/^--[a-z0-9-]+$/.test(name) && typeof value === "string" && value.length < 400) root.style.setProperty(name, value);
          }
        }
      }
      function setRefreshPending(value) {
        refreshing = value;
        refreshButton.disabled = !canRefresh || value;
      }
      function sizeChanged() {
        notify("ui/notifications/size-changed", {
          width: document.body.scrollWidth, height: document.body.scrollHeight
        });
      }
      function showUnavailable(message) {
        list.replaceChildren();
        updated.textContent = "";
        setStatus(message);
        sizeChanged();
      }
      function readDevices(result) {
        if (!result || typeof result !== "object" || result.isError) return null;
        let data = result.structuredContent;
        if (!data && Array.isArray(result.content)) {
          const text = result.content.find((item) => item && item.type === "text")?.text;
          if (typeof text === "string") {
            try { data = JSON.parse(text); } catch { return null; }
          }
        }
        const devices = data && (Array.isArray(data.agents) ? data.agents : data.devices);
        return Array.isArray(devices) ? { ...data, agents: devices } : null;
      }
      function render(result) {
        const data = readDevices(result);
        if (!data || data.agents.length > 200) {
          showUnavailable("Device data is unavailable. Try refreshing or use the text device list.");
          return;
        }
        displayedRevision += 1;
        list.replaceChildren();
        for (const item of data.agents) {
          if (!item || typeof item !== "object") continue;
          const row = document.createElement("li");
          row.className = "device";
          const tile = document.createElement("span");
          tile.className = "tile";
          const platform = item.host_metadata && typeof item.host_metadata.platform === "string" ? item.host_metadata.platform : "";
          tile.textContent = platform === "win32" ? "⊞" : platform === "darwin" ? "⌘" : platform === "linux" ? "🐧" : "▣";
          row.append(tile);
          const body = document.createElement("div");
          const label = document.createElement("div");
          label.className = "label";
          const name = item.alias ?? item.name;
          label.textContent = typeof name === "string" ? name : "Device";
          body.append(label);
          const details = document.createElement("div");
          details.className = "details";
          const seen = typeof item.last_seen_at === "string" ? Date.parse(item.last_seen_at) : NaN;
          const os = item.host_metadata && typeof item.host_metadata.os === "string" ? item.host_metadata.os + " · " : "";
          details.textContent = os + (Number.isFinite(seen) ? "Last seen " + new Date(seen).toLocaleString() : "No recent activity");
          body.append(details);
          const badges = document.createElement("span");
          badges.className = "badges";
          if (item.desktop && item.desktop.control === true) {
            const badge = document.createElement("span");
            badge.className = "badge";
            badge.textContent = "Desktop control";
            badges.append(badge);
          }
          const tag = document.createElement("span");
          const state = ["online", "offline", "pending", "revoked"].includes(item.status) ? item.status : "offline";
          tag.className = "state " + state;
          tag.textContent = state.charAt(0).toUpperCase() + state.slice(1);
          badges.append(tag);
          row.append(body, badges);
          list.append(row);
        }
        setStatus(data.sample_data === true ? "Sample device preview" : list.childElementCount + " devices visible");
        updated.textContent = "Updated " + new Date().toLocaleTimeString();
        sizeChanged();
      }
      async function refresh() {
        if (!canRefresh || refreshing) return;
        const revisionBefore = displayedRevision;
        setRefreshPending(true);
        setStatus("Refreshing device status…");
        try {
          const result = await sendRequest("tools/call", { name: "__DEVICE_LIST_TOOL__", arguments: {} });
          if (result?.isError) throw new Error("Device read was denied");
          render(result);
        } catch {
          // An initial tool-result notification can arrive during a refresh.
          // Do not overwrite newer authorized data because an older read failed.
          if (displayedRevision === revisionBefore) {
            showUnavailable("Unable to refresh. Try again or verify this connection has device-read access.");
          }
        } finally {
          setRefreshPending(false);
        }
      }
      window.addEventListener("message", (event) => {
        if (event.source !== window.parent || !event.data || event.data.jsonrpc !== "2.0") return;
        const data = event.data;
        if (Object.hasOwn(data, "id") && !Object.hasOwn(data, "method") && pending.has(data.id)) {
          const promise = pending.get(data.id);
          pending.delete(data.id);
          clearTimeout(promise.timer);
          if (data.error) promise.reject(new Error("Host request failed"));
          else promise.resolve(data.result);
          return;
        }
        if (data.method === "ui/notifications/tool-result") render(data.params);
        if (data.method === "ui/notifications/host-context-changed") applyHostContext(data.params);
        if (data.method === "ui/notifications/tool-cancelled") showUnavailable("Request cancelled. Try refreshing.");
      });
      refreshButton.addEventListener("click", () => { void refresh(); });
      dashboardButton.addEventListener("click", () => {
        if (!canOpen || opening) return;
        opening = true;
        dashboardButton.disabled = true;
        void sendRequest("ui/open-link", { url: dashboardUrl })
          .catch(() => setStatus("Open the authenticated dashboard from your browser."))
          .finally(() => {
            opening = false;
            dashboardButton.disabled = !canOpen;
            sizeChanged();
          });
      });
      void sendRequest("ui/initialize", {
        protocolVersion: "2026-01-26",
        appInfo: { name: "ssh-mcp-pro-device-overview", version: "1.0.0" },
        appCapabilities: { availableDisplayModes: ["inline"] }
      }).then((result) => {
        if (typeof result?.protocolVersion !== "string") throw new Error("Unsupported host protocol");
        applyHostContext(result.hostContext);
        canRefresh = Boolean(result.hostCapabilities?.serverTools);
        canOpen = Boolean(result.hostCapabilities?.openLinks);
        setRefreshPending(false);
        dashboardButton.disabled = !canOpen;
        notify("ui/notifications/initialized");
        if (!updated.textContent) setStatus(canRefresh ? "Loading granted devices…" : "Waiting for device data…");
        sizeChanged();
        // Some hosts never deliver the originating tool-result notification.
        // Give the host a short chance to deliver it before one read-only fallback.
        if (canRefresh) setTimeout(() => {
          if (displayedRevision === 0) void refresh();
        }, 400);
      }).catch(() => showUnavailable("Unable to connect to the AI host. Use the text device list."));
    })();
  </script>
</body>
</html>`;

export function createDeviceOverviewAppResource(
  publicBaseUrl: string,
  sandboxDomain?: string,
  deviceListTool: "list_agents" | "list_devices" = "list_agents",
) {
  const dashboardUrl = new URL("/dashboard", publicBaseUrl).toString();
  // Escape HTML delimiters even if a future configurable URL gains a path.
  const safeJson = JSON.stringify(dashboardUrl).replace(
    /[<>&]/gu,
    (char) => String.raw`\u` + (char.codePointAt(0) ?? 0).toString(16).padStart(4, "0"),
  );
  return {
    uri: DEVICE_OVERVIEW_RESOURCE_URI,
    mimeType: DEVICE_OVERVIEW_MIME,
    text: DEVICE_OVERVIEW_HTML.replace("__DASHBOARD_JSON__", safeJson).replace(
      "__DEVICE_LIST_TOOL__",
      deviceListTool,
    ),
    _meta: {
      ui: {
        domain: sandboxDomain ?? new URL(publicBaseUrl).origin,
        csp: { connectDomains: [], resourceDomains: [] },
        prefersBorder: true,
      },
    },
  };
}
