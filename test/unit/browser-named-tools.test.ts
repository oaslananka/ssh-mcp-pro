import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv } from "ajv";
import { describe, expect, test } from "vitest";
import { namedBrowserCall } from "../../src/remote/browser-named-tools.js";
import { NAMED_BROWSER_TOOLS } from "../../src/remote/browser-tool-names.js";
import { callAuthorizedBrowserTool } from "../../src/remote/control-plane-browser.js";
import { listRemoteToolDescriptors } from "../../src/remote/mcp-tools.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { reviewerDemoToolResult } from "../../src/remote/reviewer-demo-fixtures.js";
import { RemoteStore } from "../../src/remote/store.js";
import {
  BROWSER_TOOLS,
  DESKTOP_TOOLS,
  REMOTE_CAPABILITIES,
  type RemotePrincipal,
} from "../../src/remote/types.js";
import { makeBrowserTestAgent } from "../helpers/browser-control-fixtures.js";

const route = { agent_id_or_alias: "laptop", browser: "default" };

function outputSchema(name: string): Record<string, unknown> {
  const tool = listRemoteToolDescriptors(REMOTE_CAPABILITIES).find((entry) => entry.name === name);
  return tool!.outputSchema;
}

describe("named browser tools", () => {
  test("translate to one fixed extension call and ignore caller-chosen targets", () => {
    const call = namedBrowserCall("browser_reload_tab", {
      ...route,
      tab_id: 4,
      namespace: "cookies",
      method: "getAll",
      args: [{}],
    });
    expect(call.args).toEqual({ ...route, namespace: "tabs", method: "reload", args: [4] });
    expect(call.result(null)).toEqual({ tab_id: 4, reloaded: true });
    expect(
      namedBrowserCall("browser_set_window_state", { ...route, window_id: 2, state: "minimized" })
        .args,
    ).toMatchObject({ namespace: "windows", method: "update", args: [2, { state: "minimized" }] });
    expect(
      namedBrowserCall("browser_duplicate_tab", { ...route, tab_id: 4 }).result({
        id: 9,
        url: "https://private.example/",
      }),
    ).toEqual({ tab_id: 4, new_tab_id: 9 });
  });

  test.each([
    ["browser_reload_tab", { tab_id: "4" }],
    ["browser_move_tab", { tab_id: 4, index: -2 }],
    ["browser_pin_tab", { tab_id: 4, pinned: "yes" }],
    ["browser_set_zoom", { tab_id: 4, factor: 50 }],
    ["browser_set_window_state", { window_id: 2, state: "closed" }],
  ] as const)("reject bad arguments for %s", (tool, args) => {
    expect(() => namedBrowserCall(tool, { ...route, ...args })).toThrow();
  });

  test("list windows without private windows, titles or URLs", () => {
    const { result } = namedBrowserCall("browser_list_windows", route);
    expect(
      result([
        {
          id: 1,
          focused: true,
          state: "normal",
          type: "normal",
          tabs: [{ url: "https://a.example" }],
        },
        { id: 2, incognito: true },
      ]),
    ).toEqual({ windows: [{ window_id: 1, focused: true, state: "normal", type: "normal" }] });
  });

  test("dispatch as browser_api and return only the named result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-named-browser-"));
    const store = new RemoteStore(join(dir, "store.sqlite"));
    try {
      const now = new Date().toISOString();
      store.upsertUser({
        internalId: "usr_owner",
        id: "gh-1",
        login: "owner",
        name: "Owner",
        email: "owner@example.com",
        now,
      });
      const policy = createAgentPolicy("operations");
      policy.capabilities["browser.read"] = true;
      policy.capabilities["browser.control"] = true;
      policy.allowBrowserOrigins = ["https://docs.example.com"];
      const agent = makeBrowserTestAgent({
        id: "agt_laptop",
        userId: "usr_owner",
        alias: "laptop",
        profile: "operations",
        policy,
        policyVersion: 1,
      });
      store.insertAgent(agent);
      store.insertClient({
        id: "ocl_1",
        clientId: "cli_1",
        clientName: "Client",
        redirectUris: ["https://client.example/callback"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      const connectionId = store.createOAuthConnection("usr_owner", "cli_1", now, false);
      store.setOAuthConnectionDevices("usr_owner", connectionId, [agent.id], now);
      const principal: RemotePrincipal = {
        userId: "usr_owner",
        provider: "github",
        clientId: "cli_1",
        connectionId,
        scopes: ["browser:read", "browser:control"],
        capabilities: ["browser.read", "browser.control"],
      };
      const sent: unknown[] = [];
      const response = await callAuthorizedBrowserTool(
        {
          store,
          audit: () => undefined,
          dispatchAction: async (_principal, _agent, tool, _capability, args) => {
            sent.push({ tool, args });
            return {
              type: "action.result",
              action_id: "a1",
              agent_id: agent.id,
              nonce: "n1",
              status: "ok",
              exit_code: 0,
              stdout: JSON.stringify({ namespace: "tabs", method: "goBack", result: null }),
              stderr: "",
              started_at: now,
              finished_at: now,
              truncated: false,
              signature: "sig",
            };
          },
        },
        principal,
        agent,
        "browser_go_back",
        "browser.control",
        { ...route, tab_id: 7 },
      );
      expect(sent).toEqual([
        { tool: "browser_api", args: { ...route, namespace: "tabs", method: "goBack", args: [7] } },
      ]);
      expect(response).toEqual({ device: "laptop", tab_id: 7, moved: "back" });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("reviewer samples for browser and desktop tools", () => {
  const reviewer = listRemoteToolDescriptors(REMOTE_CAPABILITIES, "demo");
  const sampled = reviewer.filter(
    (tool) => tool.name.startsWith("browser_") || tool.name.startsWith("desktop_"),
  );

  test("cover every desktop and browser tool except the open-ended and disabled ones", () => {
    const excluded = new Set(["browser_api", "browser_cdp", "browser_screenshot"]);
    expect(sampled.map((tool) => tool.name).sort()).toEqual(
      [...DESKTOP_TOOLS, ...BROWSER_TOOLS].filter((name) => !excluded.has(name)).sort(),
    );
    expect(NAMED_BROWSER_TOOLS.every((name) => sampled.some((tool) => tool.name === name))).toBe(
      true,
    );
  });

  test("match the advertised output schemas", () => {
    const ajv = new Ajv();
    for (const tool of sampled) {
      const { image: _image, ...result } = reviewerDemoToolResult(tool.name, {
        agent_id_or_alias: "reviewer-linux-online",
      });
      expect(result, tool.name).toMatchObject({ sample_data: true, source: "synthetic" });
      expect(ajv.validate(tool.outputSchema, result), `${tool.name}: ${ajv.errorsText()}`).toBe(
        true,
      );
    }
  });

  test("production capture and evaluate results match the advertised schemas", () => {
    const ajv = new Ajv();
    for (const [name, result] of [
      ["browser_capture", { tab_id: 7, capturing: ["console"], dropped: 0 }],
      [
        "browser_capture",
        {
          tab_id: 7,
          entries: [{ seq: 1 }],
          next: 1,
          more: false,
          dropped: 0,
          pending_requests: 0,
          open_dialog: null,
        },
      ],
      ["browser_capture", { tab_id: 7, stopped: true }],
      ["browser_evaluate", { tab_id: 7, ok: true, type: "number", value: 42 }],
      ["browser_evaluate", { tab_id: 7, ok: false, error: "ReferenceError" }],
    ] as const) {
      expect(ajv.validate(outputSchema(name), { device: "laptop", ...result }), name).toBe(true);
    }
  });
});
