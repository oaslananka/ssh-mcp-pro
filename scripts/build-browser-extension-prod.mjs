#!/usr/bin/env node
/**
 * Deterministic production MV3 browser extension packager for Chromium
 * (Chrome, Chromium, Microsoft Edge) and Mozilla Firefox.
 *
 * Outputs:
 *   artifacts/browser-extension/chromium/
 *   artifacts/browser-extension/firefox/
 *   artifacts/browser-extension/ssh-mcp-pro-browser-chromium-<version>.zip
 *   artifacts/browser-extension/ssh-mcp-pro-browser-firefox-<version>.zip
 *   artifacts/browser-extension/SHA256SUMS.txt
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readPackageDirectory, storePackage } from "./lib/browser-store.mjs";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIR = join(PROJECT_ROOT, "apps", "browser-extension", "prod");
const OUTPUT_ROOT = join(PROJECT_ROOT, "artifacts", "browser-extension");
const FIREFOX_ADDON_ID = "browser-control@ssh-mcp-pro";
const PROD_FILES = [
  "background.js",
  "page-bridge.js",
  "popup.css",
  "popup.html",
  "popup.js",
  "session-core.js",
];

function packageVersion() {
  const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, "package.json"), "utf8"));
  if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+/u.test(pkg.version)) {
    throw new Error("Invalid package.json version");
  }
  return pkg.version;
}

function devPublicKey() {
  const raw = readFileSync(
    join(PROJECT_ROOT, "apps", "browser-extension", "status-public-key.txt"),
    "utf8",
  ).trim();
  return raw;
}

function buildManifest(target, version) {
  const base = {
    manifest_version: 3,
    name: "SSH MCP Pro Browser Sharing",
    short_name: "SSH MCP Pro",
    version,
    description:
      "Share an explicitly chosen browser tab with your authorized SSH MCP Pro AI client with local consent and instant stop.",
    permissions: ["activeTab", "scripting", "tabs", "nativeMessaging"],
    action: {
      default_title: "SSH MCP Pro Browser Sharing",
      default_popup: "popup.html",
    },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none';",
    },
  };

  if (target === "chromium") {
    return {
      ...base,
      key: devPublicKey(),
      background: {
        service_worker: "background.js",
        type: "module",
      },
      minimum_chrome_version: "116",
    };
  }

  return {
    ...base,
    background: {
      scripts: ["background.js"],
      type: "module",
    },
    browser_specific_settings: {
      gecko: {
        id: FIREFOX_ADDON_ID,
        strict_min_version: "128.0",
        data_collection_permissions: {
          required: ["none"],
        },
      },
    },
  };
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function assertNoForbiddenContent(files) {
  const forbidden =
    /\b(eval\(|new Function|chrome\.cookies|browser\.cookies|<all_urls>|AIza[0-9A-Za-z_-]{35}|ghp_[0-9A-Za-z]{36}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----)/u;
  for (const { name, data } of files) {
    const text = data.toString("utf8");
    if (forbidden.test(text)) {
      throw new Error(`Forbidden pattern or secret detected in extension file: ${name}`);
    }
  }
}

export function buildProductionBrowserExtensions(outputRoot = OUTPUT_ROOT) {
  const version = packageVersion();
  rmSync(outputRoot, { recursive: true, force: true });
  mkdirSync(outputRoot, { recursive: true });

  const checksums = [];
  const packageEntries = [];

  for (const target of ["chromium", "firefox"]) {
    const dir = join(outputRoot, target);
    mkdirSync(dir, { recursive: true });
    for (const file of PROD_FILES) {
      cpSync(join(SOURCE_DIR, file), join(dir, file));
    }
    const manifest = buildManifest(target, version);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

    const files = readPackageDirectory(dir);
    assertNoForbiddenContent(files);
    const storeKind = target === "chromium" ? "chrome" : "firefox";
    const { archive } = storePackage(files, storeKind);
    const zipName = `ssh-mcp-pro-browser-${target}-${version}.zip`;
    writeFileSync(join(outputRoot, zipName), archive);
    const digest = sha256Hex(archive);
    checksums.push(`${digest}  ${zipName}`);
    packageEntries.push([
      target,
      {
        dir,
        zip: join(outputRoot, zipName),
        bytes: archive.length,
        sha256: digest,
        permissions: manifest.permissions,
      },
    ]);
  }

  writeFileSync(join(outputRoot, "SHA256SUMS.txt"), checksums.join("\n") + "\n", "utf8");
  return { version, packages: Object.fromEntries(packageEntries) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildProductionBrowserExtensions();
  console.log(JSON.stringify(result, null, 2));
}
