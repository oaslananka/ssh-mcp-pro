import { createContext, Script } from "node:vm";
import { describe, expect, test } from "vitest";
import { escape as escapeHtml } from "html-escaper";
import { DASHBOARD_DEVICE_HEALTH_SCRIPT } from "../../src/remote/web-dashboard-device-health-script.js";
import { DASHBOARD_PAGE_RENDER_SCRIPT } from "../../src/remote/web-dashboard-page-render-script.js";

function render(platform: string, status = "offline", isLiveConnected = false) {
  const context = createContext({
    activeTab: "devices",
    devicesLoaded: true,
    devicesError: "",
    strictVisibilityEnabled: true,
    shellToolsEnabled: false,
    devicesList: [
      {
        id: "agt_sample",
        alias: "Workstation",
        status,
        isLiveConnected,
        host_metadata: { platform },
      },
    ],
    escapeHtml: (value: unknown) => escapeHtml(String(value ?? "")),
  });
  new Script(DASHBOARD_PAGE_RENDER_SCRIPT + DASHBOARD_DEVICE_HEALTH_SCRIPT).runInContext(context);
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

test("places each linked or independent browser exactly once and omits machine setup for browsers", () => {
  const context = createContext({
    activeTab: "devices",
    devicesLoaded: true,
    devicesError: "",
    strictVisibilityEnabled: true,
    shellToolsEnabled: false,
    devicesList: [
      {
        id: "agt_browser_first",
        alias: "Edge Work",
        browserProfile: { family: "Edge", computerId: "agt_win" },
        status: "online",
        isLiveConnected: true,
        aiConnections: [{ id: "c1", name: "Claude", defaultBrowser: true }],
      },
      { id: "agt_win", alias: "AMD2700X", status: "offline", host_metadata: { platform: "win32" } },
      {
        id: "agt_browser_second",
        alias: "Personal",
        browserProfile: { family: "Firefox", computerId: null },
        status: "offline",
      },
    ],
    escapeHtml: (value: unknown) => escapeHtml(String(value ?? "")),
  });
  new Script(DASHBOARD_PAGE_RENDER_SCRIPT + DASHBOARD_DEVICE_HEALTH_SCRIPT).runInContext(context);
  const html = new Script("renderTabContent()").runInContext(context) as string;
  expect(html.match(/class="device-entry( is-browser)?"/g)).toHaveLength(3);
  expect(html.match(/class="device-entry is-browser"/g)).toHaveLength(2);
  expect(html.indexOf("AMD2700X")).toBeLessThan(html.indexOf("Edge Work"));
  expect(html.indexOf("Edge Work")).toBeLessThan(html.indexOf("Independent browsers"));
  expect(html.indexOf("Independent browsers")).toBeLessThan(html.indexOf("Personal"));
  expect(html).toContain("Default for Claude");
  expect(html).toContain("Revoke computer and browsers");
  expect(html).not.toContain("desktop-agt_browser_first");
});
