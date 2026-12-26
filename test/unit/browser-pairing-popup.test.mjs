import { afterEach, expect, test, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

async function pairing(failure) {
  vi.resetModules();
  const fields = [];
  const updates = [];
  const modal = { append: vi.fn(), showModal: vi.fn(), setAttribute: vi.fn() };
  function createElement(tag) {
    if (tag === "dialog") return modal;
    const field = {
      tag,
      style: {},
      dataset: {},
      value: "",
      selectedOptions: [],
      append: vi.fn((child) => {
        child.parentElement = field;
      }),
      focus: vi.fn(),
      scrollIntoView: vi.fn(),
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
    if (name === "browser-pair") {
      if (failure === "unreachable") throw Error("offline");
      if (failure === "html")
        return {
          ok: true,
          json: async () => {
            throw Error("HTML");
          },
        };
      if (typeof failure === "number") return { ok: false, status: failure };
    }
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
  return {
    choose,
    computer,
    app,
    family,
    submit,
    updates,
    label,
    checkbox,
    feedback,
    button,
    alias: fields.find((f) => f.type === "text"),
  };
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

test.each([
  [400, "browser name"],
  [401, "Sign in"],
  [403, "permissions"],
  [404, "server version"],
  [405, "routing"],
  [409, "already in use"],
  [429, "Wait"],
  [503, "service configuration"],
  [502, "Try again later"],
  ["unreachable", "Could not reach"],
  ["html", "Unexpected pairing response"],
])("pairing explains %s without granting access", async (failure, hint) => {
  const { submit, feedback, button, updates, choose, app } = await pairing(failure);
  choose(app, "allowed");
  await submit();
  expect(feedback.textContent).toContain(hint);
  if (typeof failure === "number") expect(feedback.textContent).toContain("HTTP " + failure);
  expect(feedback.dataset.error).toBe("true");
  expect(button.disabled).toBe(false);
  expect(button.textContent).toBe("Connect browser");
  expect(updates).toEqual([]);
});

test("invalid browser names can be corrected before pairing", async () => {
  const { alias, submit, feedback } = await pairing();
  alias.value = "  ";
  await submit();
  expect(alias.focus).toHaveBeenCalledOnce();
  expect(feedback.textContent).toContain("Start the browser name");
  alias.value = "İş 01";
  await submit();
  expect(feedback.dataset.error).toBe("false");
  expect(feedback.textContent).toContain("Paired.");
});

test("shares with all active connections when __all__ is chosen", async () => {
  const { choose, app, submit, updates, feedback } = await pairing();
  choose(app, "__all__");
  await submit();
  expect(updates).toEqual([
    { action: "share", browserId: "profile", connectionId: "allowed" },
    { action: "share", browserId: "profile", connectionId: "other" },
  ]);
  expect(feedback.textContent).toContain("shared with all active AI connections");
});

test("auto-selects the only active AI connection and online computer", async () => {
  vi.resetModules();
  const fields = [];
  const modal = { append: vi.fn(), showModal: vi.fn(), setAttribute: vi.fn() };
  function createElement(tag) {
    if (tag === "dialog") return modal;
    const field = {
      tag,
      style: {},
      dataset: {},
      value: "",
      selectedOptions: [],
      append: vi.fn((child) => {
        child.parentElement = field;
      }),
      focus: vi.fn(),
      scrollIntoView: vi.fn(),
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
      constructor(text, value) {
        this.textContent = text;
        this.value = value;
      }
    },
  );
  vi.stubGlobal("location", { pathname: "/dashboard" });
  const top = {};
  vi.stubGlobal("window", Object.assign(top, { top }));
  vi.stubGlobal("browser", {
    runtime: { getURL: () => "moz-extension://fixture/", sendMessage: async () => true },
  });
  const routes = {
    me: { authenticated: true, user: { id: "demo", displayName: "Demo" } },
    devices: { devices: [{ id: "pc", alias: "Work", status: "online" }] },
    "ai-clients": {
      connections: [{ id: "only", status: "active", clientName: "App", deviceIds: ["pc"] }],
    },
  };
  vi.stubGlobal("fetch", async (path) => ({
    ok: true,
    json: async () => routes[path.split("/").at(-1)],
  }));
  await import("../../apps/browser-direct/pair.js");
  await vi.waitFor(() => expect(modal.showModal).toHaveBeenCalledOnce());
  const [computer, app] = fields.filter((f) => f.tag === "select");
  const checkbox = fields.find((f) => f.type === "checkbox");
  expect(app.value).toBe("only");
  expect(computer.value).toBe("pc");
  expect(checkbox.checked).toBe(true);
  // Replacing the default profile is never hidden behind "More options".
  const label = fields.find((f) => f.append.mock.calls.some(([child]) => child === checkbox));
  expect(label.hidden).toBe(false);
  const more = fields.find((f) => f.tag === "details");
  expect(more.append.mock.calls.flat()).not.toContain(label);
});
