#!/usr/bin/env node
/**
 * One command that proves the whole product locally, before any PR, release
 * or store upload. Runs the same gates CI and the release pipeline use.
 *
 *   pnpm run verify:local            standard: quality, tests, packages, plugin contracts, real-browser smoke
 *   pnpm run verify:local -- --quick  skip the slow steps (full unit suite, real browsers)
 *   pnpm run verify:local -- --stores also run the store credential/package checks through Doppler (read-only)
 */
import { spawnSync } from "node:child_process";

const args = new Set(process.argv.slice(2));
const quick = args.has("--quick");
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

const steps = [
  ["Formatting", pnpm, ["run", "format:check"]],
  ["Lint", pnpm, ["run", "lint"]],
  ["Typecheck", pnpm, ["run", "typecheck"]],
  ["Build server", pnpm, ["run", "build"]],
  ["Version metadata in sync", pnpm, ["run", "sync-version", "--", "--check"]],
  ["MCP registry metadata", pnpm, ["run", "validate:mcp-metadata"]],
  ["ChatGPT app contract", pnpm, ["run", "validate:chatgpt-app"]],
  ["Claude connector/plugin contract", pnpm, ["run", "validate:claude-connector"]],
  ["Google/Gemini contract", pnpm, ["run", "validate:google-app"]],
  ["Antigravity plugin contract (agy)", pnpm, ["run", "validate:antigravity-plugin"]],
  quick
    ? [
        "Browser unit tests",
        pnpm,
        ["exec", "vitest", "run", "--project", "unit", "test/unit/browser", "test/unit/ai-"],
      ]
    : ["Unit tests", pnpm, ["test"]],
  [
    "Build store packages (Chrome + Firefox)",
    pnpm,
    ["run", "build:browser-extension", "--", "--with-direct"],
  ],
];
if (!quick) {
  steps.push(
    [
      "Real Chrome: install + render extension",
      "node",
      ["scripts/test-extension-smoke.mjs", "--no-build"],
    ],
    [
      "Real Chrome: pair extension with a local server (e2e)",
      "node",
      ["scripts/test-extension-e2e.mjs", "--no-build"],
    ],
    [
      "Real Edge: install + render extension",
      "node",
      ["scripts/test-extension-smoke.mjs", "--no-build", "--browser", "edge"],
    ],
    ["Real-browser acceptance (Chrome/Edge/Firefox)", pnpm, ["run", "test:browser:acceptance"]],
  );
}
if (args.has("--stores")) {
  const doppler = ["run", "--no-fallback", "--project", "ssh-mcp-pro", "--config", "ci", "--"];
  steps.push(
    [
      "Chrome Web Store check (Doppler ci)",
      "doppler",
      [...doppler, "node", "scripts/publish-browser-extension.mjs", "chrome", "check"],
    ],
    [
      "Firefox AMO check (Doppler ci)",
      "doppler",
      [...doppler, "node", "scripts/publish-browser-extension.mjs", "firefox", "check"],
    ],
  );
}

const results = [];
for (const [name, command, commandArgs] of steps) {
  process.stdout.write(`\n▶ ${name}\n`);
  const started = Date.now();
  const run = spawnSync(command, commandArgs, {
    stdio: "inherit",
    // Only the pnpm shim needs a shell on Windows; node paths with spaces must not go through one.
    shell: process.platform === "win32" && /^pnpm(\.cmd)?$/.test(command),
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  results.push({ name, ok: run.status === 0, seconds });
  if (run.status !== 0 && !args.has("--keep-going")) break;
}

console.log("\n── verify:local summary ──");
for (const { name, ok, seconds } of results) console.log(`${ok ? "✔" : "✘"} ${name} (${seconds}s)`);
const failed = results.filter((result) => !result.ok);
if (failed.length > 0 || results.length < steps.length) {
  console.error(`\nverify:local FAILED${failed.length ? ` at: ${failed[0].name}` : ""}`);
  process.exit(1);
}
console.log("\nverify:local OK: safe to open the PR; releases will publish automatically.");
