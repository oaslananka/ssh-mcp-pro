#!/usr/bin/env node
import { isDeepStrictEqual } from "node:util";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { extname, join } from "node:path";
import { validateAppReadiness } from "./lib/validate-app-readiness.mjs";

const CLAUDE_PLUGIN_LIMITS = {
  maxFiles: 512,
  maxFileBytes: 5 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  softTextFileBytes: 256 * 1024,
};
const OS_JUNK_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini", ".Spotlight-V100"]);
const MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
]);

function inspectPluginFile(fullPath) {
  const flags =
    constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  const fd = openSync(fullPath, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Claude plugin entry must be a regular file: ${fullPath}`);
    }
    const header = Buffer.alloc(64);
    const bytesRead = readSync(fd, header, 0, 64, 0);
    return { size: stat.size, head: header.subarray(0, bytesRead).toString("utf8") };
  } finally {
    closeSync(fd);
  }
}

function checkClaudePluginTree(rootDir) {
  const stack = [rootDir];
  let fileCount = 0;
  let totalBytes = 0;
  const warnings = [];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (OS_JUNK_NAMES.has(entry.name)) {
        throw new Error(
          `Remove OS metadata file from Claude plugin tree: ${join(dir, entry.name)}`,
        );
      }
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Claude plugin directory must not contain symlinks: ${fullPath}`);
      }
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      const { size, head } = inspectPluginFile(fullPath);
      fileCount += 1;
      totalBytes += size;
      if (size > CLAUDE_PLUGIN_LIMITS.maxFileBytes) {
        throw new Error(`Claude plugin file exceeds 5 MiB limit: ${fullPath}`);
      }
      if (head.startsWith("version https://git-lfs.github.com/spec/v1")) {
        throw new Error(`Claude plugin file must not be a Git LFS pointer: ${fullPath}`);
      }
      if (
        size >= CLAUDE_PLUGIN_LIMITS.softTextFileBytes &&
        !MEDIA_EXTENSIONS.has(extname(entry.name).toLowerCase())
      ) {
        warnings.push(`${fullPath} is ${size} bytes (recommended < 256 KiB for non-media files)`);
      }
    }
  }
  if (
    fileCount > CLAUDE_PLUGIN_LIMITS.maxFiles ||
    totalBytes > CLAUDE_PLUGIN_LIMITS.maxTotalBytes
  ) {
    throw new Error(
      `Claude plugin exceeds directory limits (${fileCount} files, ${totalBytes} bytes).`,
    );
  }
  return { fileCount, totalBytes, warnings };
}

validateAppReadiness({
  file: "apps/claude/connector-readiness.json",
  displayName: "Claude",
  profile: "claude",
  kind: "connector",
});

if (!existsSync("apps/claude/claude-plugin.json")) {
  throw new Error("apps/claude/claude-plugin.json must exist for Claude Plugin packaging.");
}

const plugin = JSON.parse(readFileSync("apps/claude/claude-plugin.json", "utf8"));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));

const hosted = JSON.parse(readFileSync("apps/claude/plugin/.claude-plugin/plugin.json", "utf8"));
const hostedIconPath = "apps/claude/plugin/.claude-plugin/icon.png";
if (hosted.icon !== "./.claude-plugin/icon.png" || !existsSync(hostedIconPath)) {
  throw new Error(
    "Hosted Claude plugin must ship a square listing icon at .claude-plugin/icon.png.",
  );
}
const hostedIcon = readFileSync(hostedIconPath);
if (
  hostedIcon.length < 24 ||
  hostedIcon[0] !== 0x89 ||
  hostedIcon.subarray(1, 4).toString("ascii") !== "PNG"
) {
  throw new Error("Hosted Claude plugin icon must be a PNG file.");
}
const hostedIconWidth = hostedIcon.readUInt32BE(16);
const hostedIconHeight = hostedIcon.readUInt32BE(20);
if (hostedIconWidth !== hostedIconHeight || hostedIconWidth < 512 || hostedIconWidth > 2048) {
  throw new Error("Hosted Claude plugin icon must be a square PNG between 512 and 2048 pixels.");
}
if (hostedIcon.length > 2 * 1024 * 1024) {
  throw new Error("Hosted Claude plugin icon must be 2 MiB or smaller.");
}
const remote = JSON.parse(readFileSync("apps/claude/plugin/.mcp.json", "utf8"));
const readiness = JSON.parse(readFileSync("apps/claude/connector-readiness.json", "utf8"));
const endpoint = "https://ssh-mcp-pro.oaslananka.dev/mcp";
if (hosted.name !== pkg.name || hosted.version !== pkg.version || hosted.license !== pkg.license) {
  throw new Error("Hosted Claude plugin identity, version and license must match package.json.");
}
if (
  readiness.submission?.publicHttpsMcpEndpoint !== endpoint ||
  !isDeepStrictEqual(remote, { mcpServers: { "ssh-mcp-pro": { type: "http", url: endpoint } } })
) {
  throw new Error("Claude requires one hosted MCP endpoint without embedded credentials.");
}
const readme = readFileSync("apps/claude/plugin/README.md", "utf8");
if (
  readme.trim().split(/\s+/u).length < 40 ||
  !existsSync("apps/claude/plugin/skills/device-status/SKILL.md")
) {
  throw new Error("Include the hosted device-status skill and a README of at least 40 words.");
}

if (plugin.name !== pkg.name) {
  throw new Error(
    `claude-plugin.json name '${plugin.name}' must match package.json name '${pkg.name}'.`,
  );
}
if (plugin.version !== pkg.version) {
  throw new Error(
    `claude-plugin.json version '${plugin.version}' must match package.json version '${pkg.version}'.`,
  );
}

const knownSkills = new Set(["skills/ssh-inspect/SKILL.md", "skills/ssh-plan-mutation/SKILL.md"]);

for (const skill of plugin.skills ?? []) {
  if (!knownSkills.has(skill.path)) {
    throw new Error(`Referenced skill file '${skill.path}' is not in known skills.`);
  }
}

if (
  !existsSync("apps/claude/skills/ssh-inspect/SKILL.md") ||
  !existsSync("apps/claude/skills/ssh-plan-mutation/SKILL.md")
) {
  throw new Error("Required Claude skill markdown files do not exist.");
}

const tree = checkClaudePluginTree("apps/claude/plugin");
for (const warning of tree.warnings) {
  console.warn(`validate-claude-connector warning: ${warning}`);
}
console.log(
  `validate-claude-connector: hosted and local metadata validated (${tree.fileCount} files, ${tree.totalBytes} bytes). Live OAuth requires a separate check.`,
);
