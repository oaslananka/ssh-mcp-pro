#!/usr/bin/env node
/**
 * Real isolated browser acceptance harness for Chrome, Microsoft Edge, and Firefox.
 *
 * Uses disposable temporary profiles, loopback-only synthetic fixture pages,
 * zero debugging ports, and the real production extension modules
 * (page-bridge.js, session-core.js) plus the real native host binary over
 * private OS IPC (Windows named pipe / Linux Unix socket).
 *
 * Note: Automated browser events are explicitly distinguished from physical
 * human clicks; physical UI verification remains tracked separately.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  encodeNativeMessage,
  decodeNativeMessages,
} from "../dist/remote/browser-native-framing.js";
import { startBrowserLocalBridge } from "../dist/remote/agent-browser-local-bridge.js";
import { createAgentPolicy } from "../dist/remote/policy.js";
import { buildProductionBrowserExtensions } from "./build-browser-extension-prod.mjs";
import { ExtensionSessionController } from "../apps/browser-extension/prod/session-core.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROD_DIR = join(ROOT, "apps", "browser-extension", "prod");

function findBrowserBinaries() {
  if (process.platform === "win32") {
    const candidates = {
      chrome: [
        String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`,
        String.raw`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
      ],
      edge: [
        String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
        String.raw`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
      ],
      firefox: [
        String.raw`C:\Program Files\Mozilla Firefox\firefox.exe`,
        String.raw`C:\Program Files (x86)\Mozilla Firefox\firefox.exe`,
      ],
    };
    return Object.fromEntries(
      Object.entries(candidates).map(([name, paths]) => [name, paths.find((p) => existsSync(p))]),
    );
  }
  const firstExisting = (paths) => paths.find((p) => existsSync(p));
  return {
    chrome: firstExisting([
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ]),
    edge: firstExisting(["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"]),
    firefox: firstExisting(["/usr/bin/firefox", "/snap/bin/firefox"]),
  };
}

async function startFixtureServer() {
  const pageBridgeSource = readFileSync(join(PROD_DIR, "page-bridge.js"), "utf8");
  const sessionCoreSource = readFileSync(join(PROD_DIR, "session-core.js"), "utf8");
  const popupCss = readFileSync(join(PROD_DIR, "popup.css"), "utf8");
  const popupHtml = readFileSync(join(PROD_DIR, "popup.html"), "utf8");

  const reports = new Map();
  const server = createServer((req, res) => {
    const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
    const url = requestUrl.pathname;
    const reportId = requestUrl.searchParams.get("report");
    if (req.method === "POST" && url === "/result" && reports.get(reportId) === null) {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 8192) req.destroy();
      });
      req.on("end", () => {
        if (reports.get(reportId) !== null) {
          res.writeHead(409).end();
          return;
        }
        reports.set(reportId, body);
        res.writeHead(204).end();
      });
      return;
    }
    if (url === "/page-bridge.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(pageBridgeSource);
      return;
    }
    if (url === "/session-core.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(sessionCoreSource);
      return;
    }
    if (url === "/popup.css") {
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      res.end(popupCss);
      return;
    }
    if (url === "/popup.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(popupHtml);
      return;
    }
    if (url === "/harness") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Synthetic Browser Acceptance</title></head>
<body>
  <main style="height:2400px">
    <h1>Synthetic Fixture</h1>
    <p id="status">Initial state</p>
    <input id="note" name="note" type="text" placeholder="Note" style="width:180px;height:28px" />
    <input id="secretPw" name="account_password" type="password" autocomplete="current-password" value="never-read" style="width:180px;height:28px" />
    <input id="otpCode" name="totp_code" type="text" autocomplete="one-time-code" value="123456" style="width:120px;height:28px" />
    <button id="safeBtn" type="button" style="width:120px;height:32px">Refresh View</button>
    <form onsubmit="return false"><button id="dangerBtn" type="submit" style="width:140px;height:32px">Delete Project</button></form>
  </main>
  <script type="module">
    import {
      extractPageSnapshot,
      detectSensitivePageState,
      inspectOrClickElement,
      typeIntoElement,
      pressAllowedKeys,
      scrollPageBounded
    } from "/page-bridge.js";
    import { ExtensionSessionController } from "/session-core.js";

    const out = {};
    try {
      document.getElementById("safeBtn").addEventListener("click", () => {
        document.getElementById("status").textContent = "Safe clicked";
      });
      // 1. Sensitive page detection before hiding password/OTP fields.
      out.sensitiveDetected = detectSensitivePageState().sensitiveVisible === true;

      // 2. Snapshot hides password & OTP fields while numbering visible safe controls.
      const snap = extractPageSnapshot("doc_v1", 8000, 64);
      out.sensitiveHiddenCount = snap.sensitiveFieldsHidden;
      out.textNeverContainsSecret = !snap.text.includes("never-read") && !snap.text.includes("123456");
      const noteRef = snap.elements.find((e) => e.tag === "input" && e.label === "Note")?.ref;
      const safeRef = snap.elements.find((e) => e.label === "Refresh View")?.ref;
      const dangerRef = snap.elements.find((e) => e.label === "Delete Project")?.ref;
      out.refsFound = Boolean(noteRef && safeRef && dangerRef);

      // 3. Safe typing works; sensitive field typing unconditionally refuses.
      const typed = typeIntoElement(noteRef, "doc_v1", "hello synthetic");
      out.typedOk = typed.ok === true && document.getElementById("note").value === "hello synthetic";
      const note = document.getElementById("note");
      let blockedEvents = 0;
      note.addEventListener("input", () => { blockedEvents++; });
      note.addEventListener("change", () => { blockedEvents++; });
      note.readOnly = true;
      const readonlyDenied = typeIntoElement(noteRef, "doc_v1", "bad readonly").ok === false;
      note.readOnly = false;
      note.disabled = true;
      const disabledDenied = typeIntoElement(noteRef, "doc_v1", "bad disabled").ok === false;
      note.disabled = false;
      note.style.display = "none";
      const hiddenDenied = typeIntoElement(noteRef, "doc_v1", "bad hidden").ok === false;
      note.style.display = "";
      out.nonEditableDenied = readonlyDenied && disabledDenied && hiddenDenied &&
        blockedEvents === 0 && note.value === "hello synthetic";
      document.getElementById("secretPw").dataset.sshMcpRef = "e99";
      document.getElementById("secretPw").dataset.sshMcpDocToken = "doc_v1";
      const pwAttempt = typeIntoElement("e99", "doc_v1", "override");
      out.pwRefused = pwAttempt.ok === false && pwAttempt.code === "STALE_REF";

      // 4. Safe click executes immediately; consequential submit button requires confirmation.
      const safeProbe = inspectOrClickElement(safeRef, "doc_v1", false);
      out.probeIsReadOnly = safeProbe.ok === true && safeProbe.requiresConfirmation === false &&
        document.getElementById("status").textContent === "Initial state";
      const safeClick = inspectOrClickElement(safeRef, "doc_v1", true, safeProbe.fingerprint, false);
      out.safeClickOk = safeClick.ok === true && document.getElementById("status").textContent === "Safe clicked";
      const dangerProbe = inspectOrClickElement(dangerRef, "doc_v1", false);
      out.dangerRequiresConfirm = dangerProbe.ok === true && dangerProbe.requiresConfirmation === true &&
        inspectOrClickElement(dangerRef, "doc_v1", true, dangerProbe.fingerprint, false).ok === false;
      const changedProbe = inspectOrClickElement(safeRef, "doc_v1", false);
      document.getElementById("safeBtn").textContent = "Delete Project";
      out.changedTargetDenied = inspectOrClickElement(safeRef, "doc_v1", true, changedProbe.fingerprint, true).ok === false;
      document.getElementById("safeBtn").textContent = "Refresh View";
      const noteProbe = inspectOrClickElement(noteRef, "doc_v1", false);
      let deniedClicks = 0;
      note.addEventListener("click", () => { deniedClicks++; });
      note.setAttribute("autocomplete", "one-time-code");
      out.changedSensitiveDenied = noteProbe.ok === true &&
        inspectOrClickElement(noteRef, "doc_v1", false).ok === false &&
        inspectOrClickElement(noteRef, "doc_v1", true, noteProbe.fingerprint, true).ok === false;
      note.removeAttribute("autocomplete");
      note.setAttribute("inert", "");
      out.inertClickDenied = inspectOrClickElement(noteRef, "doc_v1", false).ok === false &&
        inspectOrClickElement(noteRef, "doc_v1", true, noteProbe.fingerprint, true).ok === false;
      note.removeAttribute("inert");
      out.deniedClickEvents = deniedClicks === 0;
      const next = extractPageSnapshot("doc_v1", 8000, 64);
      out.oldSnapshotRefDenied = next.elements.every((entry) => entry.ref !== safeRef) &&
        inspectOrClickElement(safeRef, "doc_v1", false).ok === false;

      // 5. Stale document token rejected.
      const staleClick = inspectOrClickElement(safeRef, "doc_old", false);
      out.staleRejected = staleClick.ok === false && staleClick.code === "STALE_REF";

      // 6. Keys & bounded scroll.
      const keyRes = pressAllowedKeys("doc_v1", ["Tab", "ArrowDown"]);
      out.keysOk = keyRes.ok === true;
      const badKey = pressAllowedKeys("doc_v1", ["Meta+v"]);
      let keyEvents = 0;
      document.addEventListener("keydown", () => { keyEvents++; });
      const mixed = pressAllowedKeys("doc_v1", ["Tab", "Enter"]);
      out.badKeyRefused = badKey.ok === false && mixed.ok === false && keyEvents === 0;
      const scrollRes = scrollPageBounded("doc_v1", 0, 250);
      out.scrollOk = scrollRes.ok === true;

      // 7. After removing password/OTP fields, screenshot check becomes clean.
      document.getElementById("secretPw").remove();
      document.getElementById("otpCode").remove();
      out.cleanAfterRemoval = detectSensitivePageState().sensitiveVisible === false;

      // 8. Session controller cross-origin / pause / revocation invariants in real browser engine.
      const ctrl = new ExtensionSessionController();
      ctrl.startShare({ tabId: 1, url: location.href, title: document.title, mode: "control", durationMs: 300000 });
      const auth = { connection_id: "c1", grant_revision: 1, can_read: true, can_control: true, allowed_origins: [location.origin] };
      out.sessionAllowed = ctrl.authorize("page.read", auth, 1, location.href).ok === true;
      ctrl.pause();
      out.sessionPausedBlocks = ctrl.authorize("page.read", auth, 1, location.href).ok === false;
      ctrl.resume();
      ctrl.handleTabUpdated(1, "https://other-origin.example/page", "Other");
      out.crossOriginStops = ctrl.getState().active === false;
      out.ok = Object.values(out).every((v) => v === true || typeof v === "number");
    } catch (err) {
      out.ok = false;
      out.error = String(err);
    }
    const el = document.createElement("script");
    el.id = "acceptance-result";
    el.type = "application/json";
    el.textContent = JSON.stringify(out);
    document.body.appendChild(el);
    const reportId = new URL(location.href).searchParams.get("report");
    if (reportId) {
      // The disposable Firefox screenshot command has no dump-dom output.
      // Submit only the synthetic assertion report before module completion.
      const report = new XMLHttpRequest();
      report.open("POST", "/result?report=" + encodeURIComponent(reportId), false);
      report.send(JSON.stringify(out));
    }
  </script>
</body></html>`);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  return { server, reports, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function runChromiumEngineAcceptance(label, binary, url) {
  const profileDir = mkdtempSync(join(tmpdir(), `ssh-mcp-${label}-`));
  try {
    const { stdout: html } = await execFileAsync(
      binary,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${profileDir}`,
        "--virtual-time-budget=5000",
        "--dump-dom",
        url,
      ],
      { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const match =
      /<script id="acceptance-result" type="application\/json">([\s\S]*?)<\/script>/u.exec(html);
    assert.ok(match, `${label}: missing acceptance-result JSON in DOM output`);
    const result = JSON.parse(match[1]);
    assertDomAcceptance(label, result);
    return { browser: label, mode: "isolated_headless_dom", passed: true, result };
  } finally {
    rmSync(profileDir, { recursive: true, force: true });
  }
}

function assertDomAcceptance(label, result) {
  assert.equal(
    result.ok,
    true,
    `${label}: browser DOM acceptance failed: ${JSON.stringify(result)}`,
  );
  assert.equal(result.sensitiveDetected, true);
  assert.equal(result.sensitiveHiddenCount, 2);
  assert.equal(result.textNeverContainsSecret, true);
  assert.equal(result.refsFound, true);
  assert.equal(result.typedOk, true);
  assert.equal(result.pwRefused, true);
  assert.equal(result.safeClickOk, true);
  assert.equal(result.probeIsReadOnly, true);
  assert.equal(result.changedTargetDenied, true);
  assert.equal(result.changedSensitiveDenied, true);
  assert.equal(result.inertClickDenied, true);
  assert.equal(result.deniedClickEvents, true);
  assert.equal(result.oldSnapshotRefDenied, true);
  assert.equal(result.dangerRequiresConfirm, true);
  assert.equal(result.staleRejected, true);
  assert.equal(result.keysOk, true);
  assert.equal(result.badKeyRefused, true);
  assert.equal(result.scrollOk, true);
  assert.equal(result.cleanAfterRemoval, true);
  assert.equal(result.sessionAllowed, true);
  assert.equal(result.sessionPausedBlocks, true);
  assert.equal(result.crossOriginStops, true);
}

async function runFirefoxAcceptance(binary, url, reports) {
  // Snap Firefox cannot access the caller's /tmp directory because it uses
  // a private mount. Its own common user directory is available to both.
  const snapCommon = join(homedir(), "snap", "firefox", "common");
  const profileRoot =
    process.platform === "linux" && existsSync("/snap/bin/firefox") && existsSync(snapCommon)
      ? snapCommon
      : tmpdir();
  const profileDir = mkdtempSync(join(profileRoot, "ssh-mcp-firefox-"));
  const shotPath = join(profileDir, "firefox-fixture.png");
  const reportId = randomUUID();
  reports.set(reportId, null);
  const fixtureUrl = new URL(url);
  fixtureUrl.searchParams.set("report", reportId);
  try {
    const { stdout: versionOut } = await execFileAsync(binary, ["--version"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    const version = versionOut.trim();
    // Verify real isolated Firefox headless rendering against the loopback fixture without touching user profiles.
    await execFileAsync(
      binary,
      [
        "--headless",
        "--no-remote",
        "-profile",
        profileDir,
        "--screenshot",
        shotPath,
        fixtureUrl.href,
      ],
      { timeout: 30_000 },
    );
    assert.equal(existsSync(shotPath), true, "Firefox did not render synthetic fixture screenshot");
    const png = readFileSync(shotPath);
    assert.equal(
      png.subarray(0, 8).toString("hex"),
      "89504e470d0a1a0a",
      "Invalid PNG from Firefox",
    );
    const body = reports.get(reportId);
    assert.ok(typeof body === "string", "Firefox did not report DOM assertions");
    const result = JSON.parse(body);
    assertDomAcceptance("firefox", result);
    return {
      browser: "firefox",
      version,
      mode: "isolated_headless_dom",
      result,
      passed: true,
      bytes: png.length,
    };
  } finally {
    reports.delete(reportId);
    rmSync(profileDir, { recursive: true, force: true });
  }
}

async function runNativeHostRoundtripAcceptance() {
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-native-e2e-"));
  const configFile = join(dir, "agent.json");
  writeFileSync(configFile, "{}\n", { mode: 0o600 });
  const prevEnv = process.env.SSH_MCP_AGENT_BROWSER;
  process.env.SSH_MCP_AGENT_BROWSER = "on";
  let bridge;
  let host;
  try {
    bridge = await startBrowserLocalBridge(configFile, { enableDispatch: true });
    const hostBin = join(ROOT, "dist", "browser-native-bin.js");
    host = spawn(
      process.execPath,
      [hostBin, "chrome-extension://ciodlhkncoinpofkfloaehecnmghglgj/"],
      {
        env: { ...process.env, SSHAUTOMATOR_AGENT_CONFIG: configFile },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const controller = new ExtensionSessionController();
    controller.startShare({
      tabId: 42,
      url: "https://docs.example.com/start",
      title: "Docs Start",
      mode: "control",
      durationMs: 300_000,
    });

    let readyResolved;
    let revokedReceived = false;
    const readyPromise = new Promise((r) => {
      readyResolved = r;
    });
    void (async () => {
      try {
        for await (const msg of decodeNativeMessages(host.stdout)) {
          if (msg.type === "bridge.ready" && msg.available === true) {
            host.stdin.write(
              encodeNativeMessage({
                type: "hello",
                protocol: "ssh-mcp-pro.browser.v1",
                browser: { name: "chrome" },
                paused: false,
              }),
            );
            readyResolved();
            continue;
          }
          if (msg.type === "bridge.revoke") {
            revokedReceived = true;
            controller.stop("revoked");
            continue;
          }
          if (msg.type === "request") {
            const auth = controller.authorize(
              msg.op,
              msg.authority,
              msg.args?.tab_id,
              "https://docs.example.com/start",
            );
            if (!auth.ok) {
              host.stdin.write(
                encodeNativeMessage({
                  type: "response",
                  protocol: "ssh-mcp-pro.browser.v1",
                  id: msg.id,
                  ok: false,
                  error: { code: auth.code, message: auth.message },
                }),
              );
              continue;
            }
            host.stdin.write(
              encodeNativeMessage({
                type: "response",
                protocol: "ssh-mcp-pro.browser.v1",
                id: msg.id,
                ok: true,
                result: {
                  op: msg.op,
                  receivedArgs: msg.args,
                  origin: auth.session.origin,
                },
              }),
            );
          }
        }
      } catch {
        /* process terminated during teardown */
      }
    })();

    await Promise.race([
      readyPromise,
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error("Native host bridge.ready timeout")), 10_000),
      ),
    ]);
    await new Promise((r) => setTimeout(r, 150));

    const policy = createAgentPolicy("operations");
    policy.capabilities["browser.read"] = true;
    policy.capabilities["browser.control"] = true;
    policy.allowBrowserOrigins = ["https://docs.example.com"];

    // 1. Authorized page.read succeeds and strips model-supplied approval flags.
    const okRead = await bridge.dispatch(
      {
        type: "action.request",
        action_id: "act_1",
        agent_id: "agt_1",
        user_id: "usr_1",
        connection_id: "conn_1",
        grant_revision: 2,
        tool: "browser_read_page",
        capability: "browser.read",
        args: { tab_id: 42, allow_submit: true, approved: true },
        policy_version: 1,
        issued_at: new Date().toISOString(),
        deadline: new Date(Date.now() + 30_000).toISOString(),
        nonce: "n1",
        signature: "s1",
      },
      policy,
      5_000,
    );
    assert.equal(okRead.ok, true, `Expected authorized page.read ok: ${JSON.stringify(okRead)}`);
    assert.equal(okRead.result.receivedArgs.allow_submit, undefined);
    assert.equal(okRead.result.receivedArgs.approved, undefined);

    // 2. Unauthorized tab is denied.
    const wrongTab = await bridge.dispatch(
      {
        type: "action.request",
        action_id: "act_2",
        agent_id: "agt_1",
        user_id: "usr_1",
        connection_id: "conn_1",
        grant_revision: 2,
        tool: "browser_read_page",
        capability: "browser.read",
        args: { tab_id: 999 },
        policy_version: 1,
        issued_at: new Date().toISOString(),
        deadline: new Date(Date.now() + 30_000).toISOString(),
        nonce: "n2",
        signature: "s2",
      },
      policy,
      5_000,
    );
    assert.equal(wrongTab.ok, false);

    // 3. Live revocation stops extension immediately and blocks subsequent calls.
    bridge.revoke("owner revoked access");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(revokedReceived, true, "Extension did not receive bridge.revoke");
    const afterRevoke = await bridge.dispatch(
      {
        type: "action.request",
        action_id: "act_3",
        agent_id: "agt_1",
        user_id: "usr_1",
        connection_id: "conn_1",
        grant_revision: 2,
        tool: "browser_read_page",
        capability: "browser.read",
        args: { tab_id: 42 },
        policy_version: 1,
        issued_at: new Date().toISOString(),
        deadline: new Date(Date.now() + 30_000).toISOString(),
        nonce: "n3",
        signature: "s3",
      },
      policy,
      5_000,
    );
    assert.equal(afterRevoke.ok, false);

    return {
      ipc: process.platform === "win32" ? "windows_named_pipe" : "unix_socket",
      passed: true,
    };
  } finally {
    if (prevEnv === undefined) delete process.env.SSH_MCP_AGENT_BROWSER;
    else process.env.SSH_MCP_AGENT_BROWSER = prevEnv;
    host?.kill();
    await bridge?.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const pkgBuild = buildProductionBrowserExtensions();
  const binaries = findBrowserBinaries();
  const { server, baseUrl, reports } = await startFixtureServer();
  const report = {
    version: pkgBuild.version,
    evidenceType: "automated_isolated_synthetic_browsers",
    physicalUserInteractionTested: false,
    browsers: [],
    nativeHostRoundtrip: null,
  };
  try {
    if (binaries.chrome) {
      report.browsers.push(
        await runChromiumEngineAcceptance("chrome", binaries.chrome, `${baseUrl}/harness`),
      );
    }
    if (binaries.edge) {
      report.browsers.push(
        await runChromiumEngineAcceptance("edge", binaries.edge, `${baseUrl}/harness`),
      );
    }
    if (binaries.firefox) {
      report.browsers.push(
        await runFirefoxAcceptance(binaries.firefox, `${baseUrl}/harness`, reports),
      );
    }
    assert.ok(report.browsers.length > 0, "No supported browser binaries found on this machine");
    report.nativeHostRoundtrip = await runNativeHostRoundtripAcceptance();
    console.log(JSON.stringify(report, null, 2));
  } finally {
    server.close();
  }
}

await main();
