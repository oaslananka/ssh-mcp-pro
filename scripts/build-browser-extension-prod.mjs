#!/usr/bin/env node
/**
 * Deterministic production MV3 browser extension packager for Chromium
 * (Chrome, Chromium, Microsoft Edge) and Mozilla Firefox.
 *
 * Outputs inside artifacts/browser-extension/:
 *   chromium/
 *   firefox/
 *   ssh-mcp-pro-browser-chromium.zip
 *   ssh-mcp-pro-browser-firefox.zip
 *   SHA256SUMS.txt
 */
import { directManifest } from "./build-browser-direct.mjs";
import { stripTypeScriptTypes } from "node:module";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readPackageDirectory, storePackage } from "./lib/browser-store.mjs";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIR = join(PROJECT_ROOT, "apps", "browser-extension", "prod");
const ICON_SOURCE_DIR = join(PROJECT_ROOT, "apps", "browser-extension", "icons");
const OUTPUT_ROOT = join(PROJECT_ROOT, "artifacts", "browser-extension");
const FIREFOX_ADDON_ID = "browser-control@ssh-mcp-pro";
const PROD_FILES = [
  "background.js",
  "monitor.html",
  "monitor.js",
  "monitor-command.js",
  "monitor.css",
  "activity.js",
  "page-bridge.js",
  "popup.css",
  "popup.html",
  "popup.js",
  "session-core.js",
];
const ICON_FILES = [16, 32, 48, 96, 128].map((size) => `icon-${size}.png`);

function packageVersion() {
  const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, "package.json"), "utf8"));
  if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+/u.test(pkg.version)) {
    throw new Error("Invalid package.json version");
  }
  return pkg.version;
}

function devPublicKey() {
  return readFileSync(
    join(PROJECT_ROOT, "apps", "browser-extension", "status-public-key.txt"),
    "utf8",
  ).trim();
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
    incognito: "not_allowed",
    options_ui: { page: "monitor.html", open_in_tab: true },
    icons: {
      16: "icons/icon-16.png",
      32: "icons/icon-32.png",
      48: "icons/icon-48.png",
      96: "icons/icon-96.png",
      128: "icons/icon-128.png",
    },
    action: {
      default_title: "SSH MCP Pro Browser Sharing",
      default_popup: "popup.html",
      default_icon: {
        16: "icons/icon-16.png",
        32: "icons/icon-32.png",
      },
    },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none';",
    },
  };

  if (target === "chromium") {
    return {
      ...base,
      permissions: [...base.permissions, "sidePanel"],
      side_panel: { default_path: "monitor.html" },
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
    sidebar_action: {
      default_panel: "monitor.html",
      default_title: "SSH MCP Pro",
      open_at_install: false,
    },
    background: {
      scripts: ["background.js"],
      type: "module",
    },
    browser_specific_settings: {
      gecko: {
        id: FIREFOX_ADDON_ID,
        strict_min_version: "140.0",
        data_collection_permissions: {
          required: ["browsingActivity", "websiteContent", "websiteActivity"],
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
    if (name.toLowerCase().endsWith(".png")) continue;
    const text = data.toString("utf8");
    if (forbidden.test(text)) {
      throw new Error(`Forbidden pattern or secret detected in extension file: ${name}`);
    }
  }
}

function includeAgentTabs(manifest, target) {
  const direct = directManifest(target);
  manifest.description =
    "Use dedicated AI tabs on sites you approve, or share one selected tab through your local SSH MCP Pro agent.";
  manifest.permissions = [...new Set([...manifest.permissions, ...direct.permissions])];
  manifest.host_permissions = direct.host_permissions;
  manifest.optional_host_permissions = direct.optional_host_permissions;
  manifest.content_security_policy = direct.content_security_policy;
  manifest.content_scripts = [
    { matches: direct.content_scripts[0].matches, js: ["direct/pair.js"] },
  ];
  if (target === "chromium") manifest.minimum_chrome_version = direct.minimum_chrome_version;
  else
    manifest.browser_specific_settings.gecko.strict_min_version =
      direct.browser_specific_settings.gecko.strict_min_version;
  cpSync(join(PROJECT_ROOT, "apps/browser-direct"), "direct", { recursive: true });
  cpSync("page-bridge.js", "direct/page-bridge.js");
  cpSync("icons", "direct/icons", { recursive: true });
  const source = readFileSync(join(PROJECT_ROOT, "src/remote/browser-origins.ts"), "utf8");
  writeFileSync("direct/origins.js", stripTypeScriptTypes(source));
  writeFileSync(
    "background.js",
    'import "./direct/background.js";\n' + readFileSync("background.js", "utf8"),
  );
  const native = readFileSync("popup.html", "utf8")
    .replace("Local consent · No background access", "Local controls apply only to this tab")
    .replace(
      '<p class="intro">',
      '<a class="btn btn-secondary" href="direct/popup.html">Agent tabs · Connect or manage</a><p class="intro">',
    );
  writeFileSync("popup.html", native);
  const panel = readFileSync("direct/popup.html", "utf8").replace(
    "<main>",
    '<main><a href="../popup.html">Share an existing tab</a>',
  );
  writeFileSync("direct/popup.html", panel);
}
function buildSingleTarget(target, version, outputRoot, withDirect) {
  const isChromium = target === "chromium";
  const previous = process.cwd();
  process.chdir(outputRoot);
  try {
    if (isChromium) mkdirSync("chromium", { recursive: true });
    else mkdirSync("firefox", { recursive: true });
    const dir = join(outputRoot, target);
    for (const file of PROD_FILES) {
      cpSync(join(SOURCE_DIR, file), join(dir, file));
    }
    process.chdir(dir);
    mkdirSync("icons", { recursive: true });
    for (const file of ICON_FILES) {
      cpSync(join(ICON_SOURCE_DIR, file), join("icons", file));
    }
    const manifest = buildManifest(target, version);
    if (withDirect) includeAgentTabs(manifest, target);
    writeFileSync("manifest.json", JSON.stringify(manifest, null, 2) + "\n", "utf8");
    const files = readPackageDirectory(dir);
    assertNoForbiddenContent(files);
    const { archive } = storePackage(files, isChromium ? "chrome" : "firefox");
    process.chdir(outputRoot);
    const zipName = isChromium
      ? "ssh-mcp-pro-browser-chromium.zip"
      : "ssh-mcp-pro-browser-firefox.zip";
    if (isChromium) writeFileSync("ssh-mcp-pro-browser-chromium.zip", archive);
    else writeFileSync("ssh-mcp-pro-browser-firefox.zip", archive);
    const digest = sha256Hex(archive);
    return {
      checksumLine: `${digest}  ${zipName}`,
      entry: {
        dir,
        zip: join(outputRoot, zipName),
        bytes: archive.length,
        sha256: digest,
        permissions: manifest.permissions,
      },
    };
  } finally {
    process.chdir(previous);
  }
}

export function buildProductionBrowserExtensions(outputRoot = OUTPUT_ROOT, withDirect = false) {
  const version = packageVersion();
  const previous = process.cwd();
  try {
    if (outputRoot === OUTPUT_ROOT) {
      process.chdir(PROJECT_ROOT);
      rmSync("artifacts/browser-extension", { recursive: true, force: true });
      mkdirSync("artifacts/browser-extension", { recursive: true });
    } else {
      rmSync(join(outputRoot, "chromium"), { recursive: true, force: true });
      rmSync(join(outputRoot, "firefox"), { recursive: true, force: true });
    }
    const chromium = buildSingleTarget("chromium", version, outputRoot, withDirect);
    const firefox = buildSingleTarget("firefox", version, outputRoot, withDirect);
    process.chdir(outputRoot);
    writeFileSync("SHA256SUMS.txt", `${chromium.checksumLine}\n${firefox.checksumLine}\n`, "utf8");
    return {
      version,
      packages: { chromium: chromium.entry, firefox: firefox.entry },
    };
  } finally {
    process.chdir(previous);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildProductionBrowserExtensions(
    OUTPUT_ROOT,
    process.argv.includes("--with-direct"),
  );
  console.log(JSON.stringify(result, null, 2));
}
