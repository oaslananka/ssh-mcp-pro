import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DIRECTORY_SCOPES } from "../../src/remote/mcp-resource.js";
import {
  DIRECTORY_TOOL_NAMES,
  listDirectoryToolDescriptors,
} from "../../src/remote/mcp-tools-directory.js";
import { listRemoteToolDescriptors } from "../../src/remote/mcp-tools.js";
import { capabilitiesFromScopes } from "../../src/remote/scopes.js";
import type { RemotePrincipal, RemoteScope } from "../../src/remote/types.js";

const DEVICES_URL = "https://ssh-mcp-pro.oaslananka.dev/mcp/devices";

function directoryTools(scopes: readonly RemoteScope[]) {
  return listDirectoryToolDescriptors({
    userId: "usr_1",
    githubId: "1",
    githubLogin: "owner",
    scopes: [...scopes],
    capabilities: capabilitiesFromScopes([...scopes]),
  } as RemotePrincipal);
}

describe("Cross-platform MCP app identity", () => {
  test("prepares exactly five safe positive and three negative MCP review cases", () => {
    const path = fileURLToPath(
      new URL("../../apps/chatgpt/review-test-cases.json", import.meta.url),
    );
    const cases = JSON.parse(readFileSync(path, "utf8"));
    expect(cases.positive).toHaveLength(5);
    expect(cases.negative).toHaveLength(3);
    for (const c of cases.positive) {
      expect(c.prompt).toBeTruthy();
      expect(c.expected_behavior).toBeTruthy();
      expect(c.tools_triggered.length).toBeGreaterThan(0);
      for (const tool of c.tools_triggered) expect(DIRECTORY_TOOL_NAMES).toContain(tool);
    }
    for (const c of cases.negative) {
      expect(c.prompt).toBeTruthy();
      expect(c.expected_behavior).toBeTruthy();
    }
  });

  test("ships a portable ChatGPT MCP plugin with the canonical name and DCR", () => {
    const base = new URL("../../apps/chatgpt/plugin/", import.meta.url);
    const plugin = JSON.parse(readFileSync(fileURLToPath(new URL("plugin.json", base)), "utf8"));
    const mcp = JSON.parse(readFileSync(fileURLToPath(new URL("mcp.json", base)), "utf8"));
    expect(plugin.name).toBe("ssh-mcp-pro");
    const interfaceMetadata = plugin.extensions["com.openai"].interface;
    expect(interfaceMetadata.displayName).toBe("SSH MCP Pro");
    expect(interfaceMetadata.longDescription).toContain("SSH MCP Pro");
    // The listing must not promise what its tools cannot do.
    expect(interfaceMetadata.longDescription).toContain(
      "does not run shell commands and does not control your screen or browser",
    );
    expect(interfaceMetadata.displayName.toLowerCase().replaceAll(" ", "-")).toBe(plugin.name);
    expect(interfaceMetadata.displayName.length).toBeLessThanOrEqual(30);
    expect(interfaceMetadata.shortDescription.length).toBeLessThanOrEqual(30);
    expect(interfaceMetadata.shortDescription).toBe("Look after your computers");
    expect(interfaceMetadata.supportURL).toBe("https://ssh-mcp-pro.oaslananka.dev/support");
    expect(interfaceMetadata.category).toBe("Developer Tools");
    const cases = plugin.extensions["com.openai"].review.test_cases;
    const draftPath = fileURLToPath(
      new URL("../../apps/chatgpt/review-test-cases.json", import.meta.url),
    );
    const draft = JSON.parse(readFileSync(draftPath, "utf8"));
    expect(cases.positive).toHaveLength(5);
    expect(cases.negative).toHaveLength(3);
    expect(cases.positive).toEqual(
      draft.positive.map(
        (entry: {
          description: string;
          prompt: string;
          tools_triggered: string[];
          expected_behavior: string;
        }) => ({
          description: entry.description,
          prompt: entry.prompt,
          tools_triggered: entry.tools_triggered.join(", "),
          expected_behavior: entry.expected_behavior,
        }),
      ),
    );
    expect(cases.negative).toEqual(
      draft.negative.map((entry: { description: string; prompt: string }) => ({
        description: entry.description,
        prompt: entry.prompt,
      })),
    );
    expect(mcp.mcpServers["ssh-mcp-pro"]).toMatchObject({
      type: "streamable-http",
      url: DEVICES_URL,
      extensions: {
        "com.openai": {
          auth: {
            type: "oauth",
            authorizationUrl: "https://ssh-mcp-pro.oaslananka.dev/oauth/authorize",
            tokenUrl: "https://ssh-mcp-pro.oaslananka.dev/oauth/token",
            registrationUrl: "https://ssh-mcp-pro.oaslananka.dev/oauth/register",
            client: { mode: "dcr" },
            authorizationServerBase: "https://ssh-mcp-pro.oaslananka.dev",
            resource: DEVICES_URL,
            baseScopes: [],
            oidcEnabled: false,
            defaultScopes: [...DIRECTORY_SCOPES],
          },
        },
      },
    });
  });

  test("ChatGPT default scopes list every directory tool", () => {
    const openai = JSON.parse(readFileSync("apps/chatgpt/plugin/mcp.json", "utf8"));
    const scopes = openai.mcpServers["ssh-mcp-pro"].extensions["com.openai"].auth.defaultScopes;
    expect(directoryTools(scopes).map((tool) => tool.name)).toEqual(DIRECTORY_TOOL_NAMES);
  });

  test("Claude plugin keeps the server URL of its published version", () => {
    const claude = JSON.parse(readFileSync("apps/claude/plugin/.mcp.json", "utf8"));
    // The directory refuses an update that changes the URL of a published plugin.
    expect(claude).toEqual({
      mcpServers: {
        "ssh-mcp-pro": { type: "http", url: "https://ssh-mcp-pro.oaslananka.dev/mcp" },
      },
    });
    const skill = readFileSync("apps/claude/plugin/skills/device-status/SKILL.md", "utf8");
    const viewOnly: RemoteScope[] = ["hosts:read", "agents:read", "status:read"];
    const tools = listRemoteToolDescriptors(capabilitiesFromScopes(viewOnly));
    // The status skill only names tools that a view-only connection has, and that only read.
    const named = [...skill.matchAll(/`([a-z]+(?:_[a-z]+)+)`/gu)]
      .map(([, name]) => name)
      .filter((name) => name !== "agent_id_or_alias");
    expect(named).toEqual(
      expect.arrayContaining(["list_hosts", "list_agents", "get_system_status"]),
    );
    for (const name of named) {
      expect(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, name).toBe(true);
    }
  });

  test("installs Gemini CLI extension without relying on unbuilt GitHub dist", () => {
    const fullPath = fileURLToPath(new URL("../../gemini-extension.json", import.meta.url));
    const ext = JSON.parse(readFileSync(fullPath, "utf8"));
    expect(ext.name).toBe("ssh-mcp-pro");
    expect(ext.contextFileName).toBe("AGENTS.md");
    expect(ext.contextFiles).toBeUndefined();
    expect(ext.mcpServers["ssh-mcp-pro"]).toMatchObject({
      command: "npx",
      args: ["--yes", "ssh-mcp-pro@latest"],
    });
  });

  test.each([
    "apps/chatgpt/app-readiness.json",
    "apps/claude/connector-readiness.json",
    "apps/google/gemini-app-readiness.json",
  ])("%s presents the same ssh-mcp-pro identity and retains real submission status", (file) => {
    const fullPath = fileURLToPath(new URL("../../" + file, import.meta.url));
    const manifest = JSON.parse(readFileSync(fullPath, "utf8"));
    const displayName = manifest.app?.name ?? manifest.connector?.name;
    expect(displayName).toBe("SSH MCP Pro");
    if (file.includes("/chatgpt/")) expect(manifest.app.icon).toBe("assets/brand/icon-512.png");
    expect(manifest.publishReady).toBe(false);
    expect(manifest.mcp.packageName).toBe("ssh-mcp-pro");
  });

  test("uses the product name in store metadata without changing the browser listing", () => {
    const listing = JSON.parse(readFileSync("apps/browser-extension/store-metadata.json", "utf8"));
    expect(listing.name["en-US"]).toBe("SSH MCP Pro");
    expect(listing.slug).toBe("ssh-mcp-pro-browser-sharing");
    const agy = JSON.parse(readFileSync("apps/antigravity/plugin/plugin.json", "utf8"));
    expect(agy).toMatchObject({ name: "ssh-mcp-pro", displayName: "SSH MCP Pro" });
  });

  test("ships valid PNG brand icons across ChatGPT plugin, web brand assets, and browser extension", () => {
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const iconPaths = [
      "apps/chatgpt/plugin/assets/icon-512.png",
      "apps/claude/directory-icon.png",
      "apps/antigravity/plugin/assets/logo.png",
      "apps/grok/plugin/assets/logo.png",
      "assets/brand/icon-512.png",
      "assets/ssh-mcp-pro-icon.png",
      "apps/browser-extension/icons/icon-16.png",
      "apps/browser-extension/icons/icon-32.png",
      "apps/browser-extension/icons/icon-48.png",
      "apps/browser-extension/icons/icon-96.png",
      "apps/browser-extension/icons/icon-128.png",
    ];
    for (const rel of iconPaths) {
      const data = readFileSync(rel);
      expect(data.subarray(0, 4).equals(pngMagic), `${rel} should be a valid PNG`).toBe(true);
    }
    const claudePlugin = JSON.parse(
      readFileSync("apps/claude/plugin/.claude-plugin/plugin.json", "utf8"),
    );
    expect(claudePlugin.displayName).toBe("SSH MCP Pro");
    expect(claudePlugin.icon).toBeUndefined();
  });
});
