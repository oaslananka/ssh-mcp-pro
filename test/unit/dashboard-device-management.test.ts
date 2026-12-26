import { Script, createContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { DASHBOARD_DEVICE_MANAGEMENT_SCRIPT } from "../../src/remote/web-dashboard-device-management-script.js";

const sample = { id: "agt_sample", alias: "Test workstation", status: "offline" };
const response = (body: unknown, status = 200) => Response.json(body, { status });
function fixture() {
  const dialog = { showModal: vi.fn(), close: vi.fn() };
  const button = () => ({ disabled: false, textContent: "", hidden: false, focus: vi.fn() });
  const elements = {
    deviceActionDialog: dialog,
    deviceActionTitle: button(),
    deviceActionDescription: button(),
    deviceActionFeedback: button(),
    deviceActionConfirm: button(),
    deviceActionCancel: button(),
    deviceNotice: button(),
    "browser-origins-agt_sample": { value: "https://example.com" },
    "browser-advanced-agt_sample": { hidden: true },
  };
  const fetch = vi.fn<typeof globalThis.fetch>();
  const context = createContext({
    document: { getElementById: (id: keyof typeof elements) => elements[id] },
    console: { error: vi.fn() },
    devicesList: [sample],
    devicesLoaded: true,
    devicesError: "",
    deviceNotice: "",
    deviceLoadGeneration: 0,
    activeTab: "devices",
    renderApp: vi.fn(),
    fetch,
    navigator: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
  });
  new Script(DASHBOARD_DEVICE_MANAGEMENT_SCRIPT).runInContext(context);
  return {
    fetch,
    context,
    elements,
    run: <T = unknown>(source: string): T => new Script(source).runInContext(context) as T,
  };
}

describe("device management browser workflow", () => {
  test("cancels without mutation and confirms exact deletion with a fresh list", async () => {
    const f = fixture();
    f.run("removeDevice('agt_sample')");
    expect(f.elements.deviceActionTitle.textContent).toBe("Remove Test workstation?");
    expect(f.elements.deviceActionDescription.textContent).toContain(
      "Files on the computer are not deleted",
    );
    f.run("cancelDeviceAction()");
    expect(f.fetch).not.toHaveBeenCalled();
    f.run("removeDevice('agt_sample')");
    f.fetch.mockResolvedValueOnce(response({ removed: true, agent_id: sample.id }));
    f.fetch.mockResolvedValueOnce(response({ devices: [] }));
    await f.run<Promise<void>>("confirmDeviceAction()");
    expect(f.fetch).toHaveBeenNthCalledWith(1, "/api/dashboard/devices/agt_sample", {
      method: "DELETE",
      headers: { "X-SSH-MCP-Dashboard": "1" },
    });
    expect(f.context.devicesList).toEqual([]);
    expect(f.context.deviceNotice).toBe("Test workstation was removed.");
    expect(f.elements.deviceActionDialog.close).toHaveBeenCalledTimes(2);
    expect(f.elements.deviceNotice.focus).toHaveBeenCalledOnce();
  });

  test("does not accept a false success, retains an actionable error and allows retry", async () => {
    const f = fixture();
    f.run("removeDevice('agt_sample')");
    f.fetch.mockResolvedValueOnce(response({ removed: true, agent_id: "wrong" }));
    f.fetch.mockResolvedValueOnce(response({ devices: [sample] }));
    await f.run<Promise<void>>("confirmDeviceAction()");
    expect(f.context.deviceNotice).toBe("");
    expect(f.elements.deviceActionFeedback.hidden).toBe(false);
    expect(f.elements.deviceActionFeedback.textContent).toContain("did not confirm");
    expect(f.elements.deviceActionConfirm.disabled).toBe(false);
    expect(f.elements.deviceActionDialog.close).not.toHaveBeenCalled();
    f.fetch.mockResolvedValueOnce(response({ removed: true, agent_id: sample.id }));
    f.fetch.mockResolvedValueOnce(response({ devices: [] }));
    await f.run<Promise<void>>("confirmDeviceAction()");
    expect(f.context.devicesList).toEqual([]);
  });

  test("checks inventory when a removal response is lost, without issuing another deletion", async () => {
    const f = fixture();
    f.run("removeDevice('agt_sample')");
    f.fetch.mockRejectedValueOnce(new Error("Connection lost"));
    f.fetch.mockResolvedValueOnce(response({ devices: [] }));
    await f.run<Promise<void>>("confirmDeviceAction()");
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.context.deviceNotice).toBe("Test workstation is no longer in your device list.");
    expect(f.elements.deviceActionDialog.close).toHaveBeenCalledOnce();
  });

  test("ignores out-of-order inventory responses and does not interpret malformed data as empty", async () => {
    const f = fixture();
    let finish!: (value: Response) => void;
    f.fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const old = f.run<Promise<boolean>>("loadDevices()");
    f.fetch.mockResolvedValueOnce(response({ devices: [] }));
    await f.run<Promise<boolean>>("loadDevices()");
    finish(response({ devices: [sample] }));
    expect(await old).toBe(false);
    expect(f.context.devicesList).toEqual([]);
    f.fetch.mockResolvedValueOnce(response({ error: "missing list" }));
    expect(await f.run<Promise<boolean>>("loadDevices()")).toBe(false);
    expect(f.context.devicesError).toBe("unavailable");
  });

  test("distinguishes a saved permission profile from verified application", async () => {
    const f = fixture();
    const device = { ...sample, profile: "operations", policy_application_state: "pending" };
    f.fetch.mockResolvedValueOnce(response({ device }));
    f.fetch.mockResolvedValueOnce(response({ devices: [device] }));
    await f.run<Promise<void>>("changePolicy('agt_sample', 'operations')");
    expect(f.context.deviceNotice).toBe(
      "Permission profile saved on the server. Device application is not yet verified.",
    );
    const verified = { ...device, policy_application_state: "applied" };
    f.fetch.mockResolvedValueOnce(response({ device: verified }));
    f.fetch.mockResolvedValueOnce(response({ devices: [verified] }));
    await f.run<Promise<void>>("changePolicy('agt_sample', 'operations')");
    expect(f.context.deviceNotice).toBe("Permission profile updated and verified on the device.");
  });

  test("switches to the shared-tab setting only after the server confirms it", async () => {
    const f = fixture();
    const before = { ...sample, browser: { supports_shared_tabs: true, read: true } };
    const after = {
      ...sample,
      browser: { supports_shared_tabs: true, read: true, allowed_origins: ["shared-tabs"] },
    };
    f.run("devicesList = [" + JSON.stringify(before) + "]");
    f.fetch.mockResolvedValueOnce(response({ device: after }));
    f.fetch.mockResolvedValueOnce(response({ devices: [after] }));
    await f.run<Promise<void>>("changeBrowserSiteMode('agt_sample', 'shared')");
    expect(f.fetch).toHaveBeenNthCalledWith(
      1,
      "/api/dashboard/devices/agt_sample",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ allowBrowserOrigins: ["shared-tabs"] }),
      }),
    );
    expect(f.context.deviceNotice).toContain("Any explicitly shared tab");
    f.run("changeBrowserSiteMode('agt_sample', 'restricted')");
    expect(f.elements["browser-advanced-agt_sample"].hidden).toBe(false);
  });

  test("rejects unconfirmed broad-site policy and does not lie about the result", async () => {
    const f = fixture();
    f.run(
      "devicesList = [" +
        JSON.stringify({
          ...sample,
          browser: { supports_shared_tabs: true, read: true },
        }) +
        "]",
    );
    f.fetch.mockResolvedValueOnce(
      response({
        device: { ...sample, browser: { read: true, allowed_origins: [] } },
      }),
    );
    f.fetch.mockResolvedValueOnce(response({ devices: [] }));
    await f.run<Promise<void>>("changeBrowserSiteMode('agt_sample', 'shared')");
    expect(f.context.deviceNotice).toContain("Could not update browser site access");
  });

  test("a confirmation closes by itself, a problem stays until it is closed", () => {
    const f = fixture();
    const timers: Array<() => void> = [];
    f.context.clearTimeout = vi.fn();
    f.context.setTimeout = (callback: () => void) => timers.push(callback);
    f.context.deviceNotice = "Desktop access turned off.";
    f.run("expireDeviceNotice()");
    expect(timers).toHaveLength(1);
    timers[0]?.();
    expect(f.context.deviceNotice).toBe("");
    expect(f.elements.deviceNotice.hidden).toBe(true);
    f.context.deviceNotice = "Could not save allowed browser sites.";
    f.run("expireDeviceNotice()");
    expect(timers).toHaveLength(1);
    f.run("closeDeviceNotice()");
    expect(f.context.deviceNotice).toBe("");
  });

  test("Refresh shows that it is working and records when the list was checked", async () => {
    const f = fixture();
    const button = { disabled: false, textContent: "Refresh" };
    f.context.button = button;
    f.fetch.mockResolvedValueOnce(response({ devices: [sample] }));
    const pending = f.run<Promise<void>>("refreshDevices(button)");
    expect(button).toEqual({ disabled: true, textContent: "Checking…" });
    await f.run<Promise<void>>("refreshDevices(button)");
    await pending;
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(f.context.devicesCheckedAt).not.toBe("");
    expect(f.context.renderApp).toHaveBeenCalled();
  });

  test("does not claim allowed sites were saved when the browser is off", async () => {
    const f = fixture();
    const device = { ...sample, browser: { read: false, allowed_origins: [] } };
    f.fetch.mockResolvedValueOnce(response({ device }));
    f.fetch.mockResolvedValueOnce(response({ devices: [device] }));
    await f.run<Promise<void>>("saveBrowserOrigins('agt_sample')");
    expect(f.context.deviceNotice).toContain("Could not save allowed browser sites");
  });

  test("reports the canonical saved count and confirms clearing only with an empty list", async () => {
    const f = fixture();
    f.elements["browser-origins-agt_sample"].value = "HTTPS://Example.com/\nhttps://example.com";
    const device = { ...sample, browser: { read: true, allowed_origins: ["https://example.com"] } };
    f.fetch.mockResolvedValueOnce(response({ device }));
    f.fetch.mockResolvedValueOnce(response({ devices: [device] }));
    await f.run<Promise<void>>("saveBrowserOrigins('agt_sample')");
    expect(f.context.deviceNotice).toBe("Allowed browser sites updated (1).");
    f.elements["browser-origins-agt_sample"].value = "";
    f.fetch.mockResolvedValueOnce(response({ device }));
    f.fetch.mockResolvedValueOnce(response({ devices: [device] }));
    await f.run<Promise<void>>("saveBrowserOrigins('agt_sample')");
    expect(f.context.deviceNotice).toContain("Could not save allowed browser sites");
    const cleared = { ...device, browser: { read: true, allowed_origins: [] } };
    f.fetch.mockResolvedValueOnce(response({ device: cleared }));
    f.fetch.mockResolvedValueOnce(response({ devices: [cleared] }));
    await f.run<Promise<void>>("saveBrowserOrigins('agt_sample')");
    expect(f.context.deviceNotice).toBe("Allowed browser sites cleared (all sites denied).");
  });

  test("locks duplicate confirmation while a request is pending", async () => {
    const f = fixture();
    f.run("removeDevice('agt_sample')");
    let finish!: (value: Response) => void;
    f.fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = f.run<Promise<void>>("confirmDeviceAction()");
    expect(f.elements.deviceActionConfirm.disabled).toBe(true);
    await f.run<Promise<void>>("confirmDeviceAction()");
    f.run("cancelDeviceAction()");
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(f.elements.deviceActionDialog.close).not.toHaveBeenCalled();
    f.fetch.mockResolvedValueOnce(response({ devices: [] }));
    finish(response({ removed: true, agent_id: sample.id }));
    await pending;
    expect(f.context.devicesList).toEqual([]);
  });
});
