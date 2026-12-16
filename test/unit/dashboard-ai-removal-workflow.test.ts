import { Script, createContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { escape as escapeHtml } from "html-escaper";
import { DASHBOARD_AI_CLIENT_SCRIPT } from "../../src/remote/web-dashboard-ai-client-script.js";
import { DASHBOARD_AI_REMOVAL_SCRIPT } from "../../src/remote/web-dashboard-ai-removal-script.js";
const active = {
  id: "con_active",
  clientId: "client_fixture",
  clientName: "Connected AI",
  status: "active",
  deviceIds: ["agt_fixture"],
  redirectHosts: ["example.test"],
  renewableGrants: 1,
  pendingAuthorizations: 0,
  lastTokenAt: "2026-12-16T00:00:00.000Z",
};
const revoked = {
  id: "con_revoked",
  clientName: "Old <AI>",
  status: "revoked",
  deviceIds: [],
  redirectHosts: ["long.example.test", "another.example.test"],
};
const inventory = (connections: unknown[]) =>
  Response.json({ clients: [], connections, strictVisibility: true });
function fixture() {
  const button = () => ({ textContent: "", hidden: false, disabled: false, focus: vi.fn() });
  const elements = {
    aiRemoveDialog: { showModal: vi.fn(), close: vi.fn() },
    aiRemoveTitle: button(),
    aiRemoveDescription: button(),
    aiRemoveFeedback: button(),
    aiRemoveConfirm: button(),
    aiRemoveCancel: button(),
    aiClientNotice: button(),
    tabContent: { innerHTML: "" },
  };
  const fetch = vi.fn<typeof globalThis.fetch>();
  const context = createContext({
    document: {
      getElementById: (id: keyof typeof elements) => elements[id],
      querySelector: () => ({ checked: true }),
      querySelectorAll: () => [],
    },
    window: { confirm: vi.fn().mockReturnValue(true) },
    console: { error: vi.fn() },
    currentUser: { provider: "github" },
    aiClientsList: [],
    aiConnectionsList: [revoked, active],
    aiClientsLoaded: true,
    aiClientsError: "",
    aiHistoryOpen: false,
    aiOAuthOpen: false,
    aiOAuthHistoryOpen: false,
    aiLoadGeneration: 0,
    aiClientNotice: "",
    strictVisibilityEnabled: true,
    shellToolsEnabled: false,
    activeTab: "ai-clients",
    devicesError: "",
    devicesList: [
      { id: "agt_fixture", alias: "Fixture PC", isLiveConnected: true, profile: "read-only" },
    ],
    loadDevices: vi.fn().mockResolvedValue(true),
    escapeHtml,
    fetch,
  });
  new Script(DASHBOARD_AI_CLIENT_SCRIPT + DASHBOARD_AI_REMOVAL_SCRIPT).runInContext(context);
  return {
    fetch,
    context,
    elements,
    run: <T = unknown>(source: string): T => new Script(source).runInContext(context) as T,
  };
}

describe("AI connection removal in the dashboard", () => {
  test("shows active permissions once, with compact collapsed disconnected history and escaped labels", () => {
    const f = fixture();
    const page = f.run<string>("renderAiConnectionCards()");
    expect(page).toContain('aria-label="Active AI connections"');
    expect(page).toContain('id="aiConnectionHistory" ontoggle=');
    expect(page).toContain("Disconnected connections (1)");
    expect(page).toContain("Old &lt;AI&gt;");
    expect(page).toContain("Redirect hosts (2)");
    // One "All my devices" choice plus one device choice for the active connection.
    expect(page.split('type="checkbox"')).toHaveLength(3);
    expect(page).toContain("All my devices");
    expect(page.split("Fixture PC")).toHaveLength(2);
    expect(page).toContain('data-connection-id="con_revoked"');
    expect(page).not.toContain('data-connection-id="con_active"');
    f.run("openAiRemoveDialog('con_active')");
    expect(f.elements.aiRemoveDialog.showModal).not.toHaveBeenCalled();
  });

  test("groups recognized provider callbacks without merging independent grants", () => {
    const f = fixture();
    f.context.aiConnectionsList = [
      {
        ...active,
        id: "con_one",
        clientName: "Claude Web",
        providerGroup: "claude",
        renewableGrants: 1,
        deviceIds: ["agt_fixture"],
      },
      {
        ...active,
        id: "con_two",
        clientName: "Claude Desktop",
        providerGroup: "claude",
        renewableGrants: 0,
        deviceIds: [],
      },
      { ...active, id: "con_unknown", clientName: "Claude", renewableGrants: 0 },
    ];
    const page = f.run<string>("renderAiConnectionCards()");
    expect(page.match(/class="card ai-provider-group"/g)).toHaveLength(1);
    expect(page).toContain("1 connection · 1 renewable");
    expect(page).not.toContain("Manage device access for all 2 connections");
    expect(page).toContain("Connections needing attention (2)");
    expect(page).toContain("Reconnect needed");
    expect(page).toContain("Last tool activity: Not recorded");
    expect(page).not.toContain('data-group-device="claude"');
  });

  test("separates abandoned, pending and expired OAuth from renewable connections", () => {
    const f = fixture();
    f.context.aiConnectionsList = [
      {
        ...active,
        id: "con_redeemed",
        providerGroup: "chatgpt",
        renewableGrants: 1,
      },
      {
        ...active,
        id: "con_pending",
        providerGroup: "chatgpt",
        renewableGrants: 0,
        pendingAuthorizations: 1,
        lastTokenAt: undefined,
        clientName: "Pending <ChatGPT>",
      },
      {
        ...active,
        id: "con_abandoned",
        providerGroup: "chatgpt",
        renewableGrants: 0,
        pendingAuthorizations: 0,
        lastTokenAt: undefined,
        clientName: "Abandoned",
      },
      {
        ...active,
        id: "con_expired",
        providerGroup: "chatgpt",
        renewableGrants: 0,
        pendingAuthorizations: 0,
        clientName: "Expired token",
      },
    ];
    const page = f.run<string>("renderAiConnectionCards()");
    expect(page.match(/class="card ai-provider-group"/g)).toHaveLength(1);
    expect(page).toContain("1 connection · 1 renewable");
    expect(page).toContain("Connections needing attention (3)");
    expect(page).toContain("Authorization not yet completed");
    expect(page).toContain("Setup never completed");
    expect(page).toContain("Reconnect needed");
    expect(page).toContain("Pending &lt;ChatGPT&gt;");
    expect(page).toContain("Short-lived access tokens may remain valid");
    expect(page).not.toContain("Manage device access for all 4 connections");
    // Each unresolved entry has only an explicit disconnect action, not an automatic revoke.
    expect(page.match(/Disconnect this entry/g)).toHaveLength(3);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  test("provider-wide device change never includes pending or non-renewable grants", async () => {
    const f = fixture();
    const connections = [
      { ...active, id: "con_renew_1", providerGroup: "claude", renewableGrants: 1 },
      { ...active, id: "con_renew_2", providerGroup: "claude", renewableGrants: 1 },
      {
        ...active,
        id: "con_pending",
        providerGroup: "claude",
        renewableGrants: 0,
        pendingAuthorizations: 1,
        lastTokenAt: undefined,
      },
    ];
    f.context.aiConnectionsList = connections;
    f.fetch.mockResolvedValueOnce(Response.json({ updated: true, connectionCount: 2 }));
    f.fetch.mockResolvedValueOnce(inventory(connections));
    await f.run<Promise<void>>("saveProviderDevices('claude')");
    const call = f.fetch.mock.calls[0];
    expect(call?.[0]).toBe("/api/dashboard/ai-provider-devices");
    const body = JSON.parse(String(call?.[1]?.body));
    expect(body.connectionIds).toEqual(["con_renew_1", "con_renew_2"]);
    expect(body.allDevices).toBe(true);
    expect(f.context.aiClientNotice).toContain("2 connections");
  });

  test("does not equate same-name clients with the same registration", () => {
    const f = fixture();
    f.context.aiConnectionsList = [
      active,
      { ...active, id: "con_imitation", clientId: "different_client" },
    ];
    expect(f.run<string>("renderAiConnectionCards()")).not.toContain(
      "connections using this registration",
    );
    f.context.aiConnectionsList.push({ ...active, id: "con_second" });
    expect(
      f.run<string>("renderAiConnectionCards()").match(/2 connections using this registration/gu),
    ).toHaveLength(2);
  });

  test("cancels safely and removes the exact revoked connection after a confirmed response", async () => {
    const f = fixture();
    f.run("openAiRemoveDialog('con_revoked')");
    expect(f.elements.aiRemoveTitle.textContent).toBe("Remove Old <AI>?");
    f.run("cancelAiRemove()");
    expect(f.fetch).not.toHaveBeenCalled();
    f.run("openAiRemoveDialog('con_revoked')");
    f.fetch.mockResolvedValueOnce(Response.json({ removed: true, connectionId: revoked.id }));
    f.fetch.mockResolvedValueOnce(inventory([active]));
    await f.run<Promise<void>>("confirmAiRemove()");
    expect(f.fetch).toHaveBeenNthCalledWith(1, "/api/dashboard/ai-connections/con_revoked", {
      method: "DELETE",
      headers: { "X-SSH-MCP-Dashboard": "1" },
    });
    expect(f.context.aiConnectionsList).toEqual([active]);
    expect(f.context.aiClientNotice).toContain("connection removed");
    expect(f.elements.tabContent.innerHTML).not.toContain("Disconnected connections");
  });

  test("reports an unconfirmed removal, keeps the modal usable and supports retry", async () => {
    const f = fixture();
    f.run("openAiRemoveDialog('con_revoked')");
    f.fetch.mockResolvedValueOnce(Response.json({ removed: true, connectionId: active.id }));
    f.fetch.mockResolvedValueOnce(inventory([revoked, active]));
    await f.run<Promise<void>>("confirmAiRemove()");
    expect(f.elements.aiRemoveFeedback.hidden).toBe(false);
    expect(f.elements.aiRemoveFeedback.textContent).toContain("did not confirm removal");
    expect(f.elements.aiRemoveDialog.close).not.toHaveBeenCalled();
    expect(f.elements.aiRemoveConfirm.disabled).toBe(false);
    f.fetch.mockResolvedValueOnce(Response.json({ removed: true, connectionId: revoked.id }));
    f.fetch.mockResolvedValueOnce(inventory([active]));
    await f.run<Promise<void>>("confirmAiRemove()");
    expect(f.context.aiConnectionsList).toEqual([active]);
  });

  test("reconciles a lost response instead of repeating the mutation", async () => {
    const f = fixture();
    f.run("openAiRemoveDialog('con_revoked')");
    f.fetch.mockRejectedValueOnce(new Error("network error"));
    f.fetch.mockResolvedValueOnce(inventory([active]));
    await f.run<Promise<void>>("confirmAiRemove()");
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.context.aiClientNotice).toContain("no longer in your connection list");
    expect(f.elements.aiRemoveDialog.close).toHaveBeenCalledOnce();
  });

  test("removes inactive OAuth history only, while retaining active client and connection", async () => {
    const f = fixture();
    const oldClient = {
      clientId: "cli_old",
      clientName: "Google",
      activeGrants: 0,
      canRemove: true,
    };
    const liveClient = {
      clientId: "cli_active",
      clientName: "ChatGPT",
      activeGrants: 1,
      canRemove: false,
    };
    f.context.aiClientsList = [oldClient, liveClient];
    const page = f.run<string>("renderAiClientsPanel()");
    expect(page).toContain("Inactive OAuth history (1)");
    expect(page).toContain('data-client-id="cli_old"');
    expect(page).not.toContain('data-client-id="cli_active"');
    f.run("openOAuthRemoveDialog('cli_active')");
    expect(f.elements.aiRemoveDialog.showModal).not.toHaveBeenCalled();
    f.run("openOAuthRemoveDialog('cli_old')");
    expect(f.elements.aiRemoveTitle.textContent).toBe("Remove Google OAuth history?");
    f.fetch.mockResolvedValueOnce(Response.json({ removed: true, clientId: oldClient.clientId }));
    f.fetch.mockResolvedValueOnce(
      Response.json({
        clients: [liveClient],
        connections: [active, revoked],
        strictVisibility: true,
      }),
    );
    await f.run<Promise<void>>("confirmAiRemove()");
    expect(f.fetch).toHaveBeenNthCalledWith(1, "/api/dashboard/ai-clients/cli_old", {
      method: "DELETE",
      headers: { "X-SSH-MCP-Dashboard": "1" },
    });
    expect(f.context.aiClientsList).toEqual([liveClient]);
    expect(f.context.aiConnectionsList).toEqual([active, revoked]);
    expect(f.elements.tabContent.innerHTML).not.toContain("Inactive OAuth history");
  });

  test("rejects stale inventory and locks duplicate confirmations", async () => {
    const f = fixture();
    let finish!: (response: Response) => void;
    f.fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const stale = f.run<Promise<boolean>>("loadAiClients()");
    f.run("openAiRemoveDialog('con_revoked')");
    let confirm!: (response: Response) => void;
    f.fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          confirm = resolve;
        }),
    );
    const pending = f.run<Promise<void>>("confirmAiRemove()");
    await f.run<Promise<void>>("confirmAiRemove()");
    f.run("cancelAiRemove()");
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.elements.aiRemoveConfirm.disabled).toBe(true);
    f.fetch.mockResolvedValueOnce(inventory([active]));
    confirm(Response.json({ removed: true, connectionId: revoked.id }));
    await pending;
    finish(inventory([revoked, active]));
    expect(await stale).toBe(false);
    expect(f.context.aiConnectionsList).toEqual([active]);
  });
});
