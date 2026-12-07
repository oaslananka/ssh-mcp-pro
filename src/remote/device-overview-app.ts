/**
 * Self-contained MCP Apps view. The sandbox communicates only through its
 * host's JSON-RPC bridge. In particular, no bearer credentials or direct
 * network permissions are available to the view.
 *
 * https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
 */
export const DEVICE_OVERVIEW_RESOURCE_URI = "ui://ssh-mcp-pro/device-overview.html";
export const DEVICE_OVERVIEW_MIME = "text/html;profile=mcp-app";

const DEVICE_OVERVIEW_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>My devices · SSH MCP Pro</title>
  <style>
    :root { font: 15px/1.5 system-ui, -apple-system, sans-serif; color-scheme: light dark; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 16px; background: transparent; color: CanvasText; }
    main { max-width: 620px; margin: auto; border: 1px solid color-mix(in srgb, CanvasText 14%, transparent); border-radius: 16px; padding: 16px; }
    header, .toolbar, .device { display: flex; gap: 12px; align-items: center; justify-content: space-between; }
    header { flex-wrap: wrap; }
    h1 { font-size: 1.1rem; margin: 0; letter-spacing: -.015em; }
    .sub, .updated, .help { color: GrayText; font-size: .84rem; }
    .sub { margin: 3px 0 12px; }
    .toolbar { flex-wrap: wrap; margin: 14px 0 8px; }
    button { font: inherit; cursor: pointer; border: 1px solid color-mix(in srgb, CanvasText 28%, transparent); background: Canvas; color: CanvasText; padding: 8px 12px; border-radius: 9px; min-height: 40px; }
    button:focus-visible { outline: 3px solid Highlight; outline-offset: 2px; }
    button:disabled { opacity: .6; cursor: not-allowed; }
    ul { list-style: none; margin: 8px 0 0; padding: 0; }
    .device { border-top: 1px solid color-mix(in srgb, CanvasText 12%, transparent); padding: 12px 2px; gap: 10px; }
    .label { font-weight: 600; overflow-wrap: anywhere; }
    .details { font-size: .82rem; color: GrayText; }
    .state { flex: none; padding: 3px 9px; border-radius: 999px; border: 1px solid currentColor; text-transform: capitalize; font-size: .8rem; }
    .online { color: #19835c; } .offline { color: GrayText; } .pending { color: #97620e; } .revoked { color: #b33a38; }
    #message { min-height: 1.5em; }
    .empty { padding: 18px 0; color: GrayText; }
    @media(prefers-color-scheme: dark) { .online {color:#6cdda9} .pending {color:#e6c36e} .revoked {color:#ffa7a1} }
    @media(max-width:360px) { .device {align-items:flex-start;flex-direction:column} }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>My devices</h1>
      <span class="help">Read-only overview</span>
    </header>
    <p class="sub">Only devices granted to this AI connection are shown.</p>
    <div class="toolbar">
      <button id="refresh" type="button" disabled>Refresh status</button>
      <button id="dashboard" type="button" disabled>Open dashboard</button>
    </div>
    <p id="message" role="status" aria-live="polite">Connecting to your AI host…</p>
    <ul id="devices" aria-label="Your devices"></ul>
    <p id="updated" class="updated"></p>
    <p class="help">If controls are unavailable, use the text device list or your browser dashboard.</p>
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
        if (!data || !Array.isArray(data.agents)) return null;
        return data;
      }
      function render(result) {
        const data = readDevices(result);
        if (!data || data.agents.length > 200) {
          showUnavailable("Device data is unavailable. Try refreshing or use the text device list.");
          return;
        }
        list.replaceChildren();
        for (const item of data.agents) {
          if (!item || typeof item !== "object") continue;
          const row = document.createElement("li");
          row.className = "device";
          const body = document.createElement("div");
          const label = document.createElement("div");
          label.className = "label";
          label.textContent = typeof item.alias === "string" ? item.alias : "Device";
          body.append(label);
          const details = document.createElement("div");
          details.className = "details";
          const seen = typeof item.last_seen_at === "string" ? Date.parse(item.last_seen_at) : NaN;
          details.textContent = Number.isFinite(seen) ? "Last seen " + new Date(seen).toLocaleString() : "No recent activity";
          body.append(details);
          const tag = document.createElement("span");
          const state = ["online", "offline", "pending", "revoked"].includes(item.status) ? item.status : "offline";
          tag.className = "state " + state;
          tag.textContent = state;
          row.append(body, tag);
          list.append(row);
        }
        setStatus(data.sample_data === true ? "Sample device preview" : list.childElementCount + " devices visible");
        updated.textContent = "Updated " + new Date().toLocaleTimeString();
        sizeChanged();
      }
      async function refresh() {
        if (!canRefresh || refreshing) return;
        setRefreshPending(true);
        setStatus("Refreshing device status…");
        try {
          const result = await sendRequest("tools/call", { name: "list_agents", arguments: {} });
          if (result?.isError) throw new Error("Device read was denied");
          render(result);
        } catch {
          showUnavailable("Unable to refresh. Try again or verify this connection has device-read access.");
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
        if (result?.protocolVersion !== "2026-01-26") throw new Error("Unsupported host protocol");
        canRefresh = Boolean(result.hostCapabilities?.serverTools);
        canOpen = Boolean(result.hostCapabilities?.openLinks);
        setRefreshPending(false);
        dashboardButton.disabled = !canOpen;
        notify("ui/notifications/initialized");
        if (!updated.textContent) setStatus("Waiting for device data…");
        sizeChanged();
      }).catch(() => showUnavailable("Unable to connect to the AI host. Use the text device list."));
    })();
  </script>
</body>
</html>`;

export function createDeviceOverviewAppResource(publicBaseUrl: string) {
  const dashboardUrl = new URL("/dashboard", publicBaseUrl).toString();
  // Escape HTML delimiters even if a future configurable URL gains a path.
  const safeJson = JSON.stringify(dashboardUrl).replace(
    /[<>&]/gu,
    (char) => String.raw`\u` + (char.codePointAt(0) ?? 0).toString(16).padStart(4, "0"),
  );
  return {
    uri: DEVICE_OVERVIEW_RESOURCE_URI,
    mimeType: DEVICE_OVERVIEW_MIME,
    text: DEVICE_OVERVIEW_HTML.replace("__DASHBOARD_JSON__", safeJson),
    _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
  };
}
