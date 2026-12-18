#!/usr/bin/env node
import { isDeepStrictEqual } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { validateAppReadiness } from "./lib/validate-app-readiness.mjs";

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
// The directory manages the listing logo independently from the hosted package.
if (
  "icon" in hosted ||
  existsSync("apps/claude/plugin/.claude-plugin/icon.png") ||
  existsSync("apps/claude/plugin/icon.png")
) {
  throw new Error("Keep the listing logo outside the hosted Claude package.");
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

console.log(
  "validate-claude-connector: hosted and local metadata validated. Live OAuth requires a separate check.",
);
