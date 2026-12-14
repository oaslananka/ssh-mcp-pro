#!/usr/bin/env node
import {
  copyFileSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeStatusManifest } from "./build-browser-status.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const assetNames = new Set([
  "local-read.html",
  "local-read-popup.js",
  "local-read-extract.js",
  "status.css",
  "local-read.css",
  "manifest.json",
]);
const firefoxId = "browser-local-read-preview@ssh-mcp-pro";

export function makeLocalReadPreviewManifest(browser, version, publicKey) {
  // Reuse the validated, pinned development identity and restrictive CSP;
  // remove native background and nativeMessaging entirely for local-only use.
  const { background: _unused, ...base } = makeStatusManifest(browser, version, publicKey);
  return {
    ...base,
    name: "SSH MCP Pro — Local Page Read Research",
    description: "Explicit, temporary local tab reading only. No remote sharing.",
    permissions: ["activeTab", "scripting"],
    action: { default_popup: "local-read.html", default_title: "Read this tab locally" },
    ...(browser === "firefox"
      ? {
          browser_specific_settings: {
            gecko: { id: firefoxId, data_collection_permissions: { required: ["none"] } },
          },
        }
      : {}),
  };
}

function requireSafeDirectory(stat) {
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Untrusted build destination");
  }
}

function verifyExistingAssets() {
  for (const entry of readdirSync(".", { withFileTypes: true })) {
    if (!assetNames.has(entry.name) || !entry.isFile() || entry.isSymbolicLink()) {
      throw new Error("Unexpected local read build output");
    }
  }
  const existing = [
    lstatSync("local-read.html", { throwIfNoEntry: false }),
    lstatSync("local-read-popup.js", { throwIfNoEntry: false }),
    lstatSync("local-read-extract.js", { throwIfNoEntry: false }),
    lstatSync("status.css", { throwIfNoEntry: false }),
    lstatSync("local-read.css", { throwIfNoEntry: false }),
    lstatSync("manifest.json", { throwIfNoEntry: false }),
  ];
  for (const stat of existing) {
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink())) {
      throw new Error("Unsafe local read output file");
    }
  }
}

function writePreview(manifest) {
  verifyExistingAssets();
  copyFileSync("../../../apps/browser-extension/local-read.html", "local-read.html");
  copyFileSync("../../../apps/browser-extension/local-read-popup.js", "local-read-popup.js");
  copyFileSync("../../../apps/browser-extension/local-read-extract.js", "local-read-extract.js");
  copyFileSync("../../../apps/browser-extension/status.css", "status.css");
  copyFileSync("../../../apps/browser-extension/local-read.css", "local-read.css");
  writeFileSync("manifest.json", JSON.stringify(manifest, null, 2) + "\n", "utf8");
}

function main() {
  const prior = process.cwd();
  try {
    process.chdir(root);
    const version = JSON.parse(readFileSync("package.json", "utf8")).version;
    const key = readFileSync("apps/browser-extension/status-public-key.txt", "utf8").trim();
    mkdirSync("artifacts", { recursive: true });
    requireSafeDirectory(lstatSync("artifacts"));
    mkdirSync("artifacts/browser-local-read-preview", { recursive: true });
    requireSafeDirectory(lstatSync("artifacts/browser-local-read-preview"));
    process.chdir("artifacts/browser-local-read-preview");
    mkdirSync("chromium", { recursive: true });
    requireSafeDirectory(lstatSync("chromium"));
    mkdirSync("firefox", { recursive: true });
    requireSafeDirectory(lstatSync("firefox"));
    const output = process.cwd();
    process.chdir("chromium");
    writePreview(makeLocalReadPreviewManifest("chromium", version, key));
    process.chdir(output);
    process.chdir("firefox");
    writePreview(makeLocalReadPreviewManifest("firefox", version, key));
  } finally {
    process.chdir(prior);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error("No build arguments accepted");
  main();
}
