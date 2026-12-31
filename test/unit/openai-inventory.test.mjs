import { describe, expect, test } from "vitest";
import { compareOpenAIInventory, isPlannedAddition } from "../../scripts/lib/openai-inventory.mjs";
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

  test("adds only planned tools when the reviewer lists with three read grants", () => {
    const limited = {
      tools: listRemoteToolDescriptors(["hosts.read", "agents.read", "system.read"], "demo"),
    };
    expect(demo).toEqual(limited);
    const comparison = compareOpenAIInventory(reference, limited);
    expect(comparison).toMatchObject({ missing: [], changed: [] });
    expect(comparison.added).toHaveLength(38);
    expect(isPlannedAddition(comparison.added)).toBe(true);
    expect(isPlannedAddition(comparison.added.slice(1))).toBe(false);
    expect(compareOpenAIInventory(limited, reference).missing).toHaveLength(38);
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
