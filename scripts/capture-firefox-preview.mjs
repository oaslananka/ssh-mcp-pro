#!/usr/bin/env node
/**
 * Captures the Firefox store preview from the real built Firefox package.
 *
 * Starts a disposable headless Firefox, installs artifacts/browser-extension/firefox
 * as a temporary add-on over Marionette, renders the toolbar popup at its real
 * width and writes the screenshot plus the evidence the store publisher verifies
 * (apps/browser-extension/store-previews). Run it after `pnpm run build:browser-extension -- --with-direct`
 * and commit the result together with the UI change.
 *
 *   node scripts/capture-firefox-preview.mjs [--no-build]
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildProductionBrowserExtensions } from "./build-browser-extension-prod.mjs";
import { firefoxPreviewFingerprint } from "./lib/browser-store-amo-preview.mjs";
import { readPackageDirectory, storePackage } from "./lib/browser-store.mjs";
import { capture } from "./lib/command.mjs";
import { sleep, until } from "./lib/chrome-cdp.mjs";

const CAPTION =
  "Desktop Firefox: connect this browser to SSH MCP Pro. AI apps only use sites you approve.";
const FIREFOX = [
  String.raw`C:\Program Files\Mozilla Firefox\firefox.exe`,
  String.raw`C:\Program Files (x86)\Mozilla Firefox\firefox.exe`,
  "/usr/bin/firefox",
  "/Applications/Firefox.app/Contents/MacOS/firefox",
].find((path) => existsSync(path));
if (!FIREFOX) {
  console.error("capture-firefox-preview: Firefox is not installed.");
  process.exit(1);
}
if (!process.argv.includes("--no-build")) buildProductionBrowserExtensions(undefined, true);

const extensionDir = resolve("artifacts", "browser-extension", "firefox");
const files = readPackageDirectory(extensionDir);
const { manifest, archive } = storePackage(files, "firefox");
const geckoId = manifest.browser_specific_settings.gecko.id;
const extensionUuid = randomUUID();

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

const port = await freePort();
const profile = mkdtempSync(join(tmpdir(), "ssh-mcp-firefox-preview-"));
writeFileSync(
  join(profile, "user.js"),
  [
    // A fixed internal UUID makes the popup URL predictable.
    `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [geckoId]: extensionUuid }))});`,
    `user_pref("marionette.port", ${port});`,
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
  ].join("\n"),
);
const child = spawn(
  FIREFOX,
  ["-profile", profile, "--headless", "--no-remote", "--marionette", "about:blank"],
  { stdio: "ignore", env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" } },
);

// Marionette framing: "<byte length>:<json>"; commands are [0, id, name, params], replies [1, id, error, result].
let socket;
let nextId = 1;
let inbox = "";
const pending = new Map();
function onData(chunk) {
  inbox += chunk.toString("utf8");
  for (;;) {
    const colon = inbox.indexOf(":");
    if (colon < 0) return;
    const length = Number(inbox.slice(0, colon));
    if (!Number.isInteger(length) || Buffer.byteLength(inbox.slice(colon + 1)) < length) return;
    const body = Buffer.from(inbox.slice(colon + 1))
      .subarray(0, length)
      .toString("utf8");
    inbox = inbox.slice(colon + 1 + body.length);
    const message = JSON.parse(body);
    if (!Array.isArray(message) || message[0] !== 1) continue;
    const waiter = pending.get(message[1]);
    if (!waiter) continue;
    pending.delete(message[1]);
    if (message[2]) waiter.fail(new Error(`${message[2].error}: ${message[2].message}`));
    else waiter.done(message[3]);
  }
}
function command(name, params = {}) {
  const id = nextId++;
  const body = JSON.stringify([0, id, name, params]);
  socket.write(`${Buffer.byteLength(body)}:${body}`);
  return new Promise((done, fail) => pending.set(id, { done, fail }));
}

let failure;
try {
  await until(
    () =>
      new Promise((done) => {
        const attempt = connect(port, "127.0.0.1");
        attempt.once("connect", () => {
          socket = attempt;
          socket.on("data", onData);
          done(true);
        });
        attempt.once("error", () => done(false));
      }),
    "Firefox Marionette",
    30_000,
  );
  await sleep(1000); // the server sends a hello packet first; it is ignored by onData
  await command("WebDriver:NewSession", { capabilities: {} });
  await command("Addon:Install", { path: extensionDir, temporary: true });
  await command("WebDriver:SetWindowRect", { width: 700, height: 900 });
  // Content navigation to moz-extension:// pages is blocked; the browser window itself may open them.
  const popupUrl = `moz-extension://${extensionUuid}/direct/popup.html`;
  await command("Marionette:SetContext", { value: "chrome" });
  await command("WebDriver:ExecuteScript", {
    script: `const tab = gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
      gBrowser.selectedTab = tab; return true;`,
    args: [popupUrl],
  });
  await command("Marionette:SetContext", { value: "content" });
  const handles = await command("WebDriver:GetWindowHandles", {});
  await command("WebDriver:SwitchToWindow", { handle: handles.at(-1), focus: true });
  await sleep(1500);
  const text = (
    await command("WebDriver:ExecuteScript", {
      script: "return document.body.innerText;",
      args: [],
    })
  ).value;
  if (!/Connect (this )?browser/iu.test(text ?? ""))
    throw new Error(`The popup did not render in Firefox: ${String(text).slice(0, 120)}`);
  const { value: size } = await command("WebDriver:ExecuteScript", {
    script:
      "return { w: document.body.getBoundingClientRect().width, h: document.documentElement.scrollHeight };",
    args: [],
  });
  const { w, h } = size;
  if (Math.round(w) !== 380) throw new Error(`The popup is ${w}px wide in Firefox; expected 380px`);
  // Capture the popup document itself (the element reference key is fixed by the W3C spec).
  const body = await command("WebDriver:FindElement", { using: "css selector", value: "body" });
  const shot = await command("WebDriver:TakeScreenshot", {
    id: body.value["element-6066-11e4-a52e-4f735466cecf"],
    full: false,
    hash: false,
  });
  const png = Buffer.from(shot.value, "base64");
  const head = capture("git", ["rev-parse", "HEAD"]).stdout.trim();
  const sha256 = (data) => createHash("sha256").update(data).digest("hex");
  const outDir = resolve("apps", "browser-extension", "store-previews");
  writeFileSync(join(outDir, "firefox-popup.png"), png);
  writeFileSync(
    join(outDir, "firefox-preview.json"),
    JSON.stringify(
      {
        captured_version: manifest.version,
        capture_source_sha: head,
        capture_package_sha256: sha256(archive),
        package_fingerprint: firefoxPreviewFingerprint(files),
        image_sha256: sha256(png),
        caption: CAPTION,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    `capture-firefox-preview: captured the real Firefox popup (${w}x${h}) from ${manifest.version} at ${head.slice(0, 7)}.`,
  );
} catch (error) {
  failure = error;
} finally {
  socket?.destroy();
  child.kill();
  await sleep(1000);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
