#!/usr/bin/env node
import { createHash, createPublicKey } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, lstatSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const engines = ["chromium", "firefox"];
const sourceFiles = ["status.html", "status.css", "status-popup.js", "status-background.js"];
const fixedDevelopmentId = "ciodlhkncoinpofkfloaehecnmghglgj";
const firefoxId = "browser-control@ssh-mcp-pro";

export function statusExtensionId(publicKeyBase64) {
  if (
    typeof publicKeyBase64 !== "string" ||
    publicKeyBase64.length < 200 ||
    publicKeyBase64.length > 1024 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(publicKeyBase64)
  )
    throw new Error("Invalid public development key");
  const der = Buffer.from(publicKeyBase64, "base64");
  if (createPublicKey({ key: der, type: "spki", format: "der" }).asymmetricKeyType !== "rsa") {
    throw new Error("Expected a public RSA key");
  }
  const hex = createHash("sha256").update(der).digest("hex").slice(0, 32);
  return [...hex].map((part) => String.fromCharCode(97 + Number.parseInt(part, 16))).join("");
}

export function makeStatusManifest(engine, version, publicKeyBase64) {
  if (!engines.includes(engine)) throw new Error("Unsupported browser");
  if (
    typeof version !== "string" ||
    !/^(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})$/u.test(version) ||
    version === "0.0.0" ||
    version.split(".").some((part) => Number(part) > 65535)
  )
    throw new Error("Invalid version");
  if (statusExtensionId(publicKeyBase64) !== fixedDevelopmentId) {
    throw new Error("Development extension identity mismatch");
  }
  return {
    manifest_version: 3,
    name: "SSH MCP Pro — Local Connection Test",
    version,
    description: "Local agent connectivity only. Browser sharing and page access disabled.",
    incognito: "not_allowed",
    permissions: ["nativeMessaging"],
    action: { default_popup: "status.html", default_title: "Check local agent" },
    background:
      engine === "chromium"
        ? { service_worker: "status-background.js" }
        : { scripts: ["status-background.js"] },
    content_security_policy: {
      extension_pages:
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; connect-src 'none'; base-uri 'none'",
    },
    ...(engine === "chromium"
      ? { key: publicKeyBase64 }
      : {
          browser_specific_settings: {
            gecko: {
              id: firefoxId,
              data_collection_permissions: { required: ["none"] },
            },
          },
        }),
  };
}

function requireOrdinaryDirectory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Unsafe status build directory");
}

function verifyBuildDirectory(path) {
  requireOrdinaryDirectory(path);
  const allowed = new Set([...sourceFiles, "manifest.json"]);
  for (const item of readdirSync(path, { withFileTypes: true })) {
    if (!allowed.has(item.name) || !item.isFile() || item.isSymbolicLink()) {
      throw new Error("Unexpected status build output");
    }
    const stat = lstatSync(resolve(path, item.name));
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe existing status output");
  }
}

function buildStatus() {
  const previous = process.cwd();
  try {
    process.chdir(root);
    const version = JSON.parse(readFileSync("package.json", "utf8")).version;
    const key = readFileSync("apps/browser-extension/status-public-key.txt", "utf8").trim();
    const files = sourceFiles.map((name) =>
      readFileSync(resolve("apps/browser-extension", name), "utf8"),
    );
    mkdirSync("artifacts", { recursive: true });
    requireOrdinaryDirectory("artifacts");
    mkdirSync("artifacts/browser-extension-status", { recursive: true });
    requireOrdinaryDirectory("artifacts/browser-extension-status");
    process.chdir("artifacts/browser-extension-status");
    for (const engine of engines) {
      mkdirSync(engine, { recursive: true });
      verifyBuildDirectory(engine);
      const base = process.cwd();
      process.chdir(engine);
      for (const [index, filename] of sourceFiles.entries()) {
        writeFileSync(filename, files[index], "utf8");
      }
      writeFileSync(
        "manifest.json",
        JSON.stringify(makeStatusManifest(engine, version, key), null, 2) + "\n",
      );
      process.chdir(base);
    }
  } finally {
    process.chdir(previous);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error("No build arguments supported");
  buildStatus();
}
