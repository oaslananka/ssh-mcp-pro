/**
 * Shared pieces of the self-contained MCP Apps views. Views talk to the host
 * only through the JSON-RPC postMessage bridge of the MCP Apps extension
 * (io.modelcontextprotocol/ui, protocol 2026-01-26); they never receive bearer
 * credentials or network access (CSP connect-src stays 'none').
 *
 * https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
 */
export const MCP_APP_MIME = "text/html;profile=mcp-app";

/** Host-provided design tokens with neutral fallbacks (spec-standard variable names). */
export const MCP_APP_BASE_CSS = String.raw`
:root {
  color-scheme: light dark;
  --color-background-primary: light-dark(#ffffff, #12141a);
  --color-background-secondary: light-dark(#f5f6f8, #1a1d25);
  --color-background-tertiary: light-dark(#eceef2, #232733);
  --color-text-primary: light-dark(#14161c, #f1f3f7);
  --color-text-secondary: light-dark(#596070, #a3aab8);
  --color-text-success: light-dark(#13795b, #5fd8a8);
  --color-text-warning: light-dark(#8a5a00, #f0c46b);
  --color-text-danger: light-dark(#b42318, #ff9c94);
  --color-text-info: light-dark(#1f5fd6, #8ab4ff);
  --color-border-primary: light-dark(rgb(20 22 28 / 14%), rgb(241 243 247 / 13%));
  --color-border-secondary: light-dark(rgb(20 22 28 / 8%), rgb(241 243 247 / 8%));
  --color-ring-primary: light-dark(#2f6bff, #7aa2ff);
  --font-sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, "SF Mono", "Cascadia Code", Consolas, monospace;
  --font-text-sm-size: 0.8125rem;
  --font-text-md-size: 0.9375rem;
  --font-weight-medium: 500;
  --font-weight-semibold: 600;
  --border-radius-sm: 8px;
  --border-radius-md: 12px;
  --border-radius-lg: 16px;
  --border-radius-full: 999px;
  --shadow-sm: 0 1px 2px rgb(0 0 0 / 8%);
  --shadow-md: 0 8px 24px rgb(0 0 0 / 12%);
}
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }
* { box-sizing: border-box; }
html, body { margin: 0; background: transparent; }
body {
  font: var(--font-text-md-size)/1.5 var(--font-sans);
  color: var(--color-text-primary);
  -webkit-font-smoothing: antialiased;
}
button, input { font: inherit; color: inherit; }
button {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 36px; padding: 0 12px; cursor: pointer;
  border: 1px solid var(--color-border-primary); border-radius: var(--border-radius-sm);
  background: var(--color-background-primary); font-weight: var(--font-weight-medium);
  transition: background .15s ease, border-color .15s ease, transform .05s ease;
}
button:hover:not(:disabled) { background: var(--color-background-secondary); }
button:active:not(:disabled) { transform: translateY(1px); }
button:focus-visible, input:focus-visible { outline: 2px solid var(--color-ring-primary); outline-offset: 2px; }
button:disabled { opacity: .5; cursor: not-allowed; }
button[aria-pressed="true"] { border-color: var(--color-ring-primary); color: var(--color-text-info); }
.muted { color: var(--color-text-secondary); font-size: var(--font-text-sm-size); }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
`;

/**
 * Minimal View-side bridge: request/notify, host theming, size reporting and
 * display-mode switching. Exposes window.mcpApp to the view script.
 */
export const MCP_APP_BRIDGE_JS = String.raw`
(() => {
  "use strict";
  const pending = new Map();
  const listeners = new Map();
  let nextId = 1;
  let host = { capabilities: {}, context: {}, displayMode: "inline" };
  function post(message) { window.parent.postMessage(Object.assign({ jsonrpc: "2.0" }, message), "*"); }
  function request(method, params, timeoutMs) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("Host request timed out")); }, timeoutMs || 30000);
      pending.set(id, { resolve, reject, timer });
      post({ id, method, params: params || {} });
    });
  }
  function notify(method, params) { post({ method, params: params || {} }); }
  function on(method, handler) { listeners.set(method, handler); }
  function applyContext(context) {
    if (!context || typeof context !== "object") return;
    host.context = Object.assign({}, host.context, context);
    const root = document.documentElement;
    if (context.theme === "light" || context.theme === "dark") root.dataset.theme = context.theme;
    const variables = context.styles && context.styles.variables;
    if (variables && typeof variables === "object") {
      for (const [name, value] of Object.entries(variables)) {
        if (/^--[a-z0-9-]+$/.test(name) && typeof value === "string" && value.length < 400) root.style.setProperty(name, value);
      }
    }
    const fonts = context.styles && context.styles.css && context.styles.css.fonts;
    if (typeof fonts === "string" && fonts.length < 20000 && !document.getElementById("host-fonts")) {
      const style = document.createElement("style"); style.id = "host-fonts"; style.textContent = fonts; document.head.append(style);
    }
    if (typeof context.displayMode === "string") { host.displayMode = context.displayMode; root.dataset.displayMode = context.displayMode; }
    const insets = context.safeAreaInsets;
    if (insets) for (const side of ["top", "right", "bottom", "left"]) if (Number.isFinite(insets[side])) root.style.setProperty("--safe-" + side, insets[side] + "px");
    const handler = listeners.get("context"); if (handler) handler(host.context);
  }
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || !event.data || event.data.jsonrpc !== "2.0") return;
    const data = event.data;
    if (Object.hasOwn(data, "id") && !Object.hasOwn(data, "method")) {
      const entry = pending.get(data.id); if (!entry) return;
      pending.delete(data.id); clearTimeout(entry.timer);
      if (data.error) entry.reject(new Error(data.error.message || "Host request failed")); else entry.resolve(data.result);
      return;
    }
    if (data.method === "ui/notifications/host-context-changed") { applyContext(data.params); return; }
    if (data.method === "ui/resource-teardown") { post({ id: data.id, result: {} }); return; }
    if (data.method === "ping" && Object.hasOwn(data, "id")) { post({ id: data.id, result: {} }); return; }
    const handler = listeners.get(data.method); if (handler) handler(data.params || {});
  });
  let lastSize = "";
  const reportSize = () => {
    const width = Math.ceil(document.documentElement.scrollWidth), height = Math.ceil(document.documentElement.scrollHeight);
    const key = width + "x" + height; if (key === lastSize) return; lastSize = key;
    notify("ui/notifications/size-changed", { width, height });
  };
  new ResizeObserver(() => requestAnimationFrame(reportSize)).observe(document.documentElement);
  window.mcpApp = {
    request, notify, on, host,
    callTool: (name, args) => request("tools/call", { name, arguments: args || {} }, 60000),
    canCallTools: () => Boolean(host.capabilities.serverTools),
    canOpenLinks: () => Boolean(host.capabilities.openLinks),
    supportsMode: (mode) => Array.isArray(host.context.availableDisplayModes) && host.context.availableDisplayModes.includes(mode),
    requestDisplayMode: (mode) => request("ui/request-display-mode", { mode }).then((result) => {
      if (result && typeof result.mode === "string") applyContext({ displayMode: result.mode });
      return result;
    }),
    start(appInfo, displayModes) {
      return request("ui/initialize", {
        appInfo, protocolVersion: "2026-01-26",
        appCapabilities: { availableDisplayModes: displayModes }
      }, 15000).then((result) => {
        host.capabilities = (result && result.hostCapabilities) || {};
        applyContext((result && result.hostContext) || {});
        notify("ui/notifications/initialized");
        reportSize();
        return result;
      });
    }
  };
})();
`;
