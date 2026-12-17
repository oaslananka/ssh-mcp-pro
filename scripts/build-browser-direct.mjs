import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { storePackage, readPackageDirectory } from "./lib/browser-store.mjs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const origin = "https://ssh-mcp-pro.oaslananka.dev";
export function directManifest(target) {
  const firefox = target === "firefox";
  return {
    manifest_version: 3,
    name: "SSH MCP Pro · Browser",
    version,
    description:
      "Pair this browser with SSH MCP Pro and use separate agent tabs on approved sites.",
    permissions: ["activeTab", "scripting", "storage", "alarms"],
    optional_host_permissions: ["https://*/*"],
    host_permissions: [origin + "/*"],
    content_scripts: [{ matches: [origin + "/dashboard*"], js: ["pair.js"] }],
    incognito: "not_allowed",
    icons: { 16: "icons/icon-16.png", 48: "icons/icon-48.png", 128: "icons/icon-128.png" },
    action: { default_title: "SSH MCP Pro · Browser", default_popup: "popup.html" },
    content_security_policy: {
      extension_pages:
        "script-src 'self'; object-src 'none'; connect-src wss://ssh-mcp-pro.oaslananka.dev; base-uri 'none'",
    },
    ...(firefox
      ? {
          background: { scripts: ["background.js"], type: "module" },
          browser_specific_settings: {
            gecko: {
              id: "browser-direct@ssh-mcp-pro",
              strict_min_version: "153.0",
              data_collection_permissions: {
                required: ["browsingActivity", "websiteContent", "websiteActivity"],
              },
            },
          },
        }
      : {
          background: { service_worker: "background.js", type: "module" },
          minimum_chrome_version: "137",
        }),
  };
}
const project = (path) => fileURLToPath(new URL("../" + path, import.meta.url));
export function directFiles() {
  const source = readFileSync(project("src/remote/browser-origins.ts"), "utf8");
  return [
    ...readPackageDirectory(project("apps/browser-direct")),
    { name: "origins.js", data: Buffer.from(stripTypeScriptTypes(source)) },
    {
      name: "page-bridge.js",
      data: readFileSync(project("apps/browser-extension/prod/page-bridge.js")),
    },
    ...readPackageDirectory(project("apps/browser-extension/icons")).map((file) => ({
      ...file,
      name: "icons/" + file.name,
    })),
  ];
}
export function buildDirectBrowser() {
  const files = directFiles();
  mkdirSync("artifacts/browser-direct", { recursive: true });
  for (const target of ["chromium", "firefox"]) {
    const manifest = {
      name: "manifest.json",
      data: Buffer.from(JSON.stringify(directManifest(target), null, 2) + "\n"),
    };
    const { archive } = storePackage(
      [...files, manifest],
      target === "chromium" ? "chrome" : "firefox",
    );
    if (target === "chromium")
      writeFileSync("artifacts/browser-direct/ssh-mcp-pro-direct-chromium.zip", archive);
    else writeFileSync("artifacts/browser-direct/ssh-mcp-pro-direct-firefox.zip", archive);
  }
}
if (import.meta.main) buildDirectBrowser();
