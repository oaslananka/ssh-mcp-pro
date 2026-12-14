#!/usr/bin/env node
import { mkdir, readFile, writeFile, lstat, readdir } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const engines = ["chromium", "firefox"];
const sourceNames = ["consent.html", "consent.css", "consent-panel.js", "preview-entry.js"];
const compiledNames = ["browser-origins.js", "browser-read-session.js", "browser-consent.js"];

export function previewFiles() {
  return [...sourceNames, ...compiledNames];
}

export function makePreviewManifest(engine, version) {
  if (!engines.includes(engine)) throw new Error("Unsupported browser engine");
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

async function requireDirectory(path) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Expected an ordinary build directory");
  }
}

async function writePreview() {
  const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const entries = new Map();
  for (const name of sourceNames) {
    entries.set(name, await readFile(join(root, "apps", "browser-extension", name), "utf8"));
  }
  for (const name of compiledNames) {
    entries.set(name, await readFile(join(root, "dist", "remote", name), "utf8"));
  }
  const html = entries.get("consent.html");
  if (!html.includes("</body>") || /<script\b/iu.test(html)) {
    throw new Error("Unexpected preview HTML entrypoint");
  }
  entries.set(
    "consent.html",
    html.replace("</body>", '  <script type="module" src="preview-entry.js"></script>\n  </body>'),
  );

  const artifacts = join(root, "artifacts");
  const output = join(artifacts, "browser-extension-preview");
  for (const dir of [artifacts, output]) {
    await mkdir(dir, { recursive: true });
    await requireDirectory(dir);
  }
  const allowedNames = new Set([...previewFiles(), "manifest.json"]);
  for (const engine of engines) {
    const target = join(output, engine);
    await mkdir(target, { recursive: true });
    await requireDirectory(target);
    for (const name of await readdir(target)) {
      if (!allowedNames.has(name)) throw new Error("Unexpected preview output file: " + name);
      const stat = await lstat(join(target, name));
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        throw new Error("Unsafe preview output file: " + name);
      }
    }
    for (const [name, content] of entries) {
      await writeFile(join(target, name), content, "utf8");
    }
    await writeFile(
      join(target, "manifest.json"),
      JSON.stringify(makePreviewManifest(engine, version), null, 2) + "\n",
      "utf8",
    );
    console.log("Local preview: " + target);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error("Preview build accepts no arguments");
  await writePreview();
}
