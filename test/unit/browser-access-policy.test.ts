import Ajv from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import {
  safeStoredActionArgs,
  safeStoredActionResult,
} from "../../src/remote/action-record-sanitize.js";
import { AgentExecutor } from "../../src/remote/agent-executor.js";
import { generateEd25519PemKeyPair } from "../../src/remote/crypto.js";
import { policyDigest } from "../../src/remote/agent-policy-evidence.js";
import { BROWSER_TOOL_DESCRIPTORS } from "../../src/remote/mcp-tools-browser.js";
import { listRemoteToolDescriptors, remoteToolAnnotations } from "../../src/remote/mcp-tools.js";
import { createAgentPolicy, mergeCustomPolicy } from "../../src/remote/policy.js";
import { parseAgentPolicy } from "../../src/remote/schemas.js";
import { BROWSER_TOOLS, REMOTE_CAPABILITIES, TOOL_CAPABILITY_MAP } from "../../src/remote/types.js";
import type { ActionResultEnvelope, ActionRequestEnvelope } from "../../src/remote/types.js";

describe("browser control draft security boundary", () => {
  test("keeps browser capabilities off even for full-admin and preserves legacy signed policy", () => {
    for (const profile of ["read-only", "operations", "full-admin"] as const) {
      const legacy = createAgentPolicy(profile);
      expect(legacy.capabilities).not.toHaveProperty("browser.read");
      expect(legacy.capabilities).not.toHaveProperty("browser.control");
      expect(legacy.allowBrowserOrigins).toBeUndefined();
      const disabled = mergeCustomPolicy({
        ...legacy,
        capabilities: { ...legacy.capabilities, "browser.read": false, "browser.control": false },
        allowBrowserOrigins: ["example.test"],
      });
      expect(policyDigest(disabled)).toBe(policyDigest(legacy));
      expect(parseAgentPolicy(disabled)).toEqual(legacy);
    }
  });

  test("validates allowed sites when explicitly enabled and denies wildcard grants", () => {
    const enabled = mergeCustomPolicy({
      capabilities: { "browser.read": true },
      allowBrowserOrigins: ["HTTPS://Example.TEST/"],
    });
    expect(enabled.allowBrowserOrigins).toEqual(["https://example.test"]);
    expect(
      mergeCustomPolicy({ capabilities: { "browser.read": true } }).allowBrowserOrigins,
    ).toEqual([]);
    expect(() =>
      mergeCustomPolicy({
        capabilities: { "browser.read": true },
        allowBrowserOrigins: ["*"],
      }),
    ).toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));
  });

  test("supports a single local shared-tab scope without allowing wildcard sites", () => {
    const policy = mergeCustomPolicy({
      capabilities: { "browser.read": true, "browser.control": true },
      allowBrowserOrigins: ["shared-tabs"],
    });
    expect(policy.allowBrowserOrigins).toEqual(["shared-tabs"]);
    expect(parseAgentPolicy(policy).allowBrowserOrigins).toEqual(["shared-tabs"]);
    expect(() =>
      mergeCustomPolicy({
        capabilities: { "browser.read": true },
        allowBrowserOrigins: ["shared-tabs", "example.test"],
      }),
    ).toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));
  });

  test("browser tools require explicit browser capabilities and restrict reviewers to sample interactions", () => {
    expect(
      listRemoteToolDescriptors(["hosts.read", "system.read", "files.read"]).filter((tool) =>
        tool.name.startsWith("browser_"),
      ),
    ).toEqual([]);
    expect(
      listRemoteToolDescriptors(REMOTE_CAPABILITIES, "demo").filter((tool) =>
        tool.name.startsWith("browser_"),
      ),
    ).toHaveLength(9);
    expect(listRemoteToolDescriptors(["browser.control"])).toEqual([]);
    expect(listRemoteToolDescriptors(["browser.read"]).map((tool) => tool.name)).toEqual([
      "browser_list_tabs",
      "browser_read_page",
    ]);
    expect(
      listRemoteToolDescriptors(["browser.read", "browser.control"]).map((tool) => tool.name),
    ).toEqual(BROWSER_TOOLS.filter((name) => name !== "browser_screenshot"));
    const controls = listRemoteToolDescriptors(["browser.read", "browser.control"]).find(
      (t) => t.name === "browser_click",
    );
    expect(controls?.securitySchemes).toEqual([
      { type: "oauth2", scopes: ["browser:control", "browser:read"] },
    ]);
    const ajv = new Ajv();
    for (const name of BROWSER_TOOLS) {
      expect(ajv.validateSchema(BROWSER_TOOL_DESCRIPTORS[name].inputSchema), name).toBe(true);
      expect(BROWSER_TOOL_DESCRIPTORS[name].inputSchema.additionalProperties).toBe(false);
    }
    expect(
      ajv.validate(BROWSER_TOOL_DESCRIPTORS.browser_click.inputSchema, {
        agent_id_or_alias: "test",
        browser: "test",
        tab_id: 1,
        ref: "r1",
        allow_submit: true,
      }),
    ).toBe(false);
    expect(remoteToolAnnotations("browser_read_page").readOnlyHint).toBe(true);
    for (const name of [
      "browser_click",
      "browser_type",
      "browser_navigate",
      "browser_press_keys",
    ] as const) {
      expect(remoteToolAnnotations(name)).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      });
    }
  });

  test("advertises the actual production success schemas instead of generic action wrappers", () => {
    const ajv = new Ajv();
    const results = {
      browser_list_tabs: {
        tabs: [
          {
            tab_id: 7,
            title: "Fixture",
            url: "https://fixture.example/",
            origin: "https://fixture.example",
            mode: "read",
            active: true,
          },
        ],
      },
      browser_read_page: {
        title: "Fixture",
        url: "https://fixture.example/",
        origin: "https://fixture.example",
        documentToken: "doc",
        text: "page",
        truncated: false,
        sensitiveFieldsHidden: 0,
        elements: [{ ref: "ref", tag: "input", label: "Field", disabled: false }],
      },
      browser_activate_tab: { tab_id: 7, activated: true, origin: "https://fixture.example" },
      browser_navigate: {
        tab_id: 7,
        url: "https://fixture.example/",
        origin: "https://fixture.example",
      },
      browser_click: { ok: true, requiresConfirmation: false, clicked: "ref", label: "Button" },
      browser_type: { ok: true, typedLength: 3, ref: "ref" },
      browser_press_keys: { ok: true, keys: ["ArrowDown"] },
      browser_scroll: { ok: true, scrollX: 0, scrollY: 100 },
    };
    const descriptors = listRemoteToolDescriptors(["browser.read", "browser.control"]);
    for (const [name, result] of Object.entries(results)) {
      const output = descriptors.find((tool) => tool.name === name)!.outputSchema;
      expect(ajv.validate(output, { device: "fixture", ...result }), name).toBe(true);
      expect(ajv.validate(output, { action: {} }), name).toBe(false);
    }
  });

  test("agent refuses browser calls even if capabilities are explicitly enabled", async () => {
    const keys = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(
      mergeCustomPolicy({
        capabilities: { "browser.read": true, "browser.control": true },
        allowBrowserOrigins: ["example.test"],
      }),
      keys.privateKeyPem,
    );
    try {
      for (const tool of BROWSER_TOOLS) {
        const request: ActionRequestEnvelope = {
          type: "action.request",
          action_id: "fixture",
          agent_id: "fixture",
          user_id: "fixture",
          tool,
          capability: TOOL_CAPABILITY_MAP[tool],
          args: {},
          policy_version: 1,
          issued_at: new Date().toISOString(),
          deadline: new Date(Date.now() + 1000).toISOString(),
          nonce: "synthetic-fixture",
          signature: "",
        };
        expect(await executor.execute(request), tool).toMatchObject({
          status: "error",
          error_code: "UNSUPPORTED_PLATFORM",
        });
      }
    } finally {
      executor.dispose();
    }
  });

  test("browser arguments and results never retain page data in action records", () => {
    const result = {
      type: "action.result",
      action_id: "fixture",
      agent_id: "fixture",
      nonce: "fixture",
      status: "error",
      stdout: "private page",
      stderr: "private error",
      message: "private detail",
      started_at: "2026-12-14T00:00:00.000Z",
      finished_at: "2026-12-14T00:00:01.000Z",
      signature: "",
      truncated: false,
      error_code: "POLICY_DENIED",
    } satisfies ActionResultEnvelope;
    for (const tool of BROWSER_TOOLS) {
      expect(
        safeStoredActionArgs(tool, { text: "private", url: "private", ref: "private" }),
      ).toEqual({ redacted: true });
      const stored = safeStoredActionResult(tool, result);
      expect(JSON.stringify(stored)).not.toContain("private");
      expect(stored).toMatchObject({ status: "error", error_code: "POLICY_DENIED" });
    }
  });
});
