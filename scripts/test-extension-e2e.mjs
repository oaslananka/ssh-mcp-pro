#!/usr/bin/env node
/**
 * End-to-end pairing check on this machine, with no network and no real login.
 *
 *   1. starts the real control plane (dist/) on a loopback port with a throwaway database
 *      and a pre-made dashboard session;
 *   2. builds a copy of the direct extension whose only difference is that the server
 *      origin points at that loopback port (the shipped build is never touched);
 *   3. loads it into a disposable headless Chrome/Edge, clicks "Connect browser" in the
 *      popup, completes the pairing dialog on the dashboard with a trusted click, and
 *      shares the browser with an existing AI connection;
 *   4. asserts the server sees an online browser agent that the AI connection can use.
 *
 *   node scripts/test-extension-e2e.mjs [--browser chrome|edge] [--no-build]
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { directFiles, directManifest } from "./build-browser-direct.mjs";
import {
  LAYOUT_PROBE,
  findBrowser,
  launchBrowser,
  openActionPopup,
  until,
} from "./lib/chrome-cdp.mjs";
import { capture } from "./lib/command.mjs";

const args = process.argv.slice(2);
const browserName = args.includes("--browser") ? args[args.indexOf("--browser") + 1] : "chrome";
const binary = findBrowser(browserName);
if (!binary) {
  console.log(`test-extension-e2e: no ${browserName} binary found, skipped.`);
  process.exit(0);
}
if (!args.includes("--no-build")) {
  const build = capture("pnpm", ["run", "build"], { stdio: "inherit" });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

const { RemoteControlPlane } = await import("../dist/remote/control-plane.js");
const { loadRemoteConfig } = await import("../dist/remote/config.js");
const { hashSecret, randomToken } = await import("../dist/remote/crypto.js");

const work = mkdtempSync(join(tmpdir(), "ssh-mcp-e2e-"));
const owner = "github:42";
const server = createServer();
let cp;
let browser;
let failure;

function patched(source, from, to, where) {
  assert.ok(source.includes(from), `${where}: expected ${from} to be present`);
  return source.split(from).join(to);
}

// A copy of the direct extension pointed at the local server.
function writeLocalExtension(dir, origin) {
  const prod = "https://ssh-mcp-pro.oaslananka.dev";
  const wsOrigin = origin.replace(/^http/u, "ws");
  const manifest = directManifest("chromium");
  manifest.host_permissions = ["http://127.0.0.1/*"];
  manifest.content_scripts = [{ matches: ["http://127.0.0.1/dashboard*"], js: ["pair.js"] }];
  manifest.content_security_policy = {
    extension_pages: `script-src 'self'; object-src 'none'; connect-src ${wsOrigin}; base-uri 'none'`,
  };
  const files = [
    ...directFiles(),
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2)) },
  ];
  for (const file of files) {
    let data = file.data;
    if (["workspace.js", "diagnostics.js"].includes(file.name))
      data = Buffer.from(patched(data.toString("utf8"), prod, origin, file.name));
    if (file.name === "background.js")
      data = Buffer.from(
        patched(data.toString("utf8"), 'url.protocol = "wss:"', 'url.protocol = "ws:"', file.name),
      );
    const target = join(dir, file.name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const config = {
    ...loadRemoteConfig(),
    enabled: true,
    publicBaseUrl: origin,
    mcpResourceUrl: `${origin}/mcp`,
    databaseUrl: `file:${join(work, "e2e.db")}`,
    controlPlaneSigningKeyPath: join(work, "cp-key.json"),
    jwtSigningKeyPath: join(work, "jwt-key.json"),
    allowAllUsers: true,
    githubClientId: "e2e-gh-client",
    githubClientSecret: "e2e-gh-secret",
  };
  cp = new RemoteControlPlane(config);
  await cp.initialize();
  server.on("request", async (req, res) => {
    const pathname = new URL(req.url ?? "/", origin).pathname;
    try {
      if (!(await cp.handleHttp(req, res, pathname)) && !res.writableEnded) {
        res.statusCode = 404;
        res.end("not found");
      }
    } catch (error) {
      // Details stay in this local test log; the response carries only a status and a fixed body.
      console.error("test-extension-e2e: request failed:", pathname, error?.message ?? error);
      const status = Number.isInteger(error?.status) ? error.status : 500;
      if (!res.headersSent) res.writeHead(status, { "Content-Type": "application/json" });
      if (!res.writableEnded) res.end('{"error":"request failed"}');
    }
  });
  server.on("upgrade", (req, socket, head) => {
    cp.handleUpgrade(req, socket, head, new URL(req.url ?? "/", origin).pathname);
  });

  // A signed-in user with one AI connection (what a ChatGPT login would have created).
  const now = new Date().toISOString();
  cp.store.upsertUser({ internalId: owner, id: "42", login: "e2e-user", now });
  cp.store.insertClient({
    id: "e2e_client_row",
    clientId: "cli_e2e_chatgpt",
    clientName: "ChatGPT",
    redirectUris: ["https://chatgpt.com/connector/oauth/e2e"],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
    createdAt: now,
  });
  const connectionId = cp.store.createOAuthConnection(owner, "cli_e2e_chatgpt", now);
  const session = randomToken(32);
  cp.store.createDashboardSession(
    hashSecret(session),
    owner,
    new Date(Date.now() + 10 * 60_000).toISOString(),
    now,
  );

  const extDir = join(work, "extension");
  writeLocalExtension(extDir, origin);
  browser = launchBrowser(binary, { prefix: "ssh-mcp-e2e-profile-" });
  const { send, attach, evaluate, scriptErrors } = browser;

  const loaded = await send("Extensions.loadUnpacked", { path: extDir });
  const extensionId = loaded.id;
  const popupUrl = `chrome-extension://${extensionId}/popup.html`;
  await until(async () => {
    const { targetInfos } = await send("Target.getTargets");
    return targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extensionId));
  }, "extension service worker");

  // The dashboard cookie is HttpOnly and host-only; set it the way a finished login would.
  await send("Storage.setCookies", {
    cookies: [
      {
        name: "ssh_mcp_web_session",
        value: session,
        url: origin,
        httpOnly: true,
        sameSite: "Lax",
      },
    ],
  });

  // 1. Popup → "Connect browser".
  const { targetId: popupTarget } = await send("Target.createTarget", { url: popupUrl });
  const popup = await attach(popupTarget);
  await until(
    () => evaluate(popup, "document.getElementById('connect')?.offsetParent !== null"),
    "popup Connect button",
  );
  await until(
    async () =>
      /Not paired/iu.test(await evaluate(popup, "document.getElementById('status').textContent")),
    "popup to report Not paired",
  );
  await evaluate(popup, "document.getElementById('connect').click(); true");

  // 2. The extension opens the dashboard; its content script shows the pairing dialog.
  const dashboardTarget = await until(async () => {
    const { targetInfos } = await send("Target.getTargets");
    return targetInfos.find((t) => t.type === "page" && t.url.startsWith(`${origin}/dashboard`));
  }, "dashboard tab opened by the extension");
  const dash = await attach(dashboardTarget.targetId);
  await until(
    () => evaluate(dash, "!!document.querySelector('dialog#ssh-mcp-pair[open]')"),
    "pairing dialog (is the dashboard session valid?)",
    20_000,
  );
  const options = await evaluate(
    dash,
    "[...document.querySelectorAll('dialog#ssh-mcp-pair select')].flatMap(s => [...s.options].map(o => o.textContent))",
  );
  assert.ok(
    options.some((text) => text.startsWith("ChatGPT")),
    `the dialog must list the existing ChatGPT connection, saw: ${options.join(" | ")}`,
  );
  assert.ok(!options.some((text) => /Restored/iu.test(text)), 'no "Restored" labels may be shown');
  await evaluate(
    dash,
    `(() => { const s = [...document.querySelectorAll('dialog#ssh-mcp-pair select')]
       .find(x => x.getAttribute('aria-label') === 'Share with AI connection');
       s.value = ${JSON.stringify(connectionId)}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`,
  );

  // 3. A trusted click on "Connect browser" (the content script ignores synthetic clicks).
  const rect = await evaluate(
    dash,
    `(() => { const b = [...document.querySelectorAll('dialog#ssh-mcp-pair button')]
       .find(x => x.textContent.trim() === 'Connect browser'); b.scrollIntoView({ block: 'center' });
       const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
  );
  for (const type of ["mousePressed", "mouseReleased"])
    await send(
      "Input.dispatchMouseEvent",
      { type, x: rect.x, y: rect.y, button: "left", clickCount: 1 },
      dash,
    );
  const outcome = await until(
    () =>
      evaluate(
        dash,
        "document.querySelector('dialog#ssh-mcp-pair [role=status]')?.textContent || ''",
      ).then((text) => text || undefined),
    "pairing result message",
    20_000,
  );
  assert.match(outcome, /Paired and shared/u, `unexpected pairing result: ${outcome}`);

  // 4. The server now has an online browser agent that the AI connection may use.
  const agent = await until(
    () =>
      cp.store
        .listAgents(owner)
        .find((a) => a.id.startsWith("agt_browser_") && a.status === "online"),
    "browser agent online on the server (WebSocket connect)",
    20_000,
  );
  assert.ok(
    cp.store.listGrantedDevices(owner, connectionId).includes(agent.id),
    "the ChatGPT connection must be granted the new browser",
  );
  const status = await until(async () => {
    const text = await evaluate(popup, "document.getElementById('status').textContent");
    return /Not paired|Checking|Connecting/iu.test(text) ? undefined : text;
  }, "popup status after pairing");

  // The paired toolbar popup must also fit: real popup size, no overflow, no overlap.
  await send("Target.closeTarget", { targetId: popupTarget });
  const toolbar = await openActionPopup(browser, extensionId);
  await until(
    async () =>
      !/Checking|Connecting/iu.test(
        await evaluate(toolbar.session, "document.getElementById('status').textContent"),
      ),
    "toolbar popup status",
  );
  mkdirSync("artifacts/layout", { recursive: true });
  for (const [label, prepare] of [
    ["paired", "true"],
    ["paired-advanced", "(document.getElementById('advancedAccess').open = true)"],
  ]) {
    await evaluate(toolbar.session, prepare);
    const layout = await evaluate(toolbar.session, LAYOUT_PROBE);
    const shot = await send("Page.captureScreenshot", { format: "png" }, toolbar.session);
    writeFileSync(`artifacts/layout/popup-${label}.png`, Buffer.from(shot.data, "base64"));
    assert.ok(
      layout.innerWidth >= 360,
      `${label}: toolbar popup is only ${layout.innerWidth}px wide`,
    );
    assert.ok(
      layout.scrollWidth <= layout.innerWidth,
      `${label}: toolbar popup scrolls horizontally`,
    );
    assert.deepEqual(layout.problems, [], `${label}: toolbar popup layout problems`);
  }

  // 5. Signing in to ChatGPT again (a new client registration) must replace, not duplicate.
  const later = new Date().toISOString();
  cp.store.insertClient({
    id: "e2e_client_row_2",
    clientId: "cli_e2e_chatgpt_again",
    clientName: "Restored ChatGPT Connector",
    redirectUris: ["https://chatgpt.com/connector/oauth/e2e-again"],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
    createdAt: later,
  });
  cp.store.createOAuthConnection(owner, "cli_e2e_chatgpt_again", later);
  const listed = await fetch(`${origin}/api/dashboard/ai-clients`, {
    headers: { cookie: `ssh_mcp_web_session=${session}` },
  });
  assert.equal(listed.status, 200);
  const { connections } = await listed.json();
  const active = connections.filter((c) => c.status === "active");
  assert.equal(active.length, 1, `exactly one active ChatGPT connection, saw ${active.length}`);
  assert.ok(
    !connections.some((c) => /Restored/iu.test(c.clientName)),
    'no "Restored" names may be listed',
  );

  const errors = [...scriptErrors(popup), ...scriptErrors(dash)];
  assert.deepEqual(errors, [], "script errors on the popup or dashboard");
  console.log(
    `test-extension-e2e: ${browserName} paired ${agent.alias} (${agent.id}) over a real WebSocket, ` +
      `shared with ChatGPT; popup status "${status}".`,
  );
} catch (error) {
  failure = error;
} finally {
  await browser?.close();
  server.closeAllConnections?.();
  server.close();
  try {
    cp?.store?.close?.();
  } catch {
    /* already closed */
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
