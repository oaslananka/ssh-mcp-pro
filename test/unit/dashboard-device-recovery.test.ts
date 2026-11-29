import { createContext, Script } from "node:vm";
import { describe, expect, test } from "vitest";
import { DASHBOARD_PAGE_RENDER_SCRIPT } from "../../src/remote/web-dashboard-page-render-script.js";

function render(platform: string, status = "offline", isLiveConnected = false) {
  const context = createContext({
    activeTab: "devices",
    devicesLoaded: true,
    devicesError: "",
    strictVisibilityEnabled: true,
    devicesList: [
      {
        id: "agt_sample",
        alias: "Workstation",
        status,
        isLiveConnected,
        host_metadata: { platform },
      },
    ],
    escapeHtml: (value: unknown) =>
      String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;"),
  });
  new Script(DASHBOARD_PAGE_RENDER_SCRIPT).runInContext(context);
  return new Script("renderTabContent()").runInContext(context) as string;
}

describe("offline device recovery", () => {
  test.each([
    ["win32", "Start-ScheduledTask -TaskName"],
    ["linux", "systemctl --user start ssh-mcp-pro-agent.service"],
    ["darwin", "launchctl kickstart"],
  ])("shows a copyable existing-agent recovery command for %s", (platform, command) => {
    const html = render(platform);
    expect(html).toContain("Recover connection");
    expect(html).toContain(command);
    expect(html).toContain("Copy recovery command");
    expect(html).toContain("ssh-mcp-pro-agent status");
    expect(html).toContain("cannot receive commands");
    expect(html).toContain("existing operating-system account");
    expect(html).not.toContain("ssh-mcp-pro-agent enroll");
  });

  test("Linux distinguishes user and system services", () => {
    expect(render("linux")).toContain("sudo systemctl start ssh-mcp-pro-agent.service");
  });

  test("unknown platforms get diagnostics rather than guessed service commands", () => {
    const html = render("unknown");
    expect(html).toContain("ssh-mcp-pro-agent status");
    expect(html).not.toContain("Start-ScheduledTask");
    expect(html).not.toContain("systemctl");
    expect(html).not.toContain("launchctl");
  });

  test.each([
    ["online", true],
    ["revoked", false],
    ["pending", false],
    ["offline", true],
  ])("does not offer recovery when status is %s and connected is %s", (status, connected) => {
    expect(render("win32", status, connected)).not.toContain("Recover connection");
  });
});
