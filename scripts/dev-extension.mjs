#!/usr/bin/env node
/**
 * Local extension dev loop: rebuild on every source change and hot-reload the
 * extension in a real browser, no store, PR or release involved.
 *
 *   pnpm run dev:extension                  Chrome (headed, persistent dev profile)
 *   pnpm run dev:extension -- --browser edge
 *   pnpm run dev:extension -- --firefox     Firefox via `web-ext run` (auto-reload)
 *   pnpm run dev:extension -- --no-launch   rebuild only (load artifacts/browser-extension/<target> yourself)
 *
 * The dev profile lives in artifacts/dev-profile and is never a store build.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, watch } from "node:fs";
import { resolve } from "node:path";
import { buildProductionBrowserExtensions } from "./build-browser-extension-prod.mjs";

const args = process.argv.slice(2);
const wanted = args.includes("--browser") ? args[args.indexOf("--browser") + 1] : "chrome";
const OUT = resolve("artifacts", "browser-extension");
const WATCHED = [
  "apps/browser-extension/prod",
  "apps/browser-direct",
  "apps/browser-extension/icons",
  "src/remote/browser-origins.ts",
  "scripts/build-browser-extension-prod.mjs",
  "scripts/build-browser-direct.mjs",
];
const CANDIDATES = {
  chrome: [
    String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`,
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ],
  edge: [
    String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
    "/usr/bin/microsoft-edge",
  ],
};

function rebuild() {
  const started = Date.now();
  try {
    const result = buildProductionBrowserExtensions(undefined, true);
    console.log(`[dev] rebuilt v${result.version} in ${Date.now() - started} ms`);
    return true;
  } catch (error) {
    console.error(`[dev] build failed: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

let reload = async () => {};
rebuild();

if (args.includes("--firefox")) {
  const child = spawn(
    "pnpm",
    ["dlx", "web-ext", "run", "--source-dir", resolve(OUT, "firefox"), "--no-input"],
    { stdio: "inherit", shell: process.platform === "win32" },
  );
  child.on("exit", () => process.exit(0));
} else if (!args.includes("--no-launch")) {
  const binary =
    process.env.SSH_MCP_BROWSER_BIN ??
    CANDIDATES[wanted]?.find((candidate) => existsSync(candidate));
  if (!binary) {
    console.error(`[dev] no ${wanted} binary found; set SSH_MCP_BROWSER_BIN.`);
    process.exit(1);
  }
  const profile = resolve("artifacts", "dev-profile", wanted);
  mkdirSync(profile, { recursive: true });
  const child = spawn(
    binary,
    [
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--enable-unsafe-extension-debugging",
      "--remote-debugging-pipe",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  let nextId = 1;
  const pending = new Map();
  let buffer = "";
  child.stdio[4].on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let end;
    while ((end = buffer.indexOf("\0")) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
      }
    }
  });
  const call = (method, params = {}) =>
    new Promise((resolveCall, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: resolveCall, reject });
      child.stdio[3].write(JSON.stringify({ id, method, params }) + "\0");
    });
  let installedId;
  reload = async () => {
    if (installedId) await call("Extensions.uninstall", { id: installedId }).catch(() => {});
    installedId = (await call("Extensions.loadUnpacked", { path: resolve(OUT, "chromium") })).id;
    console.log(`[dev] extension (re)loaded as ${installedId}`);
  };
  await reload();
  child.on("exit", () => process.exit(0));
  process.on("SIGINT", () => child.kill());
  process.on("exit", () => child.kill());
}

let timer;
for (const target of WATCHED) {
  if (!existsSync(target)) continue;
  watch(target, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (rebuild())
        await reload().catch((error) => console.error("[dev] reload failed:", error.message));
    }, 250);
  });
}
console.log(
  "[dev] watching sources. Edit a file; the extension reloads automatically. Ctrl+C to stop.",
);
