import { MCP_APP_BASE_CSS, MCP_APP_BRIDGE_JS, MCP_APP_MIME } from "./mcp-app-shared.js";

/**
 * Live desktop view for desktop_screenshot results. The user can refresh the
 * screen and, after switching on "Control", click, type and press keys; each
 * interaction is a host-mediated tools/call that the server authorizes exactly
 * like a model-initiated call.
 */
export const DESKTOP_VIEWER_RESOURCE_URI = "ui://ssh-mcp-pro/desktop-viewer.html";

const DESKTOP_VIEWER_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Desktop · SSH MCP Pro</title>
<style>${MCP_APP_BASE_CSS}
body { padding: 10px calc(10px + var(--safe-right, 0px)) calc(10px + var(--safe-bottom, 0px)) calc(10px + var(--safe-left, 0px)); }
.shell { display: grid; gap: 10px; }
.bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.ident { display: flex; align-items: center; gap: 10px; min-width: 0; }
.dot { width: 9px; height: 9px; border-radius: 50%; background: var(--color-text-success); box-shadow: 0 0 0 4px color-mix(in srgb, var(--color-text-success) 18%, transparent); flex: none; }
.dot.idle { background: var(--color-text-secondary); box-shadow: none; }
.name { font-weight: var(--font-weight-semibold); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.actions { display: flex; gap: 6px; flex-wrap: wrap; }
.stage { position: relative; border-radius: var(--border-radius-lg); overflow: hidden; background: var(--color-background-tertiary);
  border: 1px solid var(--color-border-secondary); box-shadow: var(--shadow-md); min-height: 120px; display: grid; place-items: center; }
.stage.control { outline: 2px solid var(--color-ring-primary); outline-offset: 2px; cursor: crosshair; }
.stage img { display: block; width: 100%; height: auto; user-select: none; -webkit-user-drag: none; }
:root[data-display-mode="fullscreen"] .stage img { max-height: calc(100vh - 150px); width: auto; max-width: 100%; margin: auto; }
.placeholder { padding: 40px 16px; text-align: center; }
.pointer { position: absolute; width: 14px; height: 14px; margin: -7px 0 0 -7px; border-radius: 50%; pointer-events: none;
  border: 2px solid #fff; background: var(--color-ring-primary); box-shadow: 0 0 0 2px rgb(0 0 0 / 35%); }
.ripple { position: absolute; width: 36px; height: 36px; margin: -18px 0 0 -18px; border-radius: 50%; pointer-events: none;
  border: 2px solid var(--color-ring-primary); animation: ripple .6s ease-out forwards; }
@keyframes ripple { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.6); opacity: 0; } }
.busy::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, transparent, rgb(255 255 255 / 10%), transparent);
  animation: shimmer 1.1s linear infinite; }
@keyframes shimmer { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
.composer { display: none; gap: 6px; flex-wrap: wrap; align-items: center; }
.composer.visible { display: flex; }
.composer input { flex: 1 1 220px; min-height: 36px; padding: 0 12px; border-radius: var(--border-radius-sm);
  border: 1px solid var(--color-border-primary); background: var(--color-background-primary); }
.chip { min-height: 30px; padding: 0 10px; font-family: var(--font-mono); font-size: var(--font-text-sm-size); }
.meta { display: flex; flex-wrap: wrap; gap: 6px 14px; }
#status:empty { display: none; }
:root:not([data-display-mode="fullscreen"]) { overflow: hidden; }
#status.error { color: var(--color-text-danger); }
</style>
</head>
<body>
<main class="shell">
  <div class="bar">
    <div class="ident"><span id="dot" class="dot idle" aria-hidden="true"></span>
      <div style="min-width:0"><div id="device" class="name">Remote desktop</div><div id="meta" class="meta muted">Waiting for a screenshot…</div></div>
    </div>
    <div class="actions">
      <button id="refresh" type="button" disabled title="Capture the screen again">↻ Refresh</button>
      <button id="control" type="button" aria-pressed="false" disabled title="Click on the screen and type into the device">✦ Control</button>
      <button id="expand" type="button" hidden title="Toggle full screen">⤢</button>
    </div>
  </div>
  <div id="stage" class="stage" aria-label="Device screen">
    <div class="placeholder muted">The device screen appears here.</div>
  </div>
  <form id="composer" class="composer" autocomplete="off">
    <label for="text" class="visually-hidden">Text to type on the device</label>
    <input id="text" maxlength="4000" placeholder="Type on the device…">
    <button type="submit">Send</button>
    <button type="button" class="chip" data-keys="enter">Enter</button>
    <button type="button" class="chip" data-keys="escape">Esc</button>
    <button type="button" class="chip" data-keys="tab">Tab</button>
    <button type="button" class="chip" data-keys="backspace">⌫</button>
  </form>
  <p id="status" class="muted" role="status" aria-live="polite"></p>
</main>
<script>${MCP_APP_BRIDGE_JS}</script>
<script>
(() => {
  "use strict";
  const app = window.mcpApp;
  const $ = (id) => document.getElementById(id);
  const stage = $("stage"), status = $("status"), refreshButton = $("refresh"), controlButton = $("control"), expandButton = $("expand");
  let device = null, geometry = null, controlling = false, busy = false;
  function setStatus(text, isError) { status.textContent = text; status.classList.toggle("error", Boolean(isError)); }
  function setBusy(value) { busy = value; stage.classList.toggle("busy", value); refreshButton.disabled = value || !device || !app.canCallTools(); }
  function imageFrom(result) {
    const block = Array.isArray(result && result.content) ? result.content.find((item) => item && item.type === "image") : null;
    if (!block || typeof block.data !== "string" || !/^image\/(png|jpeg)$/.test(block.mimeType || "")) return null;
    return "data:" + block.mimeType + ";base64," + block.data;
  }
  function render(result) {
    if (!result || result.isError) {
      const text = Array.isArray(result && result.content) ? (result.content.find((c) => c && c.type === "text") || {}).text : "";
      setStatus(text ? String(text).slice(0, 300) : "The desktop request did not succeed.", true);
      return;
    }
    const data = result.structuredContent || {};
    if (typeof data.device === "string") { device = data.device; $("device").textContent = data.device; }
    const shot = data.screenshot;
    const src = imageFrom(result);
    if (!shot || !src) { setStatus(typeof data.performed === "string" ? "Done: " + data.performed.replace("_", " ") : ""); return; }
    geometry = shot;
    const img = document.createElement("img");
    img.alt = "Screen of " + (device || "the device"); img.src = src; img.draggable = false;
    stage.replaceChildren(img);
    if (shot.cursor && Number.isFinite(shot.cursor.x)) {
      const pointer = document.createElement("span"); pointer.className = "pointer";
      pointer.style.left = (shot.cursor.x / shot.image_width * 100) + "%"; pointer.style.top = (shot.cursor.y / shot.image_height * 100) + "%";
      stage.append(pointer);
    }
    $("dot").classList.remove("idle");
    const when = Date.parse(shot.captured_at);
    $("meta").textContent = "Display " + ((shot.display || 0) + 1) + (shot.displays > 1 ? " of " + shot.displays : "") + " · " +
      shot.screen_width + "×" + shot.screen_height + (Number.isFinite(when) ? " · " + new Date(when).toLocaleTimeString() : "");
    setStatus(shot.zoom_region ? "Zoomed view" : "");
    refreshButton.disabled = busy || !app.canCallTools();
    controlButton.disabled = !app.canCallTools();
  }
  async function call(name, args, label) {
    if (!device || busy) return;
    setBusy(true); setStatus(label);
    try { render(await app.callTool(name, Object.assign({ agent_id_or_alias: device }, args))); }
    catch (error) { setStatus("The host could not run this action. " + (error && error.message ? error.message : ""), true); }
    finally { setBusy(false); }
  }
  refreshButton.addEventListener("click", () => call("desktop_screenshot", {}, "Capturing the screen…"));
  controlButton.addEventListener("click", () => {
    controlling = !controlling;
    controlButton.setAttribute("aria-pressed", String(controlling));
    stage.classList.toggle("control", controlling);
    $("composer").classList.toggle("visible", controlling);
    setStatus(controlling ? "Control is on: clicks and keys go to the device." : "Control is off.");
  });
  stage.addEventListener("click", (event) => {
    const img = stage.querySelector("img");
    if (!controlling || !img || !geometry || busy) return;
    const rect = img.getBoundingClientRect();
    const x = Math.floor((event.clientX - rect.left) / rect.width * geometry.image_width);
    const y = Math.floor((event.clientY - rect.top) / rect.height * geometry.image_height);
    if (x < 0 || y < 0 || x >= geometry.image_width || y >= geometry.image_height) return;
    const ripple = document.createElement("span"); ripple.className = "ripple";
    ripple.style.left = (event.clientX - stage.getBoundingClientRect().left) + "px"; ripple.style.top = (event.clientY - stage.getBoundingClientRect().top) + "px";
    stage.append(ripple); setTimeout(() => ripple.remove(), 700);
    void call("desktop_click", { x, y, screenshot_after: true }, "Clicking…");
  });
  $("composer").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("text"); const text = input.value;
    if (!text) return;
    input.value = "";
    void call("desktop_type_text", { text, screenshot_after: true }, "Typing…");
  });
  for (const chip of document.querySelectorAll("[data-keys]")) {
    chip.addEventListener("click", () => call("desktop_press_keys", { keys: chip.dataset.keys, screenshot_after: true }, "Pressing " + chip.textContent + "…"));
  }
  expandButton.addEventListener("click", () => {
    const next = app.host.displayMode === "fullscreen" ? "inline" : "fullscreen";
    app.requestDisplayMode(next).catch(() => setStatus("Full screen is not available in this app.", true));
  });
  app.on("ui/notifications/tool-input", (params) => {
    const args = params && params.arguments;
    if (args && typeof args.agent_id_or_alias === "string") { device = args.agent_id_or_alias; $("device").textContent = device; }
  });
  app.on("ui/notifications/tool-result", render);
  app.on("ui/notifications/tool-cancelled", () => setStatus("The screenshot was cancelled.", true));
  app.start({ name: "ssh-mcp-pro-desktop-viewer", version: "1.0.0" }, ["inline", "fullscreen"]).then(() => {
    expandButton.hidden = !app.supportsMode("fullscreen");
    controlButton.disabled = !app.canCallTools() || !geometry;
  }).catch(() => setStatus("This app could not connect to the AI host; the screenshot is still in the conversation.", true));
})();
</script>
</body>
</html>`;

export function createDesktopViewerAppResource(publicBaseUrl: string, sandboxDomain?: string) {
  return {
    uri: DESKTOP_VIEWER_RESOURCE_URI,
    mimeType: MCP_APP_MIME,
    text: DESKTOP_VIEWER_HTML,
    _meta: {
      ui: {
        domain: sandboxDomain ?? new URL(publicBaseUrl).origin,
        csp: { connectDomains: [], resourceDomains: [] },
        prefersBorder: false,
      },
    },
  };
}
