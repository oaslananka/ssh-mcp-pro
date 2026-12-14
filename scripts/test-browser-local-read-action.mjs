#!/usr/bin/env node
/**
 * Disposable Chromium extension activeTab acceptance.
 * Requires BROWSER_ACCEPTANCE_CHROMIUM and optionally
 * BROWSER_ACCEPTANCE_PLAYWRIGHT (absolute module path).
 * Test-only extension CDP control travels via Playwright's private pipe.
 * Never use --enable-unsafe-extension-debugging on a personal browser.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { dirname, isAbsolute, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { statusExtensionId } from "./build-browser-status.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extension = resolve(root, "artifacts/browser-local-read-preview/chromium");
const popupUrl = "chrome-extension://ciodlhkncoinpofkfloaehecnmghglgj/local-read.html";

function requirements() {
  const binary = process.env.BROWSER_ACCEPTANCE_CHROMIUM;
  if (!binary || !isAbsolute(binary)) {
    throw new Error("Set BROWSER_ACCEPTANCE_CHROMIUM to an absolute test Chromium binary.");
  }
  const localModule = process.env.BROWSER_ACCEPTANCE_PLAYWRIGHT;
  if (localModule && !isAbsolute(localModule)) {
    throw new Error("BROWSER_ACCEPTANCE_PLAYWRIGHT must be an absolute module directory.");
  }
  // Both imports are literal and auditable. The optional loader is anchored
  // inside the developer-selected, already-installed Playwright package.
  const chromium = localModule
    ? createRequire(resolve(localModule, "__browser_acceptance__.cjs"))("./index.js").chromium
    : createRequire(import.meta.url)("playwright").chromium;
  if (!chromium || typeof chromium.launch !== "function") {
    throw new Error("Playwright Chromium is required");
  }
  const manifest = JSON.parse(
    readFileSync("artifacts/browser-local-read-preview/chromium/manifest.json", "utf8"),
  );
  assert.deepEqual(manifest.permissions, ["activeTab", "scripting"]);
  assert.equal(manifest.incognito, "not_allowed");
  for (const field of [
    "host_permissions",
    "optional_host_permissions",
    "background",
    "content_scripts",
    "externally_connectable",
  ])
    assert.equal(Object.hasOwn(manifest, field), false);
  const id = statusExtensionId(manifest.key);
  assert.equal(popupUrl, "chrome-extension://" + id + "/local-read.html");
  return { chromium, binary, id };
}

async function until(check, subject, maxMs = 7000) {
  const deadline = performance.now() + maxMs;
  do {
    const value = await check();
    if (value) return value;
    await pause(75);
  } while (performance.now() < deadline);
  throw new Error("Timed out: " + subject);
}

async function attach(cdp, targetId) {
  const { sessionId } = await cdp.send("Target.attachToTarget", {
    targetId,
    flatten: false,
  });
  const pending = new Map();
  let sequence = 0;
  const handler = ({ sessionId: received, message }) => {
    if (received !== sessionId) return;
    let payload;
    try {
      payload = JSON.parse(message);
    } catch {
      return;
    }
    const callback = pending.get(payload.id);
    if (callback) {
      pending.delete(payload.id);
      callback(payload);
    }
  };
  cdp.on("Target.receivedMessageFromTarget", handler);
  return {
    async send(method, params = {}) {
      const id = ++sequence;
      const reply = new Promise((accept, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Timed out: " + method));
        }, 6000);
        pending.set(id, (value) => {
          clearTimeout(timer);
          if (value.error) reject(new Error(JSON.stringify(value.error)));
          else accept(value.result);
        });
      });
      await cdp.send("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({ id, method, params }),
      });
      return reply;
    },
    async evaluate(expression) {
      const result = await this.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) throw new Error("Popup runtime exception");
      return result.result?.value;
    },
    detach() {
      cdp.off("Target.receivedMessageFromTarget", handler);
      pending.clear();
    },
  };
}

async function nativeRead(cdp, extensionId, url) {
  const { targetId } = await cdp.send("Target.createTarget", {
    url,
    forTab: true,
  });
  // A toolbar action fired before the tab's first navigation is committed
  // grants access to the old page, then navigation revokes it.
  await until(async () => {
    const { targetInfos } = await cdp.send("Target.getTargets");
    return targetInfos.some((info) => info.type === "page" && info.url === url);
  }, "synthetic page navigation");
  await pause(260);
  const before = await cdp.send("Target.getTargets");
  const old = new Set(
    before.targetInfos.filter((item) => item.url === popupUrl).map((item) => item.targetId),
  );
  await cdp.send("Extensions.triggerAction", {
    id: extensionId,
    targetId,
  });
  const popup = await until(async () => {
    const { targetInfos } = await cdp.send("Target.getTargets");
    return targetInfos.find((item) => item.url === popupUrl && !old.has(item.targetId));
  }, "native extension popup");
  const session = await attach(cdp, popup.targetId);
  try {
    const geometry = await until(async () => {
      try {
        const value = await session.evaluate(
          "JSON.stringify((()=>{const e=document.querySelector('#read');if(!e)return null;const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height}})())",
        );
        return value && value !== "null" ? value : undefined;
      } catch {
        return undefined;
      }
    }, "native popup DOM ready");
    const bounds = JSON.parse(geometry);
    assert.ok(bounds.w > 0 && bounds.h > 0, "Visible button required");
    // Real browser Input events exercise the shipped event.isTrusted guard.
    await session.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: bounds.x,
      y: bounds.y,
      button: "left",
      clickCount: 1,
    });
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: bounds.x,
      y: bounds.y,
      button: "left",
      clickCount: 1,
    });
    return await until(async () => {
      const value = await session.evaluate("document.querySelector('#status').textContent");
      return value !== "No page content has been read." &&
        !value.startsWith("Checking the selected tab")
        ? value
        : undefined;
    }, "browser popup read result");
  } finally {
    session.detach();
    await cdp.send("Target.closeTarget", { targetId: popup.targetId }).catch(() => {});
  }
}

async function main() {
  const { chromium, binary, id } = requirements();
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/private") {
      res.end(
        "<html><head><title>Private fixture</title></head><body><main>" +
          "<h1>CONFIDENTIAL TEST VALUE</h1><input type=password>" +
          "<p>SECRET TEST PARAGRAPH</p></main></body></html>",
      );
    } else {
      res.end(
        "<html><head><title>Public fixture</title></head><body><main>" +
          "<h1>Approved public heading</h1><p>Visible local preview text</p>" +
          "<p hidden>HIDDEN PRIVATE TEXT</p></main></body></html>",
      );
    }
  });
  await new Promise((accept) => server.listen(0, "127.0.0.1", accept));
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      executablePath: binary,
      args: [
        "--enable-unsafe-extension-debugging",
        "--disable-extensions-except=" + extension,
        "--load-extension=" + extension,
      ],
      timeout: 25_000,
    });
    const cdp = await browser.newBrowserCDPSession();
    const { extensions } = await cdp.send("Extensions.getExtensions");
    assert.ok(extensions.some((entry) => entry.id === id && entry.enabled));
    const origin = "http://127.0.0.1:" + server.address().port;

    const allowed = await nativeRead(cdp, id, origin + "/public");
    assert.ok(allowed.includes("Approved public heading"));
    assert.ok(allowed.includes("Visible local preview text"));
    assert.ok(allowed.includes("nothing shared"));
    assert.equal(allowed.includes("HIDDEN PRIVATE TEXT"), false);

    const refused = await nativeRead(cdp, id, origin + "/private");
    assert.ok(refused.startsWith("No local page preview."));
    assert.equal(refused.includes("CONFIDENTIAL TEST VALUE"), false);
    assert.equal(refused.includes("SECRET TEST PARAGRAPH"), false);

    console.log(
      JSON.stringify({
        test: "Chromium real action activeTab -> native popup -> trusted click",
        result: "PASS",
        developmentExtensionId: id,
        acceptedSyntheticPublicContent: true,
        rejectedSyntheticCredentialPage: true,
        hiddenTextLeak: false,
        permissions: ["activeTab", "scripting"],
        browserProfile: "Playwright ephemeral",
        testOnlyFlag: "enable-unsafe-extension-debugging",
        network: "loopback fixture",
        debuggingPort: "none; private CDP pipe",
        sandbox: "enabled",
        remoteAISharing: false,
      }),
    );
    await cdp.detach();
  } finally {
    await browser?.close();
    await new Promise((accept) => server.close(accept));
  }
}
await main();
