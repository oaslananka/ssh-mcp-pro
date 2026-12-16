import { describe, expect, test } from "vitest";
import {
  DEVICE_OVERVIEW_RESOURCE_URI,
  DEVICE_OVERVIEW_MIME,
  createDeviceOverviewAppResource,
} from "../../src/remote/device-overview-app.js";
import { listRemoteToolDescriptors } from "../../src/remote/mcp-tools.js";

describe("MCP Apps scoped device overview", () => {
  test("associates only a device-read tool with a discoverable UI resource", () => {
    const read = listRemoteToolDescriptors(["agents.read"]);
    const tool = read.find((item) => item.name === "list_agents");
    expect(tool?._meta).toEqual({
      securitySchemes: [{ type: "oauth2", scopes: ["agents:read"] }],
      ui: { resourceUri: DEVICE_OVERVIEW_RESOURCE_URI, visibility: ["model", "app"] },
      "openai/toolInvocation/invoking": expect.any(String),
      "openai/toolInvocation/invoked": expect.any(String),
    });
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(
      listRemoteToolDescriptors(["hosts.read"]).some((item) => item._meta?.ui !== undefined),
    ).toBe(false);
    expect(listRemoteToolDescriptors([])).toEqual([]);
  });

  test("offers a standalone sandboxed and keyboard-accessible UI with no direct API access", () => {
    const resource = createDeviceOverviewAppResource("https://host.example.invalid");
    expect(resource.uri).toBe(DEVICE_OVERVIEW_RESOURCE_URI);
    expect(resource.mimeType).toBe(DEVICE_OVERVIEW_MIME);
    expect(resource._meta).toEqual({
      ui: {
        domain: "https://host.example.invalid",
        csp: { connectDomains: [], resourceDomains: [] },
        prefersBorder: true,
      },
    });
    expect(resource.text).toContain('sendRequest("ui/initialize"');
    expect(resource.text).toContain("ui/notifications/initialized");
    expect(resource.text).toContain("ui/notifications/tool-result");
    expect(resource.text).toContain('sendRequest("tools/call"');
    expect(resource.text).toContain('name: "list_agents"');
    expect(resource.text).toContain("ui/open-link");
    expect(resource.text).toContain('id="refresh"');
    expect(resource.text).toContain('aria-live="polite"');
    expect(resource.text).toContain("textContent");
    expect(resource.text).toContain("https://host.example.invalid/dashboard");
    expect(resource.text).not.toMatch(/fetch\s*\(|XMLHttpRequest|localStorage|sessionStorage/);
    expect(resource.text).not.toMatch(/<iframe|<form|<script[^>]+src=/);
  });

  test("encodes the portable dashboard URL safely inside HTML, not executable markup", () => {
    const html = createDeviceOverviewAppResource(
      "https://host.example.invalid/?q=</script><img>",
    ).text;
    expect(html).not.toContain("</script><img>");
    expect(html).toContain("https://host.example.invalid/dashboard");
    expect(html).not.toContain("<img>");
  });
});
