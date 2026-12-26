import { createContext, Script } from "node:vm";
import { escape as escapeHtml } from "html-escaper";
import { describe, expect, test } from "vitest";
import { DASHBOARD_DEVICE_HEALTH_SCRIPT } from "../../src/remote/web-dashboard-device-health-script.js";
import { renderDashboardHtml } from "../../src/remote/web-dashboard-html.js";
import { DASHBOARD_PAGE_RENDER_SCRIPT } from "../../src/remote/web-dashboard-page-render-script.js";

const computer = {
  id: "agt_1",
  alias: "home-pc",
  status: "online",
  isLiveConnected: true,
  profile: "operations",
  policy_version: 4,
  agent_update_status: "older_than_server",
  host_metadata: { platform: "win32", os: "Windows 11" },
  desktop: { supported: true, view: false, control: false },
  browser: { supported: true, read: false, supports_shared_tabs: true, allowed_origins: [] },
};

function panel(changes: Record<string, unknown> = {}): string {
  const device = { ...computer, ...changes };
  const context = createContext({
    device,
    devicesList: [device],
    escapeHtml: (value: unknown) => escapeHtml(String(value ?? "")),
  });
  new Script(DASHBOARD_PAGE_RENDER_SCRIPT + DASHBOARD_DEVICE_HEALTH_SCRIPT).runInContext(context);
  return new Script("renderDevicePanel(device)").runInContext(context) as string;
}

describe("device panel", () => {
  test("puts what the AI may do before status and technical details", () => {
    const html = panel();
    const order = ["What your AI may do here", ">Status<", "Technical details", "Remove device"];
    const positions = order.map((text) => html.indexOf(text));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(html).toContain('<option value="operations" selected>');
  });

  test("shows a custom permission set as custom instead of the first level", () => {
    const html = panel({ profile: "custom" });
    expect(html).toContain('<option value="custom" selected>Custom</option>');
    expect(html).not.toContain('<option value="read-only" selected>');
  });

  test("offers site rules only while browser access is on", () => {
    expect(panel()).not.toContain("browser-site-mode-agt_1");
    const read = { ...computer.browser, read: true };
    expect(panel({ browser: read })).toContain("browser-site-mode-agt_1");
    expect(panel({ browser: read, status: "revoked" })).not.toContain("browser-site-mode-agt_1");
    const shared = panel({ browser: { ...read, allowed_origins: ["shared-tabs"] } });
    expect(shared).toContain('id="browser-advanced-agt_1" hidden');
    const listed = panel({ browser: { ...read, allowed_origins: ["https://<b>.test"] } });
    expect(listed).toContain("https://&lt;b&gt;.test");
    expect(listed).not.toContain('id="browser-advanced-agt_1" hidden');
  });

  test("gives the update command once and not when the device updates itself", () => {
    const command = '<code id="auto-update-cmd-agt_1">ssh-mcp-pro-agent update auto-enable';
    expect(panel().split(command)).toHaveLength(2);
    const health = { automaticUpdates: true, launchMode: "supervised" };
    expect(panel({ runtime_health: health })).not.toContain(command);
    expect(panel({ runtime_health: { ...health, launchMode: "standalone" } })).toContain(
      "Automatic updates are paused",
    );
  });

  test("locks every setting of a revoked device but still lets it be removed", () => {
    const html = panel({ status: "revoked", isLiveConnected: false });
    expect(html.match(/<select[^>]* disabled>/g)).toHaveLength(3);
    expect(html).toMatch(/onclick="removeDevice[^>]*">Remove device/);
  });

  test("a redraw keeps open panels, and the usage counter opens the usage numbers", () => {
    const html = renderDashboardHtml(
      Buffer.from(JSON.stringify({ id: "google:x", provider: "google" })).toString("base64"),
      JSON.stringify("https://mcp.example.invalid/mcp"),
      JSON.stringify("https://mcp.example.invalid"),
    );
    expect(html).toContain("details[data-keep][open]");
    expect(html).toContain('class="sidebar-usage-widget" onclick="openUsage()"');
    expect(html).not.toContain(".card:hover{");
  });
});
