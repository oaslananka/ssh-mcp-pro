import { describe, expect, test } from "vitest";
import { compareOpenAIInventory } from "../../scripts/lib/openai-inventory.mjs";
import { listRemoteToolDescriptors } from "../../src/remote/mcp-tools.js";
import { capabilitiesFromScopes } from "../../src/remote/scopes.js";

const capabilities = capabilitiesFromScopes([
  "hosts:read",
  "agents:read",
  "status:read",
  "agents:admin",
  "logs:read",
  "service:manage",
  "files:read",
  "files:write",
  "shell:exec",
  "sudo:exec",
]);
const reference = { tools: listRemoteToolDescriptors(capabilities) };
const demo = { tools: listRemoteToolDescriptors(capabilities, "demo") };

describe("OpenAI listing inventory preflight", () => {
  test("preserves all installed names and accepts reordered JSON-RPC results", () => {
    expect(reference.tools).toHaveLength(23);
    expect(
      compareOpenAIInventory(reference, { result: { tools: [...reference.tools].reverse() } }),
    ).toEqual({
      missing: [],
      added: [],
      changed: [],
    });
  });

  test("matches the complete listing using only three reviewer read grants", () => {
    const limited = {
      tools: listRemoteToolDescriptors(["hosts.read", "agents.read", "system.read"], "demo"),
    };
    const browser = listRemoteToolDescriptors(["browser.read", "browser.control"]).filter((tool) =>
      [
        "browser_list_tabs",
        "browser_read_page",
        "browser_activate_tab",
        "browser_navigate",
        "browser_click",
        "browser_type",
        "browser_press_keys",
        "browser_scroll",
        "browser_close_tab",
      ].includes(tool.name),
    );
    expect(limited.tools.filter((t) => t.name.startsWith("browser_"))).toEqual(browser);
    expect(compareOpenAIInventory(reference, limited)).toEqual({
      missing: [],
      added: browser.map((t) => t.name).sort(),
      changed: [],
    });
    expect(demo).toEqual(limited);
    expect(compareOpenAIInventory(limited, reference).missing).toHaveLength(9);
    expect(
      compareOpenAIInventory(reference, { tools: limited.tools.slice(0, 3) }).missing,
    ).toHaveLength(20);
  });

  test("rejects incomplete pages and duplicate results", () => {
    expect(() => compareOpenAIInventory(reference, { ...reference, nextCursor: "more" })).toThrow(
      /pages/u,
    );
    expect(() =>
      compareOpenAIInventory(reference, { tools: [...reference.tools, reference.tools[0]] }),
    ).toThrow(/duplicate/u);
  });

  test("reports changed contract fields without dumping their contents", () => {
    const next = structuredClone(reference);
    const tool = next.tools.find(({ name }) => name === "list_agents");
    tool.outputSchema = {};
    tool._meta = {};
    tool.annotations = {};
    tool.securitySchemes = [];
    next.tools.push({ ...tool, name: "future_tool" });
    expect(compareOpenAIInventory(reference, next)).toEqual({
      missing: [],
      added: ["future_tool"],
      changed: [
        {
          name: "list_agents",
          fields: ["_meta", "annotations", "outputSchema", "securitySchemes"],
        },
      ],
    });
  });
});
