/**
 * Shared helpers for the local extension checks: find Chrome/Edge, start a
 * disposable headless profile and talk CDP over a private pipe (no debugging
 * port is opened).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findBrowser(name = "chrome") {
  const candidates = name === "edge" ? CANDIDATES.edge : CANDIDATES.chrome;
  return process.env.SSH_MCP_BROWSER_BIN ?? candidates.find((p) => existsSync(p));
}

export async function until(predicate, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Starts a throwaway browser. Branded Chrome 137+ only accepts extensions through the pipe. */
export function launchBrowser(
  binary,
  { headless = true, prefix = "ssh-mcp-browser-", profileDir } = {},
) {
  // A persistent profile (dev loop) is kept; a disposable one is removed on close.
  const profile = profileDir ?? mkdtempSync(join(tmpdir(), prefix));
  if (profileDir) mkdirSync(profileDir, { recursive: true });
  const child = spawn(
    binary,
    [
      ...(headless ? ["--headless=new", "--disable-gpu"] : []),
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profile}`,
      "--enable-unsafe-extension-debugging",
      "--remote-debugging-pipe",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );

  // CDP over the pipe: NUL-delimited JSON, commands on fd 3, replies on fd 4.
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
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      } else if (message.method) events.push(message);
    }
  });
  function send(method, params, sessionId) {
    const id = nextId++;
    child.stdio[3].write(
      JSON.stringify({ id, method, params: params ?? {}, ...(sessionId && { sessionId }) }) + "\0",
    );
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  }
  async function attach(targetId) {
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Runtime.enable", {}, sessionId);
    await send("Log.enable", {}, sessionId);
    return sessionId;
  }
  async function evaluate(sessionId, expression) {
    const { result, exceptionDetails } = await send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (exceptionDetails)
      throw new Error(exceptionDetails.exception?.description ?? "evaluate failed");
    return result.value;
  }
  function scriptErrors(sessionId) {
    return events
      .filter(
        (e) =>
          e.sessionId === sessionId &&
          (e.method === "Runtime.exceptionThrown" ||
            (e.method === "Log.entryAdded" && e.params.entry.level === "error")),
      )
      .map((e) => JSON.stringify(e.params).slice(0, 300));
  }
  async function close() {
    child.kill();
    await sleep(500);
    if (!profileDir)
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return { child, send, attach, evaluate, scriptErrors, events, close };
}

/** Page-side check: popup width, horizontal overflow and overlapping or clipped controls. */
export const LAYOUT_PROBE = `(() => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const closed = el.closest("details:not([open])");
    if (closed && !el.closest("summary")) return false;
    return r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const items = [...document.querySelectorAll("button, a, summary, select, input, output, strong, h1, h2, p, label, small")]
    .filter(visible)
    .filter((el) => (el.innerText || el.value || "").trim().length > 0 || el.matches("select, input"));
  const problems = [];
  for (const el of items) {
    const r = el.getBoundingClientRect();
    if (r.right > innerWidth + 1 || r.left < -1) problems.push("outside viewport: " + (el.id || el.innerText.slice(0, 30)));
    if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === "visible" && el.clientWidth > 0 && !el.matches("a, select, input"))
      problems.push("text spills out of its box: " + (el.id || el.innerText.slice(0, 30)));
  }
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j];
      if (a.contains(b) || b.contains(a)) continue;
      const x = a.getBoundingClientRect(), y = b.getBoundingClientRect();
      const w = Math.min(x.right, y.right) - Math.max(x.left, y.left);
      const h = Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top);
      if (w > 3 && h > 3) problems.push("overlap: " + (a.id || a.innerText.slice(0, 20)) + " / " + (b.id || b.innerText.slice(0, 20)));
    }
  }
  return {
    innerWidth,
    bodyWidth: Math.round(document.body.getBoundingClientRect().width),
    scrollWidth: document.documentElement.scrollWidth,
    height: document.documentElement.scrollHeight,
    problems,
  };
})()`;

/** Opens the real toolbar popup (not a tab) so its browser-chosen size is what gets measured. */
export async function openActionPopup(browser, extensionId) {
  const { send, attach } = browser;
  const worker = await until(async () => {
    const { targetInfos } = await send("Target.getTargets");
    return targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extensionId));
  }, "extension service worker");
  const session = await attach(worker.targetId);
  // openPopup needs a normal window with an active tab.
  await send("Target.createTarget", { url: "about:blank" });
  const opened = await send(
    "Runtime.evaluate",
    {
      expression: "chrome.action.openPopup().then(() => 'opened', (e) => String(e))",
      awaitPromise: true,
      userGesture: true,
      returnByValue: true,
    },
    session,
  );
  if (opened.result.value !== "opened") throw new Error(`openPopup failed: ${opened.result.value}`);
  const popup = await until(async () => {
    const { targetInfos } = await send("Target.getTargets");
    return targetInfos.find(
      (t) =>
        t.type === "page" &&
        t.url.startsWith(`chrome-extension://${extensionId}/`) &&
        t.url.includes("popup.html"),
    );
  }, "toolbar popup");
  return { targetId: popup.targetId, session: await attach(popup.targetId) };
}
