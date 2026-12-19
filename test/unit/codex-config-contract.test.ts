import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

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

  test("local stdio server starts with parsed env, lists tools, and handles read-only host listing", async () => {
    const raw = readFileSync(".codex/config.example.toml", "utf8");
    const parsed = parseSimpleToml(raw);
    const envTable = (parsed.tables["mcp_servers.ssh-mcp-pro.env"] ?? {}) as Record<string, string>;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: {
        ...process.env,
        ...envTable,
        SSH_MCP_LOG_LEVEL: "error",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "codex-contract-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.some((t) => t.name === "ssh_list_configured_hosts")).toBe(true);
      const result = await client.callTool({
        name: "ssh_list_configured_hosts",
        arguments: {},
      });
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close();
    }
  });
});
