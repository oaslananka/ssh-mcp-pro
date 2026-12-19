import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { SSHMCPServer } from "../../src/mcp.js";
import { createTestContainer } from "./helpers.js";

function parseSimpleToml(text: string): {
  tables: Record<string, Record<string, unknown>>;
  hasArrayTable: boolean;
} {
  const tables: Record<string, Record<string, unknown>> = {};
  let current = "";
  let hasArrayTable = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[[")) {
      hasArrayTable = true;
      continue;
    }
    const header = /^\[([^\]]+)\]$/u.exec(line);
    if (header?.[1]) {
      current = header[1].trim();
      tables[current] ??= {};
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0 && current) {
      const key = line.slice(0, eq).trim();
      const rawValue = line.slice(eq + 1).trim();
      tables[current]![key] = JSON.parse(rawValue);
    }
  }
  return { tables, hasArrayTable };
}

describe("Codex MCP configuration contract", () => {
  const cleanup: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((close) => close()));
  });

  test("uses named table [mcp_servers.ssh-mcp-pro] instead of array [[mcp_servers]]", () => {
    const raw = readFileSync(".codex/config.example.toml", "utf8");
    const parsed = parseSimpleToml(raw);
    expect(parsed.hasArrayTable).toBe(false);
    expect(parsed.tables["mcp_servers.ssh-mcp-pro"]).toEqual({
      command: "npx",
      args: ["ssh-mcp-pro"],
    });
    expect(parsed.tables["mcp_servers.ssh-mcp-pro.env"]).toEqual({
      SSH_MCP_TRANSPORT: "stdio",
    });
  });

  test("stdio MCP server lists tools and handles read-only host listing", async () => {
    const container = createTestContainer();
    cleanup.push(async () => {
      container.rateLimiter.destroy();
      await container.sessionManager.destroy();
    });
    const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
    const serverHandle = serveStdio(() => new SSHMCPServer(container).getSdkServer(), {
      transport: serverEnd,
    });
    cleanup.push(() => serverHandle.close());

    const client = new Client({ name: "codex-contract-test", version: "1.0.0" });
    await client.connect(clientEnd);
    cleanup.push(() => client.close());

    const { tools } = await client.listTools();
    expect(tools.some((t) => t.name === "ssh_list_configured_hosts")).toBe(true);
    const result = await client.callTool({
      name: "ssh_list_configured_hosts",
      arguments: {},
    });
    expect(result.isError).not.toBe(true);
  });
});
