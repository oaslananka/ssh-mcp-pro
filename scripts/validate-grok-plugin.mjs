#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = "apps/grok/plugin";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const plugin = JSON.parse(readFileSync(join(root, "plugin.json"), "utf8"));
const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
const mcpAlias = JSON.parse(readFileSync(join(root, "mcp.json"), "utf8"));
const endpoint = "https://ssh-mcp-pro.oaslananka.dev/mcp";

function fail(message) {
  throw new Error(`Grok plugin: ${message}`);
}

if (plugin.name !== pkg.name) fail("name must match package.json.");
if (plugin.version !== pkg.version) fail("version must match package.json.");
if (plugin.license !== pkg.license) fail("license must match package.json.");
if (plugin.logo !== "assets/logo.png" || !existsSync(join(root, plugin.logo))) {
  fail("logo must reference assets/logo.png.");
}
if (plugin.mcpServers !== "./.mcp.json") fail("mcpServers must point at ./.mcp.json.");
if (!existsSync(join(root, "README.md"))) fail("README.md is required.");
if (!existsSync(join(root, "skills/device-status/SKILL.md"))) {
  fail("skills/device-status/SKILL.md is required.");
}
const server = mcp.mcpServers?.["ssh-mcp-pro"];
if (server?.url !== endpoint || Object.keys(mcp.mcpServers).length !== 1) {
  fail("must declare one hosted MCP server without credentials.");
}
if (JSON.stringify(mcp) !== JSON.stringify(mcpAlias)) {
  fail(".mcp.json and mcp.json must stay identical.");
}

console.log(
  "validate-grok-plugin: package metadata is consistent. Marketplace review is separate.",
);
