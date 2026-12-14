// Run after building the TypeScript sources. Linux test host with Chrome,
// Firefox and geckodriver; no existing browser profiles are used.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = join(root, "apps", "browser-extension");
const dist = join(root, "dist", "remote");
async function loadAssets(directory, names) {
  return Promise.all(
    names.map(async (name) => [name, await readFile(join(directory, name), "utf8")]),
  );
}
const [sourceAssets, compiledAssets] = await Promise.all([
  loadAssets(app, ["consent.html", "consent.css", "consent-panel.js"]),
  loadAssets(dist, ["browser-origins.js", "browser-read-session.js", "browser-consent.js"]),
]);
const assets = new Map([...sourceAssets, ...compiledAssets]);
assets.set(
  "consent.html",
  assets.get("consent.html").replace('src="preview-entry.js"', 'src="/fixture.js"'),
);
assets.set(
  "narrow.html",
  '<!doctype html><meta charset="utf-8"><title>Narrow consent test</title><iframe title="Consent fixture" src="/consent.html" width="320" height="640" style="border:0"></iframe>',
);
assets.set(
  "fixture.js",
  `
import { BrowserReadSession } from "./browser-read-session.js";
import { BrowserConsentController } from "./browser-consent.js";
import { mountConsentPanel } from "./consent-panel.js";
let now = 0;
let candidate = {
  document: { tabId: 7, documentId: "fixture", url: location.origin + "/synthetic?private=fixture", incognito: false },
  policy: { connectionId: "con_0123456789abcdef0123456789abcdef", grantRevision: 1, policyVersion: 1, transportId: "fixture-transport", canRead: true, allowedOrigins: [location.origin] },
  connectionLabel: "Synthetic AI client"
};
const session = new BrowserReadSession(() => now);
const controller = new BrowserConsentController(session, () => now);
const view = mountConsentPanel(document.querySelector("#consent-panel"), controller, () => candidate);
const state = () => document.querySelector(".status").dataset.state;
const permitted = () => !!candidate && !!session.authorize("page.read", candidate.document, candidate.policy);
document.querySelector("#review").click();
const cases = {
  defaultClosed: state() === "unavailable" && !permitted(),
  syntheticReviewDenied: controller.status(candidate).kind === "unavailable",
  reviewAvailable: !document.querySelector("#review").disabled,
  noOverflow: document.documentElement.scrollWidth <= innerWidth,
  detailsHidden: document.querySelector("#details").hidden,
  noPrivateUrl: !document.body.innerText.includes("private=fixture")
};
window.fixture = {
  cases, state, permitted,
  expire() { now += 300000; view.refresh(); },
  disconnect() { candidate = undefined; view.refresh(); },
  deny() { candidate = { ...candidate, policy: { ...candidate.policy, canRead: false } }; view.refresh(); }
};
await fetch("/result", { method: "POST", body: JSON.stringify({ cases, viewport: innerWidth }) });
`,
);

let received;
const server = createServer((request, response) => {
  if (request.method === "POST" && request.url === "/result") {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 4096) request.destroy();
    });
    request.on("end", () => {
      try {
        received = JSON.parse(body);
        response.writeHead(204).end();
      } catch {
        response.writeHead(400).end();
      }
    });
    return;
  }
  const name = request.url?.split("?")[0].slice(1);
  const body = assets.get(name);
  if (request.method !== "GET" || body === undefined) {
    response.writeHead(404).end();
    return;
  }
  let mime = "text/javascript";
  if (name.endsWith(".html")) mime = "text/html";
  else if (name.endsWith(".css")) mime = "text/css";
  response
    .writeHead(200, { "Content-Type": mime + "; charset=utf-8", "Cache-Control": "no-store" })
    .end(body);
});
await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
const origin = "http://127.0.0.1:" + server.address().port;
const url = origin + "/consent.html";
const narrowUrl = origin + "/narrow.html";

async function until(check, message, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error(message);
}

async function temporary(parent, run) {
  const folder = await mkdtemp(join(parent, "ssh-mcp-consent-"));
  try {
    return await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function checkCases(browser, cases, count, viewport) {
  assert.equal(Object.keys(cases).length, count);
  for (const [name, value] of Object.entries(cases))
    assert.equal(value, true, browser + ": " + name);
  console.log(JSON.stringify({ browser, viewport, cases, passed: count }));
}

async function chrome() {
  received = undefined;
  await temporary(tmpdir(), async (folder) => {
    await exec(
      "/usr/bin/google-chrome",
      [
        "--headless",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--user-data-dir=" + folder,
        "--window-size=360,640",
        "--dump-dom",
        narrowUrl,
      ],
      { timeout: 25000, maxBuffer: 1024 * 1024 },
    );
    const result = await until(() => received, "Chrome fixture did not complete");
    assert.equal(result.viewport, 320);
    checkCases("Chrome narrow smoke", result.cases, 6, result.viewport);
  });
}

async function availablePort() {
  const socket = createTcpServer();
  await new Promise((ok, fail) => socket.once("error", fail).listen(0, "127.0.0.1", ok));
  const port = socket.address().port;
  await new Promise((ok, fail) => socket.close((error) => (error ? fail(error) : ok())));
  return port;
}

// Accept only routes used by the synthetic local fixture, not arbitrary URLs.
function validFixturePath(path) {
  if (path === "/status" || path === "/session") return true;
  const parts = path.split("/");
  const [, root, sessionId, ...tail] = parts;
  if (parts[0] !== "" || root !== "session" || !validDriverId(sessionId)) return false;
  if (tail.length === 0) return true;
  const route = tail.join("/");
  if (["url", "window/rect", "execute/sync", "element"].includes(route)) return true;
  return (
    tail.length === 3 && tail[0] === "element" && validDriverId(tail[1]) && tail[2] === "click"
  );
}

function validDriverId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    [...value].every(
      (c) =>
        (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "-",
    )
  );
}

function readFixtureResponse(response, req, resolve, reject) {
  const chunks = [];
  let total = 0;
  response.on("data", (chunk) => {
    total += chunk.length;
    if (total > 1024 * 1024) {
      req.destroy(new Error("WebDriver fixture response too large"));
      return;
    }
    chunks.push(chunk);
  });
  response.once("error", reject);
  response.once("end", () => {
    try {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error("WebDriver fixture request failed: " + response.statusCode);
      }
      resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")).value);
    } catch (error) {
      reject(error);
    }
  });
}

async function fixtureRequest(port, method, path, body, timeout) {
  if (!validFixturePath(path)) throw new Error("Unexpected WebDriver fixture endpoint");
  // Fixed loopback host; no arbitrary URL, proxy or redirect handling.
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        signal: AbortSignal.timeout(timeout),
        ...(payload === undefined
          ? {}
          : {
              headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              },
            }),
      },
      (response) => readFixtureResponse(response, req, resolve, reject),
    );
    req.once("error", reject);
    req.end(payload);
  });
}

async function firefox() {
  received = undefined;
  const snapRoot = join(homedir(), "snap", "firefox", "common");
  const parent = await access(snapRoot).then(
    () => snapRoot,
    () => tmpdir(),
  );
  await temporary(parent, async (folder) => {
    const port = await availablePort();
    const driver = spawn(
      existsSync("/snap/bin/geckodriver") ? "/snap/bin/geckodriver" : "/usr/bin/geckodriver",
      ["--host", "127.0.0.1", "--port", String(port), "--profile-root", folder],
      { stdio: "ignore" },
    );
    let driverError;
    driver.once("error", (error) => {
      driverError = error;
    });
    const stopped = new Promise((ok) => driver.once("close", ok));
    let sid;
    const request = (method, path, body, timeout = 15000) =>
      fixtureRequest(port, method, path, body, timeout);
    try {
      await until(async () => {
        if (driverError) throw driverError;
        try {
          return (await request("GET", "/status", undefined, 500)).ready;
        } catch {
          return false;
        }
      }, "Geckodriver did not start");
      const connection = await request(
        "POST",
        "/session",
        {
          capabilities: {
            alwaysMatch: { browserName: "firefox", "moz:firefoxOptions": { args: ["-headless"] } },
          },
        },
        25000,
      );
      sid = "/session/" + connection.sessionId;
      await request("POST", sid + "/url", { url });
      await request("POST", sid + "/window/rect", { width: 360, height: 640 });
      const js = (script) => request("POST", sid + "/execute/sync", { script, args: [] });
      await until(() => js("return !!window.fixture"), "Firefox fixture did not load");
      const result = await until(() => received, "Firefox smoke fixture did not complete");
      checkCases("Firefox smoke", result.cases, 6, result.viewport);
      async function click(selector) {
        const element = await request("POST", sid + "/element", {
          using: "css selector",
          value: selector,
        });
        await request(
          "POST",
          sid + "/element/" + element["element-6066-11e4-a52e-4f735466cecf"] + "/click",
          {},
        );
      }
      const cases = {};
      cases.defaultClosed = await js(
        'return fixture.state()==="unavailable"&&!fixture.permitted()',
      );
      await click("#review");
      cases.reviewVisible = await js(
        'return fixture.state()==="ready"&&!fixture.permitted()&&document.querySelector("#origin").textContent===location.origin',
      );
      cases.keyboardFocus = await js('return document.activeElement.name==="duration"');
      cases.noPrivateUrl = await js('return !document.body.innerText.includes("private=fixture")');
      await js('document.querySelector("#approve").click()');
      cases.syntheticApprovalDenied = await js(
        'return fixture.state()==="ready"&&!fixture.permitted()',
      );
      await click("#approve");
      cases.approved = await js(
        'return fixture.state()==="sharing"&&fixture.permitted()&&document.querySelector("#countdown").textContent==="05:00"',
      );
      cases.stopFocused = await js('return document.activeElement.id==="stop"');
      await click("#stop");
      cases.stopRevoked = await js('return fixture.state()==="unavailable"&&!fixture.permitted()');
      await click("#review");
      await click("#approve");
      await js("fixture.expire()");
      cases.expiryRevoked = await js(
        'return fixture.state()==="unavailable"&&!fixture.permitted()&&document.querySelector("#availability").textContent.includes("Sharing ended")',
      );
      await click("#review");
      await click("#approve");
      await js("fixture.disconnect()");
      cases.disconnectRevoked = await js(
        'return fixture.state()==="unavailable"&&!fixture.permitted()&&document.querySelector("#review").disabled',
      );
      await request("POST", sid + "/url", { url });
      await until(() => js("return !!window.fixture"), "Reload fixture did not load");
      await js("fixture.deny()");
      await click("#review");
      cases.denialFeedback = await js(
        'return fixture.state()==="unavailable"&&!fixture.permitted()&&document.querySelector("#availability").textContent.includes("not eligible")',
      );
      checkCases("Firefox consent interaction", cases, 11, await js("return innerWidth"));
      received = undefined;
      await request("POST", sid + "/url", { url: narrowUrl });
      const narrow = await until(() => received, "Firefox narrow fixture did not complete");
      assert.equal(narrow.viewport, 320);
      checkCases("Firefox narrow smoke", narrow.cases, 6, narrow.viewport);
    } finally {
      if (sid) await request("DELETE", sid, undefined, 8000).catch(() => {});
      if (driver.exitCode === null && !driverError) driver.kill("SIGTERM");
      await Promise.race([stopped, delay(5000)]);
      if (driver.exitCode === null && !driverError && driver.signalCode === null)
        driver.kill("SIGKILL");
    }
  });
}

try {
  await chrome();
  await firefox();
} finally {
  await new Promise((ok) => server.close(ok));
}
