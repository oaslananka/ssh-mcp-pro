import { createContext, runInContext } from "node:vm";
import { parseFragment } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";
import { describe, expect, test, vi } from "vitest";
import { renderDashboardHtml } from "../../src/remote/web-dashboard-html.js";

const fixtureEnrollmentToken = `enr_${"x".repeat(43)}`;

interface Device {
  id: string;
  isLiveConnected: boolean;
  status: string;
}
interface TestElement {
  textContent: string;
  innerHTML: string;
  value: string;
  disabled: boolean;
  hidden: boolean;
  style: { display: string };
  focus: () => void;
  parentElement?: { querySelector: (selector: string) => unknown };
}

function browserHarness(
  options: {
    local?: boolean;
    hash?: string;
    localAvailable?: boolean;
    permission?: "granted" | "prompt" | "denied";
    localReadyStalls?: boolean;
    localHandoffStalls?: boolean;
    localBusy?: boolean;
    /** What the agent answers when it cannot finish the setup. */
    localFailure?: string;
  } = {},
) {
  const nodes = new Map<string, TestElement>();
  const intervals = new Map<number, () => void>();
  const data: {
    devices: Device[];
    error: string | null;
    polls: number;
    creates: number;
    handoffs: unknown[];
    problems: unknown[];
    localFetchOptions: unknown[];
    localReadyAborted: boolean;
    localHandoffAborted: boolean;
  } = {
    devices: [],
    error: null,
    polls: 0,
    creates: 0,
    handoffs: [],
    problems: [],
    localFetchOptions: [],
    localReadyAborted: false,
    localHandoffAborted: false,
  };
  let nextTimerId = 1;
  const node = (id: string): TestElement => {
    let item = nodes.get(id);
    if (!item) {
      item = {
        textContent: "",
        innerHTML: "",
        value: id === "enrollAlias" ? "my-new-device" : id === "enrollProfile" ? "read-only" : "",
        disabled: false,
        hidden: true,
        style: { display: "none" },
        focus() {},
      };
      nodes.set(id, item);
    }
    return item;
  };
  const html = renderDashboardHtml(
    Buffer.from(
      JSON.stringify({ id: "owner-1", displayName: "Owner", provider: "github" }),
    ).toString("base64"),
    JSON.stringify("https://example.test/mcp"),
    JSON.stringify("https://example.test"),
  );
  const openingScript = "<script>";
  const start = html.indexOf(openingScript);
  const end = html.indexOf("</script>", start + openingScript.length);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const script = html.slice(start + openingScript.length, end);
  const localState = "a".repeat(43);
  const locationSearch = options.local
    ? "?local_enroll_port=42712&local_enroll_state=" + localState + "&local_enroll_alias=local-wsl"
    : "";
  const stored = new Map<string, string>();
  const clipboard = vi.fn(async (_text: string) => {});
  const context = createContext({
    window: {
      location: { search: locationSearch, pathname: "/dashboard", hash: options.hash },
      history: { replaceState() {} },
      sessionStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => {
          stored.set(key, value);
        },
        removeItem: (key: string) => {
          stored.delete(key);
        },
      },
    },
    URLSearchParams,
    Date,
    AbortController,
    setTimeout,
    clearTimeout,

    atob: (value: string) => Buffer.from(value, "base64").toString("utf8"),
    document: {
      getElementById: node,
      querySelector: () => ({ focus() {} }),
    },
    setInterval(callback: () => void, duration: number) {
      expect(duration).toBeGreaterThanOrEqual(1_000);
      const id = nextTimerId++;
      intervals.set(id, callback);
      return id;
    },
    clearInterval(id: number) {
      intervals.delete(id);
    },
    fetch: async (url: string, init?: RequestInit) => {
      if (url === "http://127.0.0.1:42712/ready") {
        data.localFetchOptions.push(init);
        if (options.localReadyStalls) {
          return new Promise((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              data.localReadyAborted = true;
              reject(new Error("Local callback aborted"));
            });
          });
        }
        if (options.localBusy) return { ok: false, status: 409 };
        return {
          ok: options.localAvailable !== false,
          status: options.localAvailable !== false ? 204 : 503,
        };
      }
      if (url === "http://127.0.0.1:42712/enroll") {
        data.localFetchOptions.push(init);
        if (options.localHandoffStalls) {
          return new Promise((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              data.localHandoffAborted = true;
              reject(new Error("Local enrollment handoff aborted"));
            });
          });
        }
        data.handoffs.push(JSON.parse(String(init?.body)));
        const failure = options.localFailure;
        if (failure !== undefined) return { ok: false, status: 502, text: async () => failure };
        return { ok: true, status: 200 };
      }

      if (url === "/api/dashboard/devices/setup-problem") {
        data.problems.push(JSON.parse(String(init?.body)));
        return { ok: true, status: 200 };
      }
      if (url === "/api/dashboard/devices/enroll") {
        data.creates += 1;
        if (data.error)
          return { ok: false, status: 409, json: async () => ({ error: data.error }) };
        return {
          ok: true,
          status: 201,
          json: async () => ({
            agent_id: "agent-new",
            enrollment_token: fixtureEnrollmentToken,
            commands: { linux: "linux command", windows: "windows command", npm: "npm command" },
          }),
        };
      }
      if (url === "/api/dashboard/devices") {
        data.polls += 1;
        return { ok: true, status: 200, json: async () => ({ devices: data.devices }) };
      }
      throw new Error("Unexpected browser API: " + url);
    },
    console: { error() {} },
    alert: (message: string) => {
      throw new Error("Unexpected alert: " + message);
    },
    navigator: {
      clipboard: { writeText: clipboard },
      permissions: {
        query: async ({ name }: { name: string }) => {
          expect(name).toBe("loopback-network");
          return { state: options.permission ?? "prompt" };
        },
      },
    },
  });
  runInContext(script, context, { timeout: 1_000 });

  return {
    data,
    node,
    intervals,
    clipboard,
    run: (code: string) => runInContext(code, context, { timeout: 1_000 }) as Promise<void>,
  };
}

describe("Dashboard same-device browser enrollment", () => {
  test("shows only the approval for the waiting computer, with its name filled in", () => {
    const page = browserHarness({ local: true });
    const html = String(page.run("renderTabContent()"));
    expect(html).toContain("Approve this computer");
    expect(html).toContain('id="enrollAlias" class="input" type="text" value="local-wsl"');
    expect(html).toContain('id="enrollProfile"');
    expect(html).toContain('id="enrollShareActiveApps"');
    // Nothing that reads as "install it again" or as an advanced path.
    expect(html).not.toContain("Another computer without a browser");
    expect(html).not.toContain("Connect a new device");
    expect(html).not.toContain("Which operating system");
    expect(html).not.toContain("install-agent");
  });

  test("leaves nothing to press again once the computer is approved", async () => {
    const page = browserHarness({ local: true });
    page.node("generateEnrollmentButton").style.display = "inline-block";
    await page.run("generateEnrollment()");
    expect(page.data.handoffs).toHaveLength(1);
    expect(page.node("generateEnrollmentButton").style.display).toBe("none");
  });

  test("an enrollment link suggests only an alias and waits for owner confirmation", async () => {
    const page = browserHarness({ hash: "#enroll=dev%26test&requested_profile=full-admin" });
    expect(await page.run("activeTab")).toBe("add-device");
    expect(page.node("enrollAlias").value).toBe("dev&test");
    expect(page.node("enrollProfile").value).toBe("read-only");
    expect(page.data.creates).toBe(0);
    expect(page.data.handoffs).toHaveLength(0);
  });

  test("sends a one-time credential only to the approved local listener, never to displayed commands", async () => {
    const page = browserHarness({ local: true });
    await page.run("generateEnrollment()");
    expect(page.data.creates).toBe(1);
    expect(page.data.localFetchOptions).toEqual([
      expect.objectContaining({ targetAddressSpace: "loopback" }),
      expect.objectContaining({ targetAddressSpace: "loopback" }),
    ]);
    expect(page.data.handoffs).toHaveLength(1);
    const handoff = page.data.handoffs[0] as { state: string; token: string };
    expect(handoff.state).toBe("a".repeat(43));
    expect(handoff.token).toBe(fixtureEnrollmentToken);
    expect(page.node("cmdLinux").textContent).toBe("");
    expect(page.node("cmdWindows").textContent).toBe("");
    expect(page.node("manualInstallCommands").style.display).toBe("none");
    expect(page.node("enrollStatus").textContent).toMatch(/waiting|online|connect/i);
  });

  test.each([
    ["enrollment-failed:folder_permissions", "folder_permissions", ".sshautomator"],
    ["enrollment-failed:service_unreachable", "service_unreachable", "VPN, proxy or firewall"],
    ["enrollment-failed:approval_expired", "approval_expired", "Press the button again"],
    ["Device enrollment failed; check the agent terminal", "unknown", "Its terminal shows"],
    ["enrollment-failed:constructor <img src=x>", "unknown", "Its terminal shows"],
  ])("explains why the computer stopped: %s", async (localFailure, reason, advice) => {
    const page = browserHarness({ local: true, localFailure });
    await page.run("generateEnrollment()");
    const error = page.node("enrollError");
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain(advice);
    expect(error.textContent).not.toContain("<img");
    expect(page.data.problems).toEqual([{ reason }]);
    // The same page can approve again at once.
    expect(page.node("generateEnrollmentButton").disabled).toBe(false);
    expect(page.node("generateEnrollmentButton").textContent).toBe("Approve This Device");
  });

  test("does not start a second approval while the computer is still working", async () => {
    const page = browserHarness({ local: true, localBusy: true });
    await page.run("generateEnrollment()");
    expect(page.data.creates).toBe(0);
    expect(page.data.problems).toEqual([]);
    expect(page.node("enrollError").textContent).toContain("still working on your last approval");
  });

  test("explains denied loopback browser permission without generating a pending device", async () => {
    const page = browserHarness({ local: true, permission: "denied" });
    await page.run("generateEnrollment()");
    expect(page.data.creates).toBe(0);
    expect(page.data.handoffs).toHaveLength(0);
    expect(page.node("enrollError").textContent).toMatch(/Loopback network access/u);
    expect(page.node("enrollError").textContent).toMatch(/Site settings/u);
  });

  test("recovers from a hidden Chrome loopback permission prompt without creating a device", async () => {
    vi.useFakeTimers();
    try {
      const page = browserHarness({ local: true, localReadyStalls: true });
      expect(String(page.run("renderTabContent()"))).toContain("Chrome may ask");
      const enrollment = page.run("generateEnrollment()");
      await vi.advanceTimersByTimeAsync(60_000);
      await enrollment;
      expect(page.data.creates).toBe(0);
      expect(page.data.localReadyAborted).toBe(true);
      expect(page.data.handoffs).toHaveLength(0);
      expect(page.node("generateEnrollmentButton").disabled).toBe(false);
      expect(page.node("generateEnrollmentButton").textContent).toBe("Approve This Device");
      expect(page.node("enrollError").hidden).toBe(false);
      expect(page.node("enrollError").textContent).toMatch(/Loopback network access|local agent/);
    } finally {
      vi.useRealTimers();
    }
  });

  test("restores the approval controls when a local enrollment handoff never finishes", async () => {
    vi.useFakeTimers();
    try {
      const page = browserHarness({ local: true, localHandoffStalls: true });
      const enrollment = page.run("generateEnrollment()");
      await vi.advanceTimersByTimeAsync(30_000);
      await enrollment;
      expect(page.data.creates).toBe(1);
      expect(page.data.localHandoffAborted).toBe(true);
      expect(page.data.handoffs).toHaveLength(0);
      expect(page.node("generateEnrollmentButton").disabled).toBe(false);
      expect(page.node("enrollError").textContent).toMatch(/retry|local agent/i);
      expect(page.node("cmdNpm").textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not create a pending server device if the local browser listener cannot be reached", async () => {
    const page = browserHarness({ local: true, localAvailable: false });
    await page.run("generateEnrollment()");
    expect(page.data.creates).toBe(0);
    expect(page.data.handoffs).toHaveLength(0);
    expect(page.node("enrollError").textContent).toMatch(/local|device|browser/i);
  });
});

describe("Dashboard first-run live connection feedback", () => {
  test("explains that the advanced Node CLI does not provide unattended restart", () => {
    const html = renderDashboardHtml(
      Buffer.from(JSON.stringify({ id: "owner", provider: "github" })).toString("base64"),
      JSON.stringify("https://example.test/mcp"),
      JSON.stringify("https://example.test"),
    );
    expect(html).toContain("Run it once without installing");
    expect(html).toContain("Keep the window open.");
  });

  test("tracks the newly enrolled agent, not another tenant/device, until Live Online", async () => {
    const page = browserHarness();
    await page.run("switchTab('add-device'); generateEnrollment()");
    expect(page.data.creates).toBe(1);
    expect(page.node("enrollStatus").textContent).toMatch(/waiting|connecting|copy/i);
    expect(page.intervals.size).toBe(1);
    expect(page.node("cmdWindows").textContent).toBe("windows command");
    expect(page.node("enrollViewDevice").hidden).toBe(true);

    page.data.devices = [
      { id: "other-online", isLiveConnected: true, status: "online" },
      { id: "agent-new", isLiveConnected: false, status: "pending" },
    ];
    await page.run("pollEnrollmentStatus()");
    expect(page.node("enrollStatus").textContent).not.toContain("Live Online");

    page.data.devices[1].isLiveConnected = true;
    page.data.devices[1].status = "online";
    await page.run("pollEnrollmentStatus()");
    expect(page.node("enrollStatus").textContent).toContain("Live Online");
    expect(page.node("enrollViewDevice").hidden).toBe(false);
    expect(page.intervals.size).toBe(0);
  });

  test("stops polling on navigation and gives a next step after timeout", async () => {
    const navigation = browserHarness();
    await navigation.run("switchTab('add-device'); generateEnrollment()");
    expect(navigation.intervals.size).toBe(1);
    await navigation.run("switchTab('clients')");
    expect(navigation.intervals.size).toBe(0);

    const reopened = browserHarness();
    await reopened.run("switchTab('add-device'); generateEnrollment()");
    expect(reopened.intervals.size).toBe(1);
    await reopened.run("switchTab('add-device')"); // Re-render clears the old command.
    expect(reopened.intervals.size).toBe(0);

    const timedOut = browserHarness();
    await timedOut.run("switchTab('add-device'); generateEnrollment()");
    await timedOut.run("enrollmentPollAttempts = 59; pollEnrollmentStatus()");
    expect(timedOut.intervals.size).toBe(0);
    expect(timedOut.node("enrollStatus").textContent).toMatch(/not online|check|retry/i);
  });

  test("shows an actionable inline error rather than an opaque alert on alias collision", async () => {
    const page = browserHarness();
    page.data.error = "Device alias already exists";
    await page.run("switchTab('add-device'); generateEnrollment()");
    expect(page.data.creates).toBe(1);
    expect(page.node("enrollError").hidden).toBe(false);
    expect(page.node("enrollError").textContent).toContain("already exists");
    expect(page.node("enrollOutput").style.display).toBe("none");
    expect(page.intervals.size).toBe(0);
  });
});

type EnrollmentHtmlNode = DefaultTreeAdapterMap["node"];

function descendants(node: EnrollmentHtmlNode): EnrollmentHtmlNode[] {
  return [node, ...("childNodes" in node ? node.childNodes.flatMap(descendants) : [])];
}

function attribute(node: EnrollmentHtmlNode, name: string): string | undefined {
  return "attrs" in node ? node.attrs.find((entry) => entry.name === name)?.value : undefined;
}

describe("guided setup clipboard actions", () => {
  test.each([
    ["cmdWinOneLiner", "-Browser"],
    ["cmdWinNpx", "remote --server"],
    ["cmdMacOneLiner", "bash -o pipefail"],
    ["cmdMacNpx", "remote --server"],
    ["cmdLinuxOneLiner", "bash -o pipefail"],
    ["cmdLinuxNpx", "remote --server"],
  ])("copies the actual rendered command %s", async (id, expected) => {
    const page = browserHarness();
    const html = String(page.run("activeTab = 'add-device'; renderTabContent()"));
    const nodes = descendants(parseFragment(html));
    const source = nodes.find((item) => attribute(item, "id") === id);
    expect(source).toBeDefined();
    const command = descendants(source!)
      .filter((item) => item.nodeName === "#text")
      .map((item) => ("value" in item ? item.value : ""))
      .join("");
    expect(command).toContain(expected);
    expect(command).toContain("https://example.test");
    expect(command).not.toMatch(/^\s*\$/u);
    expect(command).not.toContain("--token");
    const action = nodes.find((item) => attribute(item, "onclick") === "copySnippet('" + id + "')");
    expect(action).toBeDefined();
    const button = {
      dataset: {},
      textContent: "Copy",
      isConnected: false,
      getAttribute: () => attribute(action!, "aria-label") ?? null,
      setAttribute: vi.fn(),
    };
    const element = page.node(id);
    element.textContent = command;
    element.parentElement = {
      querySelector: (selector) =>
        action &&
        source &&
        "parentNode" in action &&
        "parentNode" in source &&
        action.parentNode === source.parentNode &&
        (attribute(action, "class") ?? "").split(" ").includes(selector.slice(1))
          ? button
          : null,
    };
    await page.run(attribute(action!, "onclick")!);
    expect(page.clipboard).toHaveBeenCalledWith(command);
    expect(button.textContent).toBe("Copied");
  });

  test("distinguishes new device setup, existing recovery and remote enrollment", () => {
    const page = browserHarness();
    const html = String(page.run("activeTab = 'add-device'; renderTabContent()"));
    expect(html).not.toContain("Download and run");
    expect(html).not.toContain("22.12");
    expect(html).toContain("24.24.0");
    expect(html).toContain("That computer has no browser");
    expect(html).toContain("one-time setup command");
  });
});
