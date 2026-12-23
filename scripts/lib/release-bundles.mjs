/**
 * Release bundles: the ready-to-upload ZIP packages attached to every GitHub
 * release. Each archive is deterministic, so the same source gives the same bytes.
 *
 * Install-from-ZIP packages (extract, then load):
 *   chrome-extension   unpacked Chromium extension, pinned ID (manifest `key`)
 *   firefox-extension  Firefox extension (temporary load, or signed by Mozilla)
 * Store and portal packages (upload the ZIP as it is):
 *   chrome-web-store   Chrome Web Store package (no `key`, the store assigns the ID)
 *   chatgpt-plugin     OpenAI platform portal plugin package
 *   claude-plugin      Claude "Upload plugin" ZIP and directory submission folder
 *   antigravity-plugin Antigravity plugin folder
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { createZip, readPackageDirectory } from "./browser-store.mjs";

export const BUNDLE_KINDS = [
  "chrome-extension",
  "chrome-web-store",
  "firefox-extension",
  "chatgpt-plugin",
  "claude-plugin",
  "antigravity-plugin",
];

export function bundleNames(version) {
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error("Invalid release version");
  return BUNDLE_KINDS.map((kind) => `ssh-mcp-pro-${kind}-${version}.zip`);
}

export function bundleChecksumName(version) {
  return `ssh-mcp-pro-bundles-${version}.sha256`;
}

/** Minimal ZIP reader, enough to verify the archives this module writes. */
export function readZip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("Not a ZIP archive");
  const count = buffer.readUInt16LE(end + 10);
  let cursor = buffer.readUInt32LE(end + 16);
  const files = new Map();
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error("Corrupt ZIP directory");
    const method = buffer.readUInt16LE(cursor + 10);
    const size = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const offset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    const dataStart =
      offset + 30 + buffer.readUInt16LE(offset + 26) + buffer.readUInt16LE(offset + 28);
    const raw = buffer.subarray(dataStart, dataStart + size);
    files.set(name, method === 8 ? inflateRawSync(raw) : raw);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function json(files, name) {
  const file = files.get(name);
  if (!file) throw new Error(`missing ${name}`);
  return JSON.parse(file.toString("utf8"));
}

function requireFiles(files, names) {
  for (const name of names) if (!files.has(name)) throw new Error(`missing ${name}`);
}

const STRAY_ENTRY = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|__MACOSX)(\/|$)|\.\.|^\//u;

function extensionChecks(kind, files, manifest) {
  requireFiles(files, ["background.js", "popup.html", "icons/icon-128.png"]);
  if (manifest.manifest_version !== 3) throw new Error("extension must be Manifest V3");
  const pinned = typeof manifest.key === "string";
  if (kind === "chrome-extension" && !pinned)
    throw new Error("unpacked Chrome build must pin its ID");
  if (kind === "chrome-web-store" && pinned) throw new Error("store build must not contain `key`");
  if (kind === "firefox-extension" && !manifest.browser_specific_settings?.gecko?.id) {
    throw new Error("Firefox build needs an add-on ID");
  }
}

const KIND_CHECKS = new Map(
  Object.entries({
    "chrome-extension": extensionChecks,
    "chrome-web-store": extensionChecks,
    "firefox-extension": extensionChecks,
    "chatgpt-plugin": (_kind, files, manifest) => {
      requireFiles(files, ["plugin.json", "mcp.json", "assets/icon-512.png"]);
      if (manifest.name !== "ssh-mcp-pro") throw new Error("unexpected plugin name");
    },
    "claude-plugin": (_kind, files) => {
      requireFiles(files, [".mcp.json", "README.md"]);
      const names = [...files.keys()];
      if (names.some((name) => name.startsWith("bin/"))) {
        throw new Error("claude.ai rejects a top-level bin/");
      }
      if (!names.some((name) => /^skills\/[^/]+\/SKILL\.md$/u.test(name))) {
        throw new Error("missing skills");
      }
      if (names.some((name) => /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf)$/iu.test(name))) {
        throw new Error("hosted Claude plugin must stay text-only for directory updates");
      }
    },
    "antigravity-plugin": (_kind, files) => {
      requireFiles(files, ["mcp_config.json", "assets/logo.png", "README.md"]);
    },
  }),
);

const MANIFEST_FILE = new Map(
  Object.entries({
    "claude-plugin": ".claude-plugin/plugin.json",
    "chatgpt-plugin": "plugin.json",
    "antigravity-plugin": "plugin.json",
  }),
);

/** Throws a descriptive error when an archive would not be accepted as packaged. */
export function verifyBundle(kind, buffer, version) {
  const check = KIND_CHECKS.get(kind);
  if (!check) throw new Error(`unknown bundle kind ${kind}`);
  const files = readZip(buffer);
  const names = [...files.keys()];
  const stray = names.filter((name) => STRAY_ENTRY.test(name));
  if (stray.length) throw new Error(`unexpected files: ${stray.join(", ")}`);
  const manifestName = MANIFEST_FILE.get(kind) ?? "manifest.json";
  const manifest = json(files, manifestName);
  if (manifest.version !== version) {
    throw new Error(`${manifestName} version ${manifest.version} != ${version}`);
  }
  check(kind, files, manifest);
  return names.length;
}

function folderArchive(root, folder) {
  return createZip(readPackageDirectory(join(root, folder)));
}

export function buildReleaseBundles({ root, outDir, version }) {
  execFileSync(
    process.execPath,
    [join(root, "scripts/build-browser-extension-prod.mjs"), "--with-direct"],
    {
      cwd: root,
      stdio: "inherit",
    },
  );
  const extensions = join(root, "artifacts", "browser-extension");
  const archives = {
    "chrome-extension": folderArchive(extensions, "chromium"),
    "chrome-web-store": readFileSync(join(extensions, "ssh-mcp-pro-browser-chromium.zip")),
    "firefox-extension": readFileSync(join(extensions, "ssh-mcp-pro-browser-firefox.zip")),
    "chatgpt-plugin": folderArchive(root, "apps/chatgpt/plugin"),
    "claude-plugin": folderArchive(root, "apps/claude/plugin"),
    "antigravity-plugin": folderArchive(root, "apps/antigravity/plugin"),
  };
  mkdirSync(outDir, { recursive: true });
  const lines = [];
  for (const [index, kind] of BUNDLE_KINDS.entries()) {
    const name = bundleNames(version)[index];
    const archive = archives[kind];
    verifyBundle(kind, archive, version);
    writeFileSync(join(outDir, name), archive);
    lines.push(`${createHash("sha256").update(archive).digest("hex")}  ${name}`);
  }
  writeFileSync(join(outDir, bundleChecksumName(version)), lines.join("\n") + "\n");
  return bundleNames(version);
}
