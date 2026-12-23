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
import { mkdirSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { capture } from "./lib/command.mjs";

const args = new Set(process.argv.slice(2));
const quick = args.has("--quick");
const pnpm = "pnpm";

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
  ["Grok plugin contract", pnpm, ["run", "validate:grok-plugin"]],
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
  ["Firefox store preview matches the package", pnpm, ["run", "check:firefox-preview"]],
];
if (!quick) {
  steps.push(
    [
      "Firefox add-on lint (web-ext)",
      pnpm,
      ["dlx", "web-ext", "lint", "--source-dir", "artifacts/browser-extension/firefox"],
    ],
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

/**
 * Some Windows machines give an AppContainer capability write access to
 * %LOCALAPPDATA%. The supervisor ACL checks (correctly) refuse any path below
 * it, so tests that create private directories fail there although the code is
 * fine. Steps that need such directories run with TEMP/LOCALAPPDATA pointing at
 * a private folder (owner, SYSTEM and Administrators only) outside AppData.
 */
function privateTempEnv() {
  if (process.platform !== "win32") return undefined;
  const dir = join(homedir(), ".sshmcp-test-tmp");
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  mkdirSync(dir, { recursive: true });
  const acl = spawnSync(
    join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "icacls.exe"),
    [
      dir,
      "/inheritance:r",
      "/grant:r",
      `${userInfo().username}:(OI)(CI)F`,
      "*S-1-5-18:(OI)(CI)F",
      "*S-1-5-32-544:(OI)(CI)F",
    ],
    { stdio: "ignore" },
  );
  if (acl.status !== 0) return undefined;
  return { ...process.env, TEMP: dir, TMP: dir, LOCALAPPDATA: dir };
}
const needsPrivateTemp = (name) => /unit tests|acceptance/iu.test(name);

const results = [];
for (const [name, command, commandArgs] of steps) {
  process.stdout.write(`\n▶ ${name}\n`);
  const started = Date.now();
  const run = capture(command, commandArgs, {
    stdio: "inherit",
    env: needsPrivateTemp(name) ? (privateTempEnv() ?? process.env) : process.env,
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  results.push({ name, ok: run.status === 0, seconds });
  if (run.status !== 0 && !args.has("--keep-going")) break;
}

console.log("\n── verify:local summary ──");
for (const { name, ok, seconds } of results) console.log(`${ok ? "✔" : "✘"} ${name} (${seconds}s)`);
const failed = results.filter((result) => !result.ok);
if (failed.length > 0 || results.length < steps.length) {
  console.error(`\nverify:local FAILED${failed.length ? " at: " + failed[0].name : ""}`);
  process.exit(1);
}
console.log("\nverify:local OK: safe to open the PR; releases will publish automatically.");
