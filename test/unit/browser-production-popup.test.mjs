import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const selectedTab = { id: 7, active: true, incognito: false, url: "https://fixture.example/page" };
let elements;
let listeners;
let query;
let sendMessage;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  elements = new Map();
  listeners = new Map();
  query = vi.fn(async () => [selectedTab]);
  sendMessage = vi.fn(async () => ({ ok: true, active: false, agentConnected: true }));
  vi.stubGlobal("document", {
    getElementById(id) {
      const element = {
        textContent: "",
        hidden: id === "directLink",
        checked: false,
        addEventListener(type, callback) {
          if (type === "click") listeners.set(id, callback);
        },
      };
      elements.set(id, element);
      return element;
    },
  });
  vi.stubGlobal("browser", { tabs: { query }, runtime: { sendMessage } });
  await import("../../apps/browser-extension/prod/popup.js");
  sendMessage.mockClear();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function pressShare(isTrusted = true) {
  listeners.get("shareBtn")({ isTrusted });
}

describe("production popup selection", () => {
  test.each([
    ["direct/pair.js", false],
    ["moz-extension://fixture/direct/pair.js", false],
    ["moz-extension://other/direct/pair.js", true],
  ])("detects the bundled agent tabs link for %s", async (path, hidden) => {
    expect(elements.get("directLink").hidden).toBe(true);
    vi.resetModules();
    globalThis.browser.runtime.getManifest = () => ({ content_scripts: [{ js: [path] }] });
    globalThis.browser.runtime.getURL = (file) => "moz-extension://fixture/" + file;
    await import("../../apps/browser-extension/prod/popup.js");
    expect(elements.get("directLink").hidden).toBe(hidden);
  });
  test("explains the companion and links to public setup without extra permissions", () => {
    const html = readFileSync("apps/browser-extension/prod/popup.html", "utf8");
    expect(html.replace(/\s+/gu, " ")).toContain(
      "Share this tab with ChatGPT, Claude, Gemini or another connected AI assistant",
    );
    expect(html).toContain('href="https://ssh-mcp-pro.oaslananka.dev/browser-setup"');
    expect(html).toMatch(/target="_blank"\s+rel="noopener noreferrer"/u);
    expect(html).toContain("New here? Setup guide");
    expect(html).not.toContain("Session limit");
  });
  test("shows setup guidance and disables sharing while the agent is offline", async () => {
    sendMessage.mockResolvedValueOnce({ ok: true, active: false, agentConnected: false });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(elements.get("shareBtn").disabled).toBe(true);
    expect(elements.get("modeChoice").hidden).toBe(true);
    expect(elements.get("shareHint").hidden).toBe(false);

    sendMessage.mockResolvedValueOnce({ ok: true, active: false, agentConnected: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(elements.get("shareBtn").disabled).toBe(false);
    expect(elements.get("modeChoice").hidden).toBe(false);
    expect(elements.get("shareHint").hidden).toBe(true);
  });

  test("requires a trusted gesture and sends the exact tab selection", async () => {
    pressShare(false);
    expect(query).not.toHaveBeenCalled();
    pressShare();
    await vi.waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith({
        type: "session.share",
        tabId: 7,
        tabUrl: selectedTab.url,
        mode: "control",
      }),
    );
    expect(query).toHaveBeenCalledWith({ active: true, currentWindow: true });
  });

  test("keeps read-only as an optional choice", async () => {
    elements.get("readOnly").checked = true;
    pressShare();
    await vi.waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith({
        type: "session.share",
        tabId: 7,
        tabUrl: selectedTab.url,
        mode: "read",
      }),
    );
  });

  test.each(
    [
      [],
      [selectedTab, { ...selectedTab, id: 8 }],
      [{ ...selectedTab, incognito: true }],
      [{ ...selectedTab, active: false }],
      [{ ...selectedTab, url: undefined }],
    ].map((tabs) => [tabs]),
  )("refuses an ambiguous or unavailable selection (%j)", async (tabs) => {
    query.mockResolvedValueOnce(tabs);
    pressShare();
    await vi.waitFor(() =>
      expect(elements.get("feedback").textContent).toBe("No eligible active tab to share"),
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test("handles synchronous and asynchronous tab query errors without exposing details", async () => {
    query.mockImplementationOnce(() => {
      throw new Error("private fixture detail");
    });
    pressShare();
    await vi.waitFor(() =>
      expect(elements.get("feedback").textContent).toBe("Could not identify the selected tab"),
    );
    elements.get("feedback").textContent = "";
    query.mockRejectedValueOnce(new Error("private fixture detail"));
    pressShare();
    await vi.waitFor(() =>
      expect(elements.get("feedback").textContent).toBe("Could not identify the selected tab"),
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test("redacts unknown background errors instead of exposing local paths or credentials", async () => {
    sendMessage.mockResolvedValueOnce({
      ok: false,
      error: "Access denied at C:\\private\\secret-token.txt with bearer=test-secret",
    });
    pressShare();
    await vi.waitFor(() =>
      expect(elements.get("feedback").textContent).toContain("Could not update sharing"),
    );
    expect(elements.get("feedback").textContent).not.toContain("secret-token");
    expect(elements.get("feedback").textContent).not.toContain("bearer");
  });

  test("does not overlap slow status polls or replace a newer sharing action", async () => {
    let finishPoll;
    sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishPoll = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(
      sendMessage.mock.calls.filter(([message]) => message.type === "session.status"),
    ).toHaveLength(1);

    sendMessage.mockResolvedValueOnce({
      ok: true,
      agentConnected: true,
      active: true,
      paused: false,
      session: { title: "Synthetic tab", origin: "https://fixture.example", mode: "control" },
    });
    pressShare();
    await vi.waitFor(() =>
      expect(elements.get("shareState").textContent).toBe("Sharing (Read & Control)"),
    );
    finishPoll({ ok: true, agentConnected: false, active: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(elements.get("shareState").textContent).toBe("Sharing (Read & Control)");
    expect(elements.get("agentPill").textContent).toBe("Agent connected");
  });

  test("reports messaging failure without exposing the rejection", async () => {
    sendMessage.mockRejectedValueOnce(new Error("private fixture detail"));
    pressShare();
    await vi.waitFor(() =>
      expect(elements.get("feedback").textContent).toBe("Background worker unavailable"),
    );
  });
});

test("gives actionable missing-host guidance rather than suggesting an extension reinstall", async () => {
  sendMessage.mockResolvedValueOnce({
    ok: true,
    active: false,
    agentConnected: false,
    connectionStatus: "host_missing",
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(elements.get("agentPill").textContent).toBe("Host missing");
  expect(elements.get("shareHint").textContent).toContain("register this browser");
  expect(elements.get("shareBtn").disabled).toBe(true);
});

test.each([
  ["agent_not_enrolled", "Setup needed", "not enrolled"],
  ["bridge_disabled", "Bridge off", "browser enable"],
  ["browser_policy_disabled", "Policy off", "Manage device"],
  ["host_version_mismatch", "Update needed", "browser install"],
  ["host_acl_unsafe", "Permission check", "owner-only permissions"],
  ["agent_offline", "Agent offline", "not running"],
])("distinguishes %s from generic offline errors", async (status, pill, expectedHint) => {
  sendMessage.mockResolvedValueOnce({
    ok: true,
    active: false,
    agentConnected: false,
    connectionStatus: status,
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(elements.get("agentPill").textContent).toBe(pill);
  expect(elements.get("shareHint").textContent).toContain(expectedHint);
  expect(elements.get("shareBtn").disabled).toBe(true);
});

test("does not present a stale connected status when background polling fails", async () => {
  sendMessage.mockRejectedValueOnce(new Error("private fixture detail"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(elements.get("agentPill").textContent).toBe("Status unavailable");
  expect(elements.get("shareState").textContent).toBe("Sharing status unknown");
  expect(elements.get("shareBtn").disabled).toBe(true);
  expect(elements.get("feedback").textContent).not.toContain("private fixture");
  sendMessage.mockResolvedValueOnce({ ok: true, active: false, agentConnected: true });
  await vi.advanceTimersByTimeAsync(1000);
  expect(elements.get("agentPill").textContent).toBe("Agent connected");
  expect(elements.get("shareBtn").disabled).toBe(false);
  expect(elements.get("feedback").hidden).toBe(true);
});
