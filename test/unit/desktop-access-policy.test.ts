import { describe, expect, test } from "vitest";
import {
  safeStoredActionArgs,
  safeStoredActionResult,
} from "../../src/remote/action-record-sanitize.js";
import { policyDigest } from "../../src/remote/agent-policy-evidence.js";
import { toCallToolResult, toolErrorResult } from "../../src/remote/control-plane-mcp.js";
import {
  DESKTOP_VIEWER_RESOURCE_URI,
  createDesktopViewerAppResource,
} from "../../src/remote/desktop-viewer-app.js";
import {
  agentSupportsDesktop,
  dashboardPolicyInput,
  describeDesktopAccess,
} from "../../src/remote/desktop-support.js";
import { listRemoteToolDescriptors, remoteToolAnnotations } from "../../src/remote/mcp-tools.js";
import {
  createAgentPolicy,
  mergeCustomPolicy,
  normalizeCapabilityPolicy,
} from "../../src/remote/policy.js";
import { parseAgentPolicy } from "../../src/remote/schemas.js";
import {
  DESKTOP_TOOLS,
  TOOL_CAPABILITY_MAP,
  isDesktopTool,
  type ActionResultEnvelope,
  type RemoteAgentRecord,
} from "../../src/remote/types.js";

function agent(overrides: Partial<RemoteAgentRecord> = {}): RemoteAgentRecord {
  return {
    id: "agt_test",
    userId: "user",
    alias: "laptop",
    status: "online",
    profile: "operations",
    policy: createAgentPolicy("operations"),
    policyVersion: 1,
    hostMetadata: {
      hostname: "laptop",
      os: "Windows_NT",
      arch: "x64",
      platform: "win32",
      agentVersion: "9.0.0",
    },
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
    ...overrides,
  };
}

describe("desktop capabilities stay opt-in and backward compatible", () => {
  test("no profile grants desktop access, and disabled keys are omitted", () => {
    for (const profile of ["read-only", "operations", "full-admin"] as const) {
      const policy = createAgentPolicy(profile);
      expect(Object.keys(policy.capabilities), profile).not.toContain("desktop.view");
      expect(Object.keys(policy.capabilities), profile).not.toContain("desktop.control");
    }
    const normalized = normalizeCapabilityPolicy({
      "system.read": true,
      "desktop.view": true,
      "desktop.control": false,
    });
    expect(normalized["desktop.view"]).toBe(true);
    expect("desktop.control" in normalized).toBe(false);
  });

  test("a policy without desktop keys keeps its digest and still parses", () => {
    const legacy = createAgentPolicy("read-only");
    const withDisabledDesktop = mergeCustomPolicy({
      ...legacy,
      capabilities: { ...legacy.capabilities, "desktop.view": false, "desktop.control": false },
    });
    expect(policyDigest(withDisabledDesktop)).toBe(policyDigest(legacy));
    expect(parseAgentPolicy(legacy)).toEqual(legacy);
    expect(
      parseAgentPolicy({
        ...legacy,
        capabilities: { ...legacy.capabilities, "desktop.view": true },
      }).capabilities["desktop.view"],
    ).toBe(true);
  });

  test("maps desktop tools to view and control capabilities", () => {
    expect(DESKTOP_TOOLS.every(isDesktopTool)).toBe(true);
    expect(isDesktopTool("run_shell")).toBe(false);
    expect(TOOL_CAPABILITY_MAP.desktop_screenshot).toBe("desktop.view");
    expect(TOOL_CAPABILITY_MAP.desktop_list_windows).toBe("desktop.view");
    for (const tool of DESKTOP_TOOLS.filter(
      (name) => !["desktop_screenshot", "desktop_list_windows"].includes(name),
    )) {
      expect(TOOL_CAPABILITY_MAP[tool], tool).toBe("desktop.control");
    }
  });
});

describe("desktop support and dashboard policy input", () => {
  test("requires a desktop-capable agent version", () => {
    expect(agentSupportsDesktop("1.24.0", "1.24.0")).toBe(true);
    expect(agentSupportsDesktop("1.23.9", "1.24.0")).toBe(false);
    expect(agentSupportsDesktop("1.23.1", "1.23.1")).toBe(true);
    expect(agentSupportsDesktop(undefined, "1.24.0")).toBe(false);
  });

  test("describes and changes desktop access without touching the profile", () => {
    const device = agent();
    expect(describeDesktopAccess(device)).toEqual({ supported: true, view: false, control: false });
    const view = dashboardPolicyInput(device, { desktop: "view" });
    expect(view).toMatchObject({
      profile: "operations",
      capabilities: { "desktop.view": true, "desktop.control": false },
    });
    const controlled = agent({
      policy: mergeCustomPolicy({
        ...device.policy,
        capabilities: {
          ...device.policy.capabilities,
          "desktop.view": true,
          "desktop.control": true,
        },
      }),
    });
    expect(describeDesktopAccess(controlled)).toMatchObject({ view: true, control: true });
    const profileChange = dashboardPolicyInput(controlled, {
      policy: { profile: "read-only", capabilities: { "system.read": true } },
    });
    expect(profileChange).toMatchObject({
      profile: "read-only",
      capabilities: { "desktop.view": true, "desktop.control": true, "system.read": true },
    });
  });

  test("rejects unknown levels and old agents", () => {
    expect(() => dashboardPolicyInput(agent(), { desktop: "full" })).toThrow(
      expect.objectContaining({ code: "POLICY_DENIED", status: 400 }),
    );
    const old = agent({
      hostMetadata: {
        hostname: "h",
        os: "Linux",
        arch: "x64",
        platform: "linux",
        agentVersion: "0.1.0",
      },
    });
    expect(() => dashboardPolicyInput(old, { desktop: "control" })).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_PLATFORM", status: 409 }),
    );
    expect(dashboardPolicyInput(old, { desktop: "off" })).toMatchObject({ profile: "operations" });
  });
});

describe("desktop data stays out of durable records", () => {
  test("redacts typed text and strips screenshot images", () => {
    expect(
      safeStoredActionArgs("desktop_type_text", { text: "secret", agent_id_or_alias: "a" }),
    ).toEqual({ text: "[redacted]", agent_id_or_alias: "a" });
    const envelope: ActionResultEnvelope = {
      type: "action.result",
      action_id: "act",
      agent_id: "agt",
      nonce: "n",
      status: "ok",
      stdout: JSON.stringify({ screenshot: { image_width: 10 }, image: { data: "AAAA" } }),
      started_at: "2026-12-14T00:00:00.000Z",
      finished_at: "2026-12-14T00:00:01.000Z",
    } as ActionResultEnvelope;
    const stored = safeStoredActionResult("desktop_screenshot", envelope);
    expect(stored.stdout).toBe(JSON.stringify({ screenshot: { image_width: 10 } }));
    expect(
      safeStoredActionResult("desktop_click", { ...envelope, stdout: "not json" }).stdout,
    ).toBe("[desktop result omitted]");
    expect(safeStoredActionResult("run_shell", envelope)).toBe(envelope);
  });
});

describe("MCP results for desktop tools", () => {
  test("moves a screenshot into an image block and out of structured content", () => {
    const result = toCallToolResult({
      device: "laptop",
      screenshot: { image_width: 1280 },
      image: { data: "QUJD", mime_type: "image/jpeg" },
    });
    expect(result.content[0]).toEqual({ type: "image", data: "QUJD", mimeType: "image/jpeg" });
    expect(result.structuredContent).toEqual({
      device: "laptop",
      screenshot: { image_width: 1280 },
    });
    expect(JSON.stringify(result.structuredContent)).not.toContain("QUJD");
    const unsafe = toCallToolResult({ image: { data: "x", mime_type: "text/html" } });
    expect(unsafe.content).toHaveLength(1);
  });

  test("turns domain failures into isError results but keeps auth failures as errors", () => {
    expect(
      toolErrorResult(Object.assign(new Error("Device is offline"), { code: "AGENT_OFFLINE" })),
    ).toEqual({
      isError: true,
      content: [expect.objectContaining({ type: "text" })],
      structuredContent: { error: { code: "AGENT_OFFLINE", message: "Device is offline" } },
    });
    expect(
      toolErrorResult(
        Object.assign(new Error("outcome is unknown"), { code: "ACTION_OUTCOME_UNKNOWN" }),
      )?.structuredContent,
    ).toEqual({ code: "ACTION_OUTCOME_UNKNOWN", message: "outcome is unknown" });
    expect(
      toolErrorResult(Object.assign(new Error("no"), { code: "INVALID_TOKEN" })),
    ).toBeUndefined();
    expect(toolErrorResult(new Error("plain"))).toBeUndefined();
  });

  test("advertises desktop tools only with desktop scopes and accurate hints", () => {
    expect(listRemoteToolDescriptors(["agents.read"]).some((t) => isDesktopTool(t.name))).toBe(
      false,
    );
    const viewTools = listRemoteToolDescriptors(["desktop.view"]).map((t) => t.name);
    expect(viewTools.sort()).toEqual(["desktop_list_windows", "desktop_screenshot"]);
    const screenshot = listRemoteToolDescriptors(["desktop.view"]).find(
      (t) => t.name === "desktop_screenshot",
    );
    expect(screenshot?._meta).toMatchObject({
      ui: { resourceUri: DESKTOP_VIEWER_RESOURCE_URI, visibility: ["model", "app"] },
    });
    expect(remoteToolAnnotations("desktop_screenshot")).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    for (const tool of [
      "desktop_click",
      "desktop_drag",
      "desktop_type_text",
      "desktop_press_keys",
    ] as const) {
      expect(remoteToolAnnotations(tool), tool).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      });
    }
    expect(remoteToolAnnotations("desktop_move_mouse")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
  });

  test("serves a self-contained desktop viewer app", () => {
    const resource = createDesktopViewerAppResource("https://host.example.invalid/app");
    expect(resource.uri).toBe(DESKTOP_VIEWER_RESOURCE_URI);
    expect(resource.mimeType).toBe("text/html;profile=mcp-app");
    expect(resource._meta).toEqual({
      ui: {
        domain: "https://host.example.invalid",
        csp: { connectDomains: [], resourceDomains: [] },
        prefersBorder: false,
      },
    });
    expect(resource.text).toContain("ui/initialize");
    expect(resource.text).toContain("ui/notifications/tool-result");
    expect(resource.text).toContain("desktop_click");
    expect(resource.text).not.toMatch(/<script[^>]+src=/u);
  });
});
