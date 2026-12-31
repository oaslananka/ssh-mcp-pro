#!/usr/bin/env node
import { readFileSync, existsSync, statSync } from "node:fs";
import { compareOpenAIInventory, isPlannedAddition } from "./lib/openai-inventory.mjs";
import { validateAppReadiness } from "./lib/validate-app-readiness.mjs";

function readPngDimensions(filePath) {
  const bytes = readFileSync(filePath);
  const sig = bytes.subarray(0, 8);
  const expected = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 24 || !sig.equals(expected)) {
    throw new Error(`${filePath} must be a valid PNG image.`);
  }
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    sizeBytes: statSync(filePath).size,
  };
}

validateAppReadiness({
  file: "apps/chatgpt/app-readiness.json",
  displayName: "ChatGPT",
  profile: "chatgpt",
  kind: "app",
});
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const bundle = JSON.parse(readFileSync("apps/chatgpt/plugin/plugin.json", "utf8"));
const remote = JSON.parse(readFileSync("apps/chatgpt/plugin/mcp.json", "utf8"));
const origin = "https://ssh-mcp-pro.oaslananka.dev";
const endpoint = origin + "/mcp";
const server = remote.mcpServers?.["ssh-mcp-pro"];
// Layer 1: Base Agent Plugins 1.0.0 mcp.schema.json fields (type, url, optional headers).
// Note: raw Agent Plugins 1.0.0 base mcp.schema.json does not define `extensions`;
// OpenAI's ChatGPT extension adds `extensions["com.openai"].auth`, validated strictly below.
const allowedBaseServerFields = new Set(["type", "url", "headers", "extensions"]);
if (
  remote.$schema !== "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json" ||
  !server ||
  Object.keys(server).some((key) => !allowedBaseServerFields.has(key)) ||
  Object.keys(server.extensions ?? {}).some((key) => key !== "com.openai")
) {
  throw new Error(
    "ChatGPT mcp.json must conform to Agent Plugins 1.0.0 base fields plus extensions['com.openai'] only.",
  );
}
// Layer 2: Strict allowlist validation for OpenAI `extensions["com.openai"].auth`.
const auth = server?.extensions?.["com.openai"]?.auth;
const allowedAuthFields = new Set([
  "type",
  "client",
  "defaultScopes",
  "authorizationUrl",
  "tokenUrl",
  "registrationUrl",
  "authorizationServerBase",
  "resource",
  "baseScopes",
  "oidcEnabled",
]);
if (
  auth?.authorizationUrl !== origin + "/oauth/authorize" ||
  auth.tokenUrl !== origin + "/oauth/token" ||
  auth.registrationUrl !== origin + "/oauth/register" ||
  auth.type !== "oauth" ||
  auth.authorizationServerBase !== origin ||
  auth.resource !== endpoint ||
  auth.oidcEnabled !== false ||
  JSON.stringify(auth.baseScopes) !== "[]" ||
  auth.client?.mode !== "dcr" ||
  Object.keys(auth.client).length !== 1 ||
  Object.keys(auth).some((key) => !allowedAuthFields.has(key)) ||
  Object.keys(server.headers ?? {}).length !== 0 ||
  Object.keys(remote.mcpServers).length !== 1
) {
  throw new Error(
    "Expected one public MCP server with explicit HTTPS OAuth/DCR endpoints and no embedded credentials.",
  );
}
const reviewDraft = JSON.parse(readFileSync("apps/chatgpt/review-test-cases.json", "utf8"));
const reviewCases = bundle.extensions?.["com.openai"]?.review?.test_cases;
// The names come from the server source, so a renamed tool fails here.
const toolSource = readFileSync("src/remote/types.ts", "utf8");
const toolList = ["DESKTOP_TOOLS", "BROWSER_TOOLS", "REMOTE_TOOLS"]
  .map((list) => toolSource.split(`export const ${list} = [`)[1].split("]")[0])
  .join("");
const hostedTools = new Set([...toolList.matchAll(/"([a-z_]+)"/gu)].map(([, name]) => name));
const scopeList = readFileSync("src/remote/types.ts", "utf8")
  .split("export const REMOTE_SCOPES = [")[1]
  .split("]")[0];
// Every advertised scope, so a directory connection can be granted every tool.
const publicScopes = [...scopeList.matchAll(/"([a-z]+:[a-z]+)"/gu)]
  .map(([, scope]) => scope)
  .filter((scope) => scope !== "docker:manage");
const expectedPositive = reviewDraft.positive.map(
  ({ description, prompt, tools_triggered, expected_behavior }) => ({
    description,
    prompt,
    tools_triggered: tools_triggered.join(", "),
    expected_behavior,
  }),
);
const expectedNegative = reviewDraft.negative.map(({ description, prompt }) => ({
  description,
  prompt,
}));
if (
  !reviewDraft.positive.every(
    (entry) =>
      entry.tools_triggered.length > 0 &&
      entry.tools_triggered.every((name) => hostedTools.has(name)),
  ) ||
  JSON.stringify(reviewCases?.positive) !== JSON.stringify(expectedPositive) ||
  JSON.stringify(reviewCases?.negative) !== JSON.stringify(expectedNegative)
) {
  throw new Error("OpenAI review scenarios must match the hosted tools and the ZIP manifest.");
}

const ui = bundle.extensions?.["com.openai"]?.interface;
const defaultPrompts = ui?.defaultPrompt ?? [];
const iconPath = "apps/chatgpt/plugin/assets/icon-512.png";
if (
  bundle.name !== pkg.name ||
  bundle.version !== pkg.version ||
  ui?.displayName !== "SSH MCP Pro" ||
  ui?.displayName?.length > 30 ||
  !ui?.shortDescription ||
  ui?.shortDescription?.length > 30 ||
  !ui?.longDescription ||
  ui?.longDescription?.length > 4000 ||
  defaultPrompts.length === 0 ||
  defaultPrompts.length > 3 ||
  defaultPrompts.some(
    (prompt) => typeof prompt !== "string" || prompt.length > 128 || prompt.includes("@"),
  ) ||
  ui?.supportURL !== "https://ssh-mcp-pro.oaslananka.dev/support" ||
  ui?.category !== "Developer Tools" ||
  bundle.extensions?.["com.openai"]?.review?.test_cases?.positive?.length !== 5 ||
  bundle.extensions?.["com.openai"]?.review?.test_cases?.negative?.length !== 3 ||
  ui?.privacyPolicyURL !== "https://ssh-mcp-pro.oaslananka.dev/privacy" ||
  server?.url !== endpoint ||
  server?.type !== "streamable-http" ||
  JSON.stringify(auth.defaultScopes) !== JSON.stringify(publicScopes) ||
  !existsSync(iconPath)
) {
  throw new Error("Portable ChatGPT plugin identity, OAuth, or assets are not aligned.");
}
const iconMeta = readPngDimensions(iconPath);
if (
  iconMeta.width !== iconMeta.height ||
  iconMeta.width < 48 ||
  iconMeta.width > 4096 ||
  iconMeta.sizeBytes > 5 * 1024 * 1024
) {
  throw new Error(
    `ChatGPT plugin icon must be a square PNG between 48x48 and 4096x4096 under 5 MiB (got ${iconMeta.width}x${iconMeta.height}, ${iconMeta.sizeBytes} bytes).`,
  );
}
if (JSON.stringify(bundle).toLowerCase().includes("sshautomator")) {
  throw new Error("Portable plugin must not advertise the legacy brand.");
}

const [flag, ...extra] = process.argv.slice(2);
if (flag !== undefined) {
  if (flag !== "--compare-tools" || extra.length) {
    throw new Error("Usage: node scripts/validate-chatgpt-app.mjs --compare-tools");
  }
  const parseSnapshot = (data) => JSON.parse(data.replace(/^\uFEFF/u, ""));
  const diff = compareOpenAIInventory(
    parseSnapshot(readFileSync("artifacts/openai-installed.json", "utf8")),
    parseSnapshot(readFileSync("artifacts/openai-candidate.json", "utf8")),
  );
  console.log(JSON.stringify(diff, null, 2));
  if (diff.missing.length || !isPlannedAddition(diff.added) || diff.changed.length) {
    throw new Error("Review the inventory differences before reconnecting the published listing.");
  }
}
console.log("validate-chatgpt-app: package metadata is consistent. Live acceptance is separate.");
