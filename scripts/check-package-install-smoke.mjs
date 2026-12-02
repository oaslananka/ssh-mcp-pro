#!/usr/bin/env node
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { parsePnpmPackOutput } from "./pack-json.mjs";
import { capture, printResultOutput } from "./lib/command.mjs";

function run(command, args, cwd, { printSuccess = false, env, timeout } = {}) {
  const result = capture(command, args, { cwd, env, timeout });
  if (result.status !== 0 || result.error) {
    printResultOutput(result);
    throw new Error(command + " failed during package installation acceptance", {
      cause: result.error,
    });
  }
  if (printSuccess) {
    printResultOutput(result);
  }
  return result.stdout;
}

async function verifyPackedStdioMcp(workspace) {
  try {
    for (const mode of ["auto", "legacy"]) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(workspace, "node_modules/ssh-mcp-pro/dist/index.js")],
        cwd: workspace,
      });
      const client = new Client(
        { name: "ssh-mcp-pro-package-smoke", version: "1.0.0" },
        { versionNegotiation: { mode } },
      );
      try {
        await client.connect(transport);
        const expectedEra = mode === "auto" ? "modern" : "legacy";
        if (client.getProtocolEra() !== expectedEra) {
          throw new Error("Packed MCP stdio negotiated an unexpected protocol era");
        }
        const { tools } = await client.listTools();
        if (!tools.some((tool) => tool.name === "connector_status")) {
          throw new Error("Packed MCP stdio did not expose connector_status");
        }
        const status = await client.callTool({ name: "connector_status", arguments: {} });
        if (status.isError === true || !status.structuredContent) {
          throw new Error("Packed MCP stdio connector_status failed");
        }
        console.log("check-package-install-smoke: " + expectedEra + " stdio MCP client passed.");
      } finally {
        await client.close();
      }
    }
    return true;
  } catch (error) {
    console.error("check-package-install-smoke: MCP client acceptance failed:", error);
    return false;
  }
}

function verifyPackedAgent(workspace) {
  const output = run(
    process.execPath,
    [
      join(process.cwd(), "node_modules", "vitest", "vitest.mjs"),
      "run",
      "--project",
      "integration",
      "test/integration/remote-control-plane.integration.test.ts",
      "-t",
      "installed package first-use loopback acceptance",
      "--reporter=default",
    ],
    process.cwd(),
    {
      env: { ...process.env, SSH_MCP_PACKED_CONSUMER: workspace },
      timeout: 180_000,
      printSuccess: true,
    },
  );
  if (!output.includes("PACKED_CLI_PASS:")) {
    throw new Error("Packed agent acceptance did not execute to completion");
  }
}

const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ssh-mcp-pro-install-smoke-")));
try {
  const packOutput = run(
    "pnpm",
    ["pack", "--pack-destination", workspace, "--json"],
    process.cwd(),
  );
  const packed = parsePnpmPackOutput(packOutput);
  const tarball = isAbsolute(packed.filename) ? packed.filename : join(workspace, packed.filename);

  const { packageManager } = JSON.parse(readFileSync("package.json", "utf8"));
  writeFileSync(
    join(workspace, "package.json"),
    `${JSON.stringify({ name: "ssh-mcp-pro-install-smoke", version: "0.0.0", private: true, packageManager }, null, 2)}\n`,
  );
  const workspaceYaml = join(process.cwd(), "pnpm-workspace.yaml");
  if (existsSync(workspaceYaml)) {
    copyFileSync(workspaceYaml, join(workspace, "pnpm-workspace.yaml"));
    const patchDirectory = join(process.cwd(), "patches");
    if (existsSync(patchDirectory)) {
      cpSync(patchDirectory, join(workspace, "patches"), { recursive: true });
    }
  }
  // A packed consumer does not install workspace-only development patches.
  const importOptions = process.platform === "win32" ? ["--config.package-import-method=copy"] : [];
  run("pnpm", ["add", tarball, "--config.allow-unused-patches=true", ...importOptions], workspace);
  run("node", ["node_modules/ssh-mcp-pro/dist/index.js", "--version"], workspace);
  if (await verifyPackedStdioMcp(workspace)) {
    verifyPackedAgent(workspace);
    console.log(
      "check-package-install-smoke: package installs, CLI starts and first-use acceptance passed.",
    );
  } else {
    process.exitCode = 1;
  }
} finally {
  rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
}
