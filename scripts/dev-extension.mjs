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
import { existsSync, watch } from "node:fs";
import { resolve } from "node:path";
import { buildProductionBrowserExtensions } from "./build-browser-extension-prod.mjs";
import { findBrowser, launchBrowser } from "./lib/chrome-cdp.mjs";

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
  // Firefox is driven by web-ext, which reloads on file changes; keep this watcher running for rebuilds.
  console.log(
    "[dev] in a second terminal run: pnpm dlx web-ext run --source-dir artifacts/browser-extension/firefox",
  );
} else if (!args.includes("--no-launch")) {
  const binary = findBrowser(wanted);
  if (!binary) {
    console.error(`[dev] no ${wanted} binary found; set SSH_MCP_BROWSER_BIN.`);
    process.exit(1);
  }
  const session = launchBrowser(binary, {
    headless: false,
    profileDir: resolve("artifacts", "dev-profile", wanted),
  });
  const call = session.send;
  let installedId;
  reload = async () => {
    if (installedId) await call("Extensions.uninstall", { id: installedId }).catch(() => {});
    installedId = (await call("Extensions.loadUnpacked", { path: resolve(OUT, "chromium") })).id;
    console.log(`[dev] extension (re)loaded as ${installedId}`);
  };
  await reload();
  session.child.on("exit", () => process.exit(0));
  process.on("SIGINT", () => session.child.kill());
  process.on("exit", () => session.child.kill());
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
