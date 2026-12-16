import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDeviceOverviewAppResource } from "../../src/remote/device-overview-app.js";

class ViewElement {
  textContent = "";
  className = "";
  disabled = false;
  children: ViewElement[] = [];
  click = () => {};
  get childElementCount() {
    return this.children.length;
  }
  append(...children: ViewElement[]) {
    this.children.push(...children);
  }
  replaceChildren() {
    this.children = [];
  }
  addEventListener(_type: string, callback: () => void) {
    this.click = callback;
  }
}

type Message = { id?: number; method?: string; params?: unknown };
function mountView() {
  const refresh = new ViewElement();
  const dashboard = new ViewElement();
  const message = new ViewElement();
  const devices = new ViewElement();
  const updated = new ViewElement();
  const elements = new Map([
    ["refresh", refresh],
    ["dashboard", dashboard],
    ["message", message],
    ["devices", devices],
    ["updated", updated],
  ]);
  const requests: Message[] = [];
  const parent = { postMessage: (request: Message) => requests.push(request) };
  let receive = (_event: { source: unknown; data: unknown }) => {};
  const script = createDeviceOverviewAppResource("https://host.example.invalid")
    .text.split("<script>")[1]
    ?.split("</script>")[0];
  if (!script) throw new Error("Missing app script");
  runInNewContext(script, {
    document: {
      getElementById: (id: string) => elements.get(id),
      createElement: () => new ViewElement(),
      body: { scrollHeight: 200, scrollWidth: 320 },
    },
    window: {
      parent,
      addEventListener: (_type: string, callback: typeof receive) => {
        receive = callback;
      },
    },
    setTimeout,
    clearTimeout,
  });
  const deliver = (data: Record<string, unknown>) =>
    receive({ source: parent, data: { jsonrpc: "2.0", ...data } });
  function respond(method: string, result: unknown) {
    const request = requests.findLast((item) => item.method === method);
    if (!request?.id) throw new Error("No request for " + method);
    deliver({ id: request.id, result });
  }
  return { refresh, dashboard, message, devices, updated, requests, deliver, respond };
}

const sample = { structuredContent: { agents: [{ alias: "Fixture device", status: "online" }] } };
const host = {
  protocolVersion: "2026-01-26",
  hostCapabilities: { serverTools: {}, openLinks: {} },
};

describe("device overview host bridge behavior", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test("clears stale device data when a refresh is denied and permits retry", async () => {
    const view = mountView();
    view.respond("ui/initialize", host);
    await vi.advanceTimersByTimeAsync(0);
    view.deliver({ method: "ui/notifications/tool-result", params: sample });
    expect(view.devices.children).toHaveLength(1);
    view.refresh.click();
    view.respond("tools/call", { isError: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(view.devices.children).toHaveLength(0);
    expect(view.updated.textContent).toBe("");
    expect(view.refresh.disabled).toBe(false);
    view.refresh.click();
    view.respond("tools/call", sample);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.devices.children).toHaveLength(1);
  });

  test("recovers from a missing host response and ignores a late response", async () => {
    const view = mountView();
    view.respond("ui/initialize", host);
    await vi.advanceTimersByTimeAsync(0);
    view.deliver({ method: "ui/notifications/tool-result", params: sample });
    view.refresh.click();
    const timedOut = view.requests.findLast((item) => item.method === "tools/call");
    expect(view.refresh.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(view.refresh.disabled).toBe(false);
    expect(view.devices.children).toHaveLength(0);
    view.deliver({ id: timedOut?.id, result: sample });
    expect(view.devices.children).toHaveLength(0);
    view.refresh.click();
    view.respond("tools/call", sample);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.devices.children).toHaveLength(1);
  });

  test("automatically reads granted devices if the host omits the initial tool-result", async () => {
    const view = mountView();
    view.respond("ui/initialize", host);
    await vi.advanceTimersByTimeAsync(399);
    expect(view.requests.filter((item) => item.method === "tools/call")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(view.requests.filter((item) => item.method === "tools/call")).toHaveLength(1);
    expect(view.message.textContent).toContain("Refreshing");
    view.respond("tools/call", sample);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.devices.children).toHaveLength(1);
    expect(view.refresh.disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(view.requests.filter((item) => item.method === "tools/call")).toHaveLength(1);
  });

  test("avoids a second host call when the original device result arrives", async () => {
    const view = mountView();
    view.respond("ui/initialize", host);
    await vi.advanceTimersByTimeAsync(0);
    view.deliver({ method: "ui/notifications/tool-result", params: sample });
    await vi.advanceTimersByTimeAsync(1000);
    expect(view.devices.children).toHaveLength(1);
    expect(view.requests.filter((item) => item.method === "tools/call")).toHaveLength(0);
  });

  test("does not erase newer device evidence if an older refresh fails", async () => {
    const view = mountView();
    view.respond("ui/initialize", host);
    await vi.advanceTimersByTimeAsync(400);
    view.deliver({ method: "ui/notifications/tool-result", params: sample });
    view.respond("tools/call", { isError: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(view.devices.children).toHaveLength(1);
    expect(view.message.textContent).toContain("1 devices visible");
    expect(view.refresh.disabled).toBe(false);
  });

  test("does not enable unsupported host actions", async () => {
    const view = mountView();
    view.respond("ui/initialize", { protocolVersion: "2026-01-26", hostCapabilities: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(view.refresh.disabled).toBe(true);
    expect(view.dashboard.disabled).toBe(true);
    view.refresh.click();
    view.dashboard.click();
    expect(
      view.requests.some((item) => ["tools/call", "ui/open-link"].includes(item.method ?? "")),
    ).toBe(false);
  });

  test("shows text fallback when the host never initializes", async () => {
    const view = mountView();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(view.message.textContent).toContain("text device list");
    expect(view.refresh.disabled).toBe(true);
    expect(view.dashboard.disabled).toBe(true);
  });
});
