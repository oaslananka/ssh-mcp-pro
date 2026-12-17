#!/usr/bin/env node
/**
 * Loads the packaged Chromium extension into a real, disposable Chrome/Edge
 * profile and checks that it installs, its service worker starts, its pages
 * render without script errors and its granted permissions are the minimal
 * set. Uses a private CDP pipe (no debugging port) and a throwaway profile.
 *
 *   node scripts/test-extension-smoke.mjs [--browser chrome|edge] [--no-build]
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildProductionBrowserExtensions } from "./build-browser-extension-prod.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
import {
  LAYOUT_PROBE,
  findBrowser,
  launchBrowser,
  openActionPopup,
  until,
} from "./lib/chrome-cdp.mjs";

const args = process.argv.slice(2);
const wanted = args.includes("--browser") ? args[args.indexOf("--browser") + 1] : "chrome";
const binary = findBrowser(wanted);
if (!binary) {
  console.log(`test-extension-smoke: no ${wanted} binary found, skipped.`);
  process.exit(0);
}

if (!args.includes("--no-build")) buildProductionBrowserExtensions(undefined, true);
const extDir = resolve("artifacts", "browser-extension", "chromium");
const manifest = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf8"));
// Chrome derives the ID from the manifest key: first 32 hex digits mapped to a-p.
const extensionId = createHash("sha256")
  .update(Buffer.from(manifest.key, "base64"))
  .digest("hex")
  .slice(0, 32)
  .split("")
  .map((digit) => String.fromCodePoint(97 + Number.parseInt(digit, 16)))
  .join("");

const browser = launchBrowser(binary, { prefix: "ssh-mcp-smoke-" });
const { send, attach, evaluate, scriptErrors } = browser;

async function inspectPage(path, expectedText) {
  const { targetId } = await send("Target.createTarget", {
    url: `chrome-extension://${extensionId}/${path}`,
  });
  const session = await attach(targetId);
  const text = await until(async () => {
    const body = await evaluate(session, "document.body ? document.body.innerText : ''");
    return expectedText.test(body ?? "") ? body : undefined;
  }, `${path} to render ${expectedText}`);
  const permissions = await evaluate(
    session,
    "(async()=>{const a=globalThis.chrome;const p=await a.permissions.getAll();return {version:a.runtime.getManifest().version,permissions:p.permissions.sort()}})()",
  );
  assert.deepEqual(scriptErrors(session), [], `${path}: script errors`);
  await send("Target.closeTarget", { targetId });
  return { text, permissions };
}

let failure;
try {
  // Branded Chrome 137+ ignores --load-extension; the pipe-only CDP method is the supported path.
  const loaded = await send("Extensions.loadUnpacked", { path: extDir });
  assert.equal(loaded.id, extensionId, "the pinned extension key must yield a stable ID");
  const worker = await until(async () => {
    const { targetInfos } = await send("Target.getTargets");
    return targetInfos.find(
      (t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${extensionId}/`),
    );
  }, "extension service worker");
  assert.ok(worker.url.endsWith("/background.js"));

  const direct = await inspectPage("direct/popup.html", /Connect (this )?browser|Agent tabs/u);
  const native = await inspectPage("popup.html", /sharing|agent|Not enabled/iu);
  await inspectPage("monitor.html", /\S/u);

  // The toolbar popup is sized by the browser from its content, which differs from a tab.
  const toolbar = await openActionPopup(browser, extensionId);
  const layout = await evaluate(toolbar.session, LAYOUT_PROBE);
  mkdirSync("artifacts/layout", { recursive: true });
  const shot = await send("Page.captureScreenshot", { format: "png" }, toolbar.session);
  writeFileSync("artifacts/layout/popup-unpaired.png", Buffer.from(shot.data, "base64"));
  assert.ok(layout.innerWidth >= 360, `toolbar popup is only ${layout.innerWidth}px wide`);
  assert.ok(layout.scrollWidth <= layout.innerWidth, "toolbar popup scrolls horizontally");
  assert.deepEqual(layout.problems, [], "toolbar popup layout problems");

  // Only the debugger (which Chromium cannot make optional) is granted at install time.
  const granted = new Set(direct.permissions.permissions);
  for (const forbidden of [
    "tabs",
    "nativeMessaging",
    "cookies",
    "history",
    "downloads",
    "bookmarks",
  ]) {
    assert.ok(!granted.has(forbidden), `${forbidden} must not be granted at install time`);
  }
  assert.ok(granted.has("debugger"), "the debugger must be declared for DevTools control");

  // Full-control tools against the real browser: list, open, evaluate, screenshot, close.
  const { targetId: probeTarget } = await send("Target.createTarget", {
    url: `chrome-extension://${extensionId}/direct/popup.html`,
  });
  const probe = await attach(probeTarget);
  await until(
    async () => (await evaluate(probe, "document.readyState")) === "complete" || undefined,
    "probe page",
  );
  const control = await evaluate(
    probe,
    `(async () => {
      const { createAdvanced } = await import(chrome.runtime.getURL("direct/advanced.js"));
      const advanced = createAdvanced(chrome);
      const call = (tool, args) => advanced.run(tool, args);
      const tabs = await call("browser_api", { namespace: "tabs", method: "query", args: [{}] });
      const windows = await call("browser_api", { namespace: "windows", method: "getAll" });
      const created = await call("browser_api", {
        namespace: "tabs", method: "create", args: [{ url: "about:blank", active: false }],
      });
      const id = created.result.id;
      const value = await call("browser_cdp", {
        tab_id: id, method: "Runtime.evaluate", params: { expression: "6 * 7", returnByValue: true },
      });
      const shot = await call("browser_cdp", {
        tab_id: id, method: "Page.captureScreenshot", params: { format: "png" },
      });
      const closed = await call("browser_close_tab", { tab_id: id });
      let blocked = "";
      try { await call("browser_api", { namespace: "management", method: "uninstallSelf" }); }
      catch (error) { blocked = error.message; }
      let missing = "";
      try { await call("browser_api", { namespace: "history", method: "search", args: [{ text: "" }] }); }
      catch (error) { missing = error.message; }
      return {
        tabs: tabs.result.length, windows: windows.result.length,
        value: value.result.result.value, png: shot.result.data.slice(0, 8),
        closed: closed.closed, blocked, missing, attached: advanced.attachedCount(),
      };
    })()`,
  );
  assert.ok(control.tabs >= 1 && control.windows >= 1, "tabs and windows must be listed");
  assert.equal(control.value, 42, "Runtime.evaluate must run in the page");
  assert.equal(control.png, "iVBORw0K", "Page.captureScreenshot must return a PNG");
  assert.equal(control.closed, true);
  assert.equal(control.attached, 0, "the debugger must be released after each call");
  assert.match(control.blocked, /not available/u);
  assert.match(control.missing, /permission is off/u, "history stays off until full control is on");
  await send("Target.closeTarget", { targetId: probeTarget });
  assert.equal(direct.permissions.version, manifest.version);
  assert.match(native.text, /Enable local sharing|Not enabled|Start sharing|agent/iu);
  console.log(
    `test-extension-smoke: ${wanted} loaded ${extensionId}; popup, local-sharing panel and monitor rendered; ` +
      `install-time permissions: ${[...granted].join(", ")}.`,
  );
} catch (error) {
  failure = error;
} finally {
  await browser.close();
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
