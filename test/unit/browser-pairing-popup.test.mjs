import { afterEach, expect, test, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

async function pairing(failure) {
  vi.resetModules();
  const fields = [];
  const updates = [];
  const modal = { append: vi.fn(), showModal: vi.fn(), style: {} };
  function createElement(tag) {
    if (tag === "dialog") return modal;
    const field = {
      tag,
      style: {},
      dataset: {},
      value: "",
      selectedOptions: [],
      append: vi.fn(),
      setAttribute: vi.fn(),
      add(option) {
        if (!this.selectedOptions.length) this.selectedOptions.push(option);
      },
      addEventListener(type, listener) {
        if (type === "change") this.change = listener;
      },
    };
    fields.push(field);
    return field;
  }
  vi.stubGlobal("document", { createElement, body: { append: vi.fn() } });
  vi.stubGlobal(
    "Option",
    class {
      constructor(text) {
        this.textContent = text;
      }
    },
  );
  vi.stubGlobal("location", { pathname: "/dashboard" });
  const top = {};
  vi.stubGlobal("window", Object.assign(top, { top }));
  vi.stubGlobal("browser", {
    runtime: {
      getURL: () => "moz-extension://fixture/",
      sendMessage: async () => true,
    },
  });
  const routes = {
    me: { authenticated: true, user: { id: "demo", displayName: "Demo" } },
    devices: { devices: [{ id: "pc", alias: "Work", status: "offline" }] },
    "ai-clients": {
      connections: [
        { id: "allowed", status: "active", clientName: "App", deviceIds: ["pc"] },
        { id: "other", status: "active", clientName: "Other", deviceIds: [] },
      ],
    },
    "browser-pair": { agentId: "profile" },
  };
  vi.stubGlobal("fetch", async (path, options) => {
    const name = path.split("/").at(-1);
    if (name !== "browser-profile") return { ok: true, json: async () => routes[name] };
    const update = JSON.parse(options.body);
    updates.push(update);
    if (failure === "network") throw new Error("offline");
    return { ok: failure !== update.action, json: async () => ({ ...update, shared: true }) };
  });
  await import("../../apps/browser-direct/pair.js");
  await vi.waitFor(() => expect(modal.showModal).toHaveBeenCalledOnce());
  const [computer, app, family] = fields.filter((f) => f.tag === "select");
  const checkbox = fields.find((f) => f.type === "checkbox");
  const label = fields.find((f) => f.append.mock.calls.some(([child]) => child === checkbox));
  const button = fields.find((f) => f.textContent === "Connect browser");
  const feedback = fields.filter((f) => f.tag === "p").at(-1);
  const submit = () => button.onclick({ isTrusted: true });
  function choose(field, value) {
    field.value = value;
    field.change();
  }
  return { choose, computer, app, family, submit, updates, label, checkbox, feedback };
}

test("pairing only offers a default for a shared computer and resets it when the selection changes", async () => {
  const { choose, computer, app, family, submit, updates, label, checkbox } = await pairing();
  expect(label.hidden).toBe(true);
  choose(computer, "pc");
  choose(app, "other");
  expect(label.hidden).toBe(true);
  choose(app, "allowed");
  expect(label.hidden).toBe(false);
  expect(checkbox.checked).toBe(false);
  for (const [field, value] of [
    [family, "Edge"],
    [computer, ""],
    [app, "other"],
  ]) {
    checkbox.checked = true;
    choose(field, value);
    expect(checkbox.checked).toBe(false);
    choose(computer, "pc");
    choose(app, "allowed");
  }
  await submit();
  expect(updates.map((u) => u.action)).toEqual(["share"]);
});

test.each([
  ["network", ["share"], "sharing was not confirmed"],
  ["share", ["share"], "sharing was not confirmed"],
  ["default", ["share", "default"], "Check the default profile"],
  [undefined, ["share", "default"], "Default profile saved"],
])(
  "a default is requested only after confirmed sharing (failure %s)",
  async (failure, actions, message) => {
    const { choose, computer, app, submit, updates, checkbox, feedback } = await pairing(failure);
    choose(computer, "pc");
    choose(app, "allowed");
    checkbox.checked = true;
    await submit();
    expect(updates.map((u) => u.action)).toEqual(actions);
    if (actions.length === 2)
      expect(updates[1]).toEqual({
        browserId: "profile",
        action: "default",
        computerId: "pc",
        connectionId: "allowed",
        family: "Firefox",
      });
    expect(feedback.textContent).toContain(message);
  },
);
