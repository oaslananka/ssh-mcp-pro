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
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildProductionBrowserExtensions } from "./build-browser-extension-prod.mjs";

const args = process.argv.slice(2);
const wanted = args.includes("--browser") ? args[args.indexOf("--browser") + 1] : "chrome";
const CANDIDATES = {
  chrome: [
    String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`,
    String.raw`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ],
  edge: [
    String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
    String.raw`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
    "/usr/bin/microsoft-edge",
  ],
};
const binary = process.env.SSH_MCP_BROWSER_BIN ?? CANDIDATES[wanted]?.find((p) => existsSync(p));
if (!binary) {
  console.log(`test-extension-smoke: no ${wanted} binary found, skipped.`);
  process.exit(0);
}

if (!args.includes("--no-build")) buildProductionBrowserExtensions(undefined, true);
const extDir = resolve("artifacts", "browser-extension", "chromium");
const manifest = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf8"));
const extensionId = [
  ...createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32),
]
  .map((c) => String.fromCharCode(97 + Number.parseInt(c, 16)))
  .join("");

const profile = mkdtempSync(join(tmpdir(), "ssh-mcp-smoke-"));
const child = spawn(
  binary,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${profile}`,
    "--enable-unsafe-extension-debugging",
    "--remote-debugging-pipe",
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
);

// CDP over the private pipe: NUL-delimited JSON, commands on fd 3, replies on fd 4.
let nextId = 1;
const pending = new Map();
const events = [];
let buffer = "";
child.stdio[4].on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let end;
  while ((end = buffer.indexOf("\0")) !== -1) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.id && pending.has(message.id)) {
      const { resolve: ok, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else ok(message.result);
    } else if (message.method) events.push(message);
  }
});
function send(method, params = {}, sessionId) {
  const id = nextId++;
  child.stdio[3].write(
    JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + "\0",
  );
  return new Promise((resolveSend, reject) => pending.set(id, { resolve: resolveSend, reject }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(predicate, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function inspectPage(path, expectedText) {
  const { targetId } = await send("Target.createTarget", {
    url: `chrome-extension://${extensionId}/${path}`,
  });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Runtime.enable", {}, sessionId);
  await send("Log.enable", {}, sessionId);
  const text = await until(async () => {
    const { result } = await send(
      "Runtime.evaluate",
      { expression: "document.body ? document.body.innerText : ''", returnByValue: true },
      sessionId,
    );
    return expectedText.test(result.value ?? "") ? result.value : undefined;
  }, `${path} to render ${expectedText}`);
  const { result } = await send(
    "Runtime.evaluate",
    {
      expression:
        "(async()=>{const a=globalThis.chrome;const p=await a.permissions.getAll();return {version:a.runtime.getManifest().version,permissions:p.permissions.sort()}})()",
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );
  const errors = events.filter(
    (e) =>
      e.sessionId === sessionId &&
      (e.method === "Runtime.exceptionThrown" ||
        (e.method === "Log.entryAdded" && e.params.entry.level === "error")),
  );
  assert.deepEqual(
    errors.map((e) => JSON.stringify(e.params).slice(0, 300)),
    [],
    `${path}: script errors`,
  );
  await send("Target.closeTarget", { targetId });
  return { text, permissions: result.value };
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

  // Only warning-free permissions may be granted at install time.
  const granted = new Set(direct.permissions.permissions);
  for (const forbidden of ["tabs", "nativeMessaging", "cookies", "history", "debugger"]) {
    assert.ok(!granted.has(forbidden), `${forbidden} must not be granted at install time`);
  }
  assert.equal(direct.permissions.version, manifest.version);
  assert.match(native.text, /Enable local sharing|Not enabled|Start sharing|agent/iu);
  console.log(
    `test-extension-smoke: ${wanted} loaded ${extensionId}; popup, local-sharing panel and monitor rendered; ` +
      `install-time permissions: ${[...granted].join(", ")}.`,
  );
} catch (error) {
  failure = error;
} finally {
  child.kill();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
