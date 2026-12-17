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
