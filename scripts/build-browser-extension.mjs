#!/usr/bin/env node
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  readdirSync,
} from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const engines = new Set(["chromium", "firefox"]);
const sourceNames = ["consent.html", "consent.css", "consent-panel.js", "preview-entry.js"];
const compiledNames = ["browser-origins.js", "browser-read-session.js", "browser-consent.js"];

export function previewFiles() {
  return [...sourceNames, ...compiledNames];
}

export function makePreviewManifest(engine, version) {
  if (!engines.has(engine)) throw new Error("Unsupported browser engine");
  if (
    typeof version !== "string" ||
    !/^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/u.test(version) ||
    version === "0.0.0" ||
    version.split(".").some((part) => Number(part) > 65535)
  ) {
    throw new Error("Invalid browser extension version");
  }
  return {
    manifest_version: 3,
    name: "SSH MCP Pro Browser Sharing Preview",
    version,
    description: "Local interface preview. No browser access or agent pairing.",
    incognito: "not_allowed",
    action: { default_popup: "consent.html", default_title: "Browser sharing preview" },
    content_security_policy: {
      extension_pages:
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; connect-src 'none'; base-uri 'none'",
    },
    ...(engine === "firefox"
      ? {
          browser_specific_settings: {
            gecko: {
              id: "browser-sharing-preview@ssh-mcp-pro",
              data_collection_permissions: { required: ["none"] },
            },
          },
        }
      : {}),
  };
}

// This is a synchronous, local build of a fixed list of repository-owned
// assets. Reject links and unexpected output entries before replacing files.
function requireDirectory(stat) {
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Expected an ordinary build directory");
  }
}

function validateOutput() {
  const allowed = new Set([...previewFiles(), "manifest.json"]);
  for (const entry of readdirSync(".", { withFileTypes: true })) {
    if (!allowed.has(entry.name) || !entry.isFile() || entry.isSymbolicLink()) {
      throw new Error("Unexpected preview output entry");
    }
  }
  // Check link counts for every fixed destination before writing any asset.
  const existing = [
    lstatSync("consent.html", { throwIfNoEntry: false }),
    lstatSync("consent.css", { throwIfNoEntry: false }),
    lstatSync("consent-panel.js", { throwIfNoEntry: false }),
    lstatSync("preview-entry.js", { throwIfNoEntry: false }),
    lstatSync("browser-origins.js", { throwIfNoEntry: false }),
    lstatSync("browser-read-session.js", { throwIfNoEntry: false }),
    lstatSync("browser-consent.js", { throwIfNoEntry: false }),
    lstatSync("manifest.json", { throwIfNoEntry: false }),
  ];
  for (const stat of existing) {
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) {
      throw new Error("Unsafe preview output file");
    }
  }
}

function writeAssets(assets, manifest) {
  validateOutput();
  // The static entrypoint is copied byte-for-byte, not interpreted as HTML.
  copyFileSync("../../../apps/browser-extension/consent.html", "consent.html");
  writeFileSync("consent.css", assets.css);
  writeFileSync("consent-panel.js", assets.panel);
  writeFileSync("preview-entry.js", assets.entry);
  writeFileSync("browser-origins.js", assets.origins);
  writeFileSync("browser-read-session.js", assets.session);
  writeFileSync("browser-consent.js", assets.consent);
  writeFileSync("manifest.json", JSON.stringify(manifest, null, 2) + "\n", "utf8");
}

function writePreview() {
  // Fixed relative paths below are resolved only from this repository root.
  // Restore cwd even on error, and never change cwd when imported by tests.
  const previous = process.cwd();
  try {
    process.chdir(root);
    const { version } = JSON.parse(readFileSync("package.json", "utf8"));
    const assets = {
      css: readFileSync("apps/browser-extension/consent.css"),
      panel: readFileSync("apps/browser-extension/consent-panel.js"),
      entry: readFileSync("apps/browser-extension/preview-entry.js"),
      origins: readFileSync("dist/remote/browser-origins.js"),
      session: readFileSync("dist/remote/browser-read-session.js"),
      consent: readFileSync("dist/remote/browser-consent.js"),
    };
    mkdirSync("artifacts", { recursive: true });
    requireDirectory(lstatSync("artifacts"));
    mkdirSync("artifacts/browser-extension-preview", { recursive: true });
    requireDirectory(lstatSync("artifacts/browser-extension-preview"));
    process.chdir("artifacts/browser-extension-preview");
    mkdirSync("chromium", { recursive: true });
    requireDirectory(lstatSync("chromium"));
    mkdirSync("firefox", { recursive: true });
    requireDirectory(lstatSync("firefox"));
    const output = process.cwd();
    process.chdir("chromium");
    writeAssets(assets, makePreviewManifest("chromium", version));
    console.log("Local preview: " + process.cwd());
    process.chdir(output);
    process.chdir("firefox");
    writeAssets(assets, makePreviewManifest("firefox", version));
    console.log("Local preview: " + process.cwd());
  } finally {
    process.chdir(previous);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error("Preview build accepts no arguments");
  writePreview();
}
