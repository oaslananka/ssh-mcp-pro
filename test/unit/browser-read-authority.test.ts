import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  resolveBrowserReadAuthority,
  browserReadAuthorityCurrent,
} from "../../src/remote/browser-read-authority.js";
import { mergeCustomPolicy } from "../../src/remote/policy.js";
import { RemoteStore } from "../../src/remote/store.js";
import type { RemotePrincipal, RemoteAgentRecord } from "../../src/remote/types.js";

const now = "2026-12-14T04:00:00.000Z";
const user = "github:1";
const client = "cli_fixture";
const agentId = "agt_fixture";

describe("server-owned browser read authority", () => {
  let store: RemoteStore;
  let principal: RemotePrincipal;
  let connectionId: string;
  let agent: RemoteAgentRecord;

  beforeEach(() => {
    store = new RemoteStore(":memory:");
    store.upsertUser({ internalId: user, id: "1", login: "fixture", now });
    store.upsertUser({ internalId: "github:2", id: "2", login: "other", now });
    store.insertClient({
      id: "client_row",
      clientId: client,
      clientName: "Fixture",
      redirectUris: ["https://example.test/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      createdAt: now,
    });
    store.insertClient({
      id: "client_row_other_app",
      clientId: "cli_other_app",
      clientName: "Other AI app",
      redirectUris: ["https://other.example.test/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      createdAt: now,
    });
    const policy = mergeCustomPolicy({
      capabilities: { "browser.read": true },
      allowBrowserOrigins: ["https://example.test"],
    });
    agent = {
      id: agentId,
      alias: "fixture",
      userId: user,
      status: "online",
      profile: policy.profile,
      policy,
      policyVersion: policy.version,
      createdAt: now,
      updatedAt: now,
    };
    store.insertAgent(agent);
    connectionId = store.createOAuthConnection(user, client, now);
    principal = {
      userId: user,
      githubId: "1",
      githubLogin: "fixture",
      clientId: client,
      connectionId,
      scopes: ["browser:read"],
      capabilities: ["browser.read"],
      tokenId: "fixture-token",
      provider: "github",
    };
    store.setOAuthConnectionDevices(user, connectionId, [agentId], now);
  });
  afterEach(() => store.close());

  const resolve = (p = principal, id = agentId, tool = "browser_read_page") =>
    resolveBrowserReadAuthority(store, p, id, tool);

  test("derives an immutable snapshot from the current server record, not request arguments", () => {
    const authority = resolve()!;
    expect(authority).toEqual({
      userId: user,
      connectionId,
      clientId: client,
      agentId,
      policyVersion: 1,
      grantRevision: 1,
      allowedOrigins: ["https://example.test"],
    });
    expect(Object.isFrozen(authority)).toBe(true);
    expect(Object.isFrozen(authority.allowedOrigins)).toBe(true);
    expect(resolve(principal, agentId, "browser_list_tabs")).toEqual(authority);
    expect(browserReadAuthorityCurrent(store, principal, authority, "browser_read_page")).toBe(
      true,
    );
    expect(JSON.stringify(authority)).not.toContain("fixture-token");
  });

  test("legacy, demo, wrong account, wrong registration and missing scope cannot acquire authority", () => {
    for (const p of [
      { ...principal, connectionId: undefined },
      { ...principal, connectionId: "legacy" },
      { ...principal, clientId: undefined },
      { ...principal, clientId: "cli_other" },
      { ...principal, userId: "github:2" },
      { ...principal, provider: "demo" as const },
      { ...principal, scopes: [] },
      { ...principal, capabilities: [] },
    ])
      expect(resolve(p)).toBeUndefined();
    expect(resolve(principal, "agt_missing")).toBeUndefined();
  });

  test("another connection does not imply the same device grant", () => {
    const other = store.createOAuthConnection(user, "cli_other_app", now);
    expect(resolve({ ...principal, connectionId: other })).toBeUndefined();
    const authority = resolve()!;
    expect(
      browserReadAuthorityCurrent(
        store,
        { ...principal, connectionId: other },
        authority,
        "browser_read_page",
      ),
    ).toBe(false);
  });

  test("only the initial read operations are eligible", () => {
    for (const tool of [
      "browser_screenshot",
      "browser_type",
      "browser_click",
      "browser_scroll",
      "browser_navigate",
      "get_system_status",
    ]) {
      expect(resolve(principal, agentId, tool)).toBeUndefined();
    }
  });

  test("fresh checks deny a removed device grant or revoked connection", () => {
    const authority = resolve()!;
    store.setOAuthConnectionDevices(user, connectionId, [], now);
    expect(resolve()).toBeUndefined();
    expect(browserReadAuthorityCurrent(store, principal, authority, "browser_read_page")).toBe(
      false,
    );
    store.setOAuthConnectionDevices(user, connectionId, [agentId], now);
    store.revokeOAuthConnection(user, connectionId, now);
    expect(resolve()).toBeUndefined();
    expect(browserReadAuthorityCurrent(store, principal, authority, "browser_read_page")).toBe(
      false,
    );
  });

  test("restoring a device grant cannot revive an old browser authority", () => {
    const original = resolve()!;
    store.setOAuthConnectionDevices(user, connectionId, [], now);
    store.setOAuthConnectionDevices(user, connectionId, [agentId], now);
    const fresh = resolve()!;
    expect(fresh).toBeDefined();
    expect(browserReadAuthorityCurrent(store, principal, original, "browser_read_page")).toBe(
      false,
    );
    expect(browserReadAuthorityCurrent(store, principal, fresh, "browser_read_page")).toBe(true);
  });

  test("reselecting another connection cannot invalidate this connection", () => {
    const original = resolve()!;
    const other = store.createOAuthConnection(user, "cli_other_app", now);
    store.setOAuthConnectionDevices(user, other, [agentId], now);
    expect(browserReadAuthorityCurrent(store, principal, original, "browser_read_page")).toBe(true);
    store.setOAuthConnectionDevices(user, other, [], now);
    expect(browserReadAuthorityCurrent(store, principal, original, "browser_read_page")).toBe(true);
  });

  test("agent offline, revoked, disabled or policy drift denies authority or stale snapshot", () => {
    const authority = resolve()!;
    for (const status of ["offline", "pending", "revoked"] as const) {
      store.updateAgent({ ...agent, status });
      expect(resolve()).toBeUndefined();
      expect(browserReadAuthorityCurrent(store, principal, authority, "browser_read_page")).toBe(
        false,
      );
    }
    store.updateAgent({
      ...agent,
      policy: mergeCustomPolicy({ capabilities: { "browser.read": false } }),
    });
    expect(resolve()).toBeUndefined();
    const policy = mergeCustomPolicy({
      capabilities: { "browser.read": true },
      allowBrowserOrigins: ["https://example.test"],
      version: 2,
    });
    store.updateAgent({ ...agent, policy, policyVersion: 2 });
    expect(resolve()?.policyVersion).toBe(2);
    expect(browserReadAuthorityCurrent(store, principal, authority, "browser_read_page")).toBe(
      false,
    );
  });

  test("empty, malformed or inconsistent policy cannot yield a context", () => {
    for (const sites of [
      [],
      ["*"],
      ["https://example.test", "https://example.test"],
      ["HTTPS://EXAMPLE.TEST"],
    ]) {
      store.updateAgent({ ...agent, policy: { ...agent.policy, allowBrowserOrigins: sites } });
      expect(resolve()).toBeUndefined();
    }
    store.updateAgent({ ...agent, policyVersion: 9 });
    expect(resolve()).toBeUndefined();
  });
});
