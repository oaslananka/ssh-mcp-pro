#!/usr/bin/env node
/**
 * Validates the Antigravity plugin in apps/antigravity/plugin against the
 * documented plugin contract (https://antigravity.google/docs/build-plugins).
 * Offline rules always run; the official `agy plugin validate --strict` also
 * runs when the Antigravity CLI is installed (or is required with --require-agy).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveExecutableOnPath } from "./lib/resolve-executable.mjs";

const root = "apps/antigravity/plugin";
const endpoint = "https://ssh-mcp-pro.oaslananka.dev/mcp";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const plugin = JSON.parse(readFileSync(join(root, "plugin.json"), "utf8"));
const mcp = JSON.parse(readFileSync(join(root, "mcp_config.json"), "utf8"));

function fail(message) {
  throw new Error(`Antigravity plugin: ${message}`);
}

const allowedKeys = new Set([
  "$schema",
  "name",
  "displayName",
  "description",
  "version",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "skills",
  "disabled",
  "extensions",
]);
for (const key of Object.keys(plugin)) {
  if (!allowedKeys.has(key)) fail(`unknown top-level plugin.json key '${key}'.`);
}
if (!(plugin.name ?? "").split("-").every((part) => /^[a-z0-9]+$/u.test(part)))
  fail("name must be kebab-case.");
if (plugin.name !== pkg.name) fail("name must match package.json.");
if (plugin.version !== pkg.version) fail("version must match package.json.");
if (plugin.license !== pkg.license) fail("license must match package.json.");
if (!plugin.displayName || /\b(plugin|mcp)\s*$/iu.test(plugin.displayName)) {
  fail("displayName is required and must not end in 'Plugin' or 'MCP'.");
}
if (/^(antigravity|gemini|claude|cursor)\b/iu.test(plugin.displayName + " " + plugin.name)) {
  fail("name/displayName must not start with another product brand.");
}
const description = plugin.description ?? "";
if (description.length < 120 || description.length > 160) {
  fail(`description must be 120-160 characters (is ${description.length}).`);
}
if (
  !Array.isArray(plugin.suggestedPrompts) ||
  plugin.suggestedPrompts.length === 0 ||
  plugin.suggestedPrompts.length > 3 ||
  plugin.suggestedPrompts.some((prompt) => typeof prompt !== "string" || !prompt.trim())
) {
  fail("suggestedPrompts must hold 1-3 non-empty strings.");
}
const authorUrl = typeof plugin.author === "object" ? plugin.author?.url : undefined;
if (!plugin.author || (authorUrl !== undefined && !authorUrl.startsWith("https://"))) {
  fail("author is required and author.url must be https.");
}
if (!String(plugin.homepage ?? "").startsWith("https://")) fail("homepage must be an https URL.");
if (!String(plugin.repository ?? "").startsWith("https://"))
  fail("repository must be an https URL.");
if (!/\.(svg|png|jpe?g|webp)$/iu.test(plugin.logo ?? "") || !existsSync(join(root, plugin.logo))) {
  fail("logo must reference a bundled svg/png/jpg/webp file.");
}
if (!Array.isArray(plugin.keywords) || plugin.keywords.some((k) => k !== k.toLowerCase())) {
  fail("keywords must be lowercase.");
}
if (!existsSync(join(root, "README.md"))) fail("README.md is required for the marketplace view.");

const servers = mcp.mcpServers ?? {};
const names = Object.keys(servers);
if (names.length !== 1) fail("mcp_config.json must declare exactly one MCP server.");
const server = servers[names[0]];
if (server.url !== endpoint) fail("the MCP server must use the public HTTPS endpoint.");
if (server.headers || server.env || server.command || JSON.stringify(server).includes("ecret")) {
  fail("mcp_config.json must not embed credentials; OAuth uses Dynamic Client Registration.");
}

// Skills: every SKILL.md name must equal its folder name.
for (const folder of ["device-status"]) {
  const file = join(root, "skills", folder, "SKILL.md");
  if (!existsSync(file)) fail(`missing ${file}.`);
  const lines = readFileSync(file, "utf8").replaceAll("\r\n", "\n").split("\n");
  const end = lines.indexOf("---", 1);
  const header = lines[0] === "---" && end > 0 ? lines.slice(1, end) : [];
  const field = (key) =>
    header
      .find((line) => line.startsWith(`${key}:`))
      ?.slice(key.length + 1)
      .trim();
  const name = field("name");
  const skillDescription = field("description") ?? "";
  if (name !== folder) fail(`${file} name must equal its folder name.`);
  if (skillDescription.length < 1 || skillDescription.length > 1024) {
    fail(`${file} description must be 1-1024 characters.`);
  }
}

const args = process.argv.slice(2);
const agyPath = resolveExecutableOnPath("agy");
const agy = agyPath
  ? spawnSync(agyPath, ["plugin", "validate", `./${root}`, "--strict"], { encoding: "utf8" })
  : { error: new Error("agy not found"), status: null };
if (agy.error || agy.status === null) {
  if (args.includes("--require-agy"))
    fail("the Antigravity CLI (agy) is required but not installed.");
  console.log(
    "validate-antigravity-plugin: offline rules passed (agy CLI not installed, skipped).",
  );
} else if (agy.status !== 0) {
  fail(`agy plugin validate failed:\n${agy.stdout}${agy.stderr}`);
} else {
  console.log(
    "validate-antigravity-plugin: offline rules and `agy plugin validate --strict` passed.",
  );
}
