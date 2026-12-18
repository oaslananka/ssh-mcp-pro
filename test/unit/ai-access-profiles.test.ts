import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { hashSecret, randomToken } from "../../src/remote/crypto.js";
import { pkceChallenge } from "../../src/remote/http-util.js";
import { createAgentPolicy } from "../../src/remote/policy.js";

interface Harness {
  baseUrl: string;
  controlPlane: RemoteControlPlane;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()?.close();
  }
});

async function createHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-ai-profiles-"));
  let controlPlane!: RemoteControlPlane;
  const server: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    void controlPlane
      .handleHttp(req, res, pathname)
      .then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404);
          res.end("Not found");
        }
      })
      .catch((error: unknown) => {
        const status =
          error &&
          typeof error === "object" &&
          "status" in error &&
          typeof error.status === "number"
            ? error.status
            : 500;
        if (!res.writableEnded) {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "request_failed", status }));
        }
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  controlPlane = new RemoteControlPlane({
    publicBaseUrl: baseUrl,
    mcpResourceUrl: `${baseUrl}/mcp`,
    databaseUrl: join(dir, "remote.db"),
    jwtSigningKeyPath: join(dir, "jwt.json"),
    controlPlaneSigningKeyPath: join(dir, "cp.json"),
    githubClientId: "gh-client",
    githubClientSecret: "gh-secret",
    googleClientId: "google-client",
    googleClientSecret: "google-secret",
    githubCallbackUrl: `${baseUrl}/oauth/callback/github`,
    googleCallbackUrl: `${baseUrl}/oauth/callback/google`,
    allowedGitHubLogins: [],
    allowedGoogleEmails: [],
    allowAllUsers: true,
    dashboardOwnerGitHubLogins: [],
    dashboardOwnerGoogleEmails: [],
    accessTokenTtlSeconds: 900,
    authCodeTtlSeconds: 300,
    enrollmentTokenTtlSeconds: 900,
    allowedClientRedirectHosts: ["claude.ai", "127.0.0.1"],
    reviewerDemoEnabled: false,
    reviewerDemoCodeHash: undefined,
  });
  await controlPlane.initialize();
  const harness: Harness = {
    baseUrl,
    controlPlane,
    async close() {
      controlPlane.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

function seedUser(cp: RemoteControlPlane, id: string, login: string): void {
  cp.store.upsertUser({
    internalId: id,
    id: login,
    login,
    name: login,
    now: new Date().toISOString(),
  });
}

function seedSession(cp: RemoteControlPlane, userId: string): string {
  const token = randomToken(32);
  cp.store.createDashboardSession(
    hashSecret(token),
    userId,
    new Date(Date.now() + 3600_000).toISOString(),
    new Date().toISOString(),
  );
  return `ssh_mcp_web_session=${token}`;
}

function seedAgent(
  cp: RemoteControlPlane,
  userId: string,
  id: string,
  alias: string,
  profile: "read-only" | "operations" | "full-admin" = "operations",
  status: "online" | "offline" | "revoked" = "online",
): void {
  const now = new Date().toISOString();
  cp.store.insertAgent({
    id,
    userId,
    alias,
    status,
    profile,
    policy: createAgentPolicy(profile),
    policyVersion: 1,
    createdAt: now,
    updatedAt: now,
  });
}

function seedClient(
  cp: RemoteControlPlane,
  clientId: string,
  clientName: string,
  uri: string,
): void {
  cp.store.insertClient({
    id: `oc_${clientId}`,
    clientId,
    clientName,
    redirectUris: [uri],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
    createdAt: new Date().toISOString(),
  });
}

describe("centralized AI profiles and post-login device selection", () => {
  test("applies a provider group device list atomically and rejects stale, foreign and profile-managed groups", async () => {
    const { baseUrl, controlPlane } = await createHarness();
    const store = controlPlane.store;
    const now = new Date().toISOString();
    seedUser(controlPlane, "usr_owner", "owner");
    seedUser(controlPlane, "usr_other", "other");
    seedAgent(controlPlane, "usr_owner", "agt_one", "first");
    seedAgent(controlPlane, "usr_owner", "agt_two", "second");
    seedAgent(controlPlane, "usr_other", "agt_foreign", "foreign");
    seedClient(controlPlane, "cli_a", "Claude", "https://claude.ai/callback");
    seedClient(controlPlane, "cli_b", "Claude Web", "https://claude.ai/callback");
    seedClient(controlPlane, "cli_spoof", "Claude", "https://claude.ai.example.test/callback");
    const a = store.createOAuthConnection("usr_owner", "cli_a", now, { deviceIds: ["agt_one"] });
    const b = store.createOAuthConnection("usr_owner", "cli_b", now, { deviceIds: ["agt_two"] });
    const foreign = store.createOAuthConnection("usr_other", "cli_a", now, true);
    const spoof = store.createOAuthConnection("usr_owner", "cli_spoof", now, false);
    const cookie = seedSession(controlPlane, "usr_owner");
    const put = (connectionIds: string[], deviceIds: string[]) =>
      fetch(baseUrl + "/api/dashboard/ai-provider-devices", {
        method: "PUT",
        headers: {
          Cookie: cookie,
          Origin: baseUrl,
          "X-SSH-MCP-Dashboard": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider: "claude", connectionIds, deviceIds }),
      });
    expect((await put([a, foreign], ["agt_two"])).status).toBe(409);
    expect((await put([a, b], ["agt_foreign"])).status).toBe(409);
    expect(store.listGrantedDevices("usr_owner", a)).toEqual(["agt_one"]);
    const result = await put([a, b], ["agt_two"]);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ updated: true, connectionCount: 2 });
    expect(store.listGrantedDevices("usr_owner", a)).toEqual(["agt_two"]);
    expect(store.listGrantedDevices("usr_owner", b)).toEqual(["agt_two"]);
    expect(store.listGrantedDevices("usr_owner", spoof)).toEqual([]);
    expect(store.listGrantedDevices("usr_other", foreign)).toEqual(["agt_foreign"]);
    const extra = store.createOAuthConnection("usr_owner", "cli_b", now, false);
    expect((await put([a, b], ["agt_one"])).status).toBe(409);
    expect(store.listGrantedDevices("usr_owner", a)).toEqual(["agt_two"]);
    const profile = store.oauthProfiles.createProfile(
      "usr_owner",
      "existing profile",
      ["agt_one"],
      now,
    );
    store.oauthProfiles.assignConnectionProfile("usr_owner", extra, profile.id, now);
    expect((await put([a, b, extra], ["agt_two"])).status).toBe(409);
    expect(store.listGrantedDevices("usr_owner", extra)).toEqual(["agt_one"]);
  });

  test("shared AI profile syncs devices across web and desktop while preserving independent credentials and revocation", async () => {
    const { baseUrl, controlPlane } = await createHarness();
    seedUser(controlPlane, "usr_owner", "owner");
    seedUser(controlPlane, "usr_other", "other");
    seedAgent(controlPlane, "usr_owner", "agt_workstation", "workstation", "read-only");
    seedAgent(controlPlane, "usr_owner", "agt_server", "prod-server", "operations");
    seedAgent(controlPlane, "usr_other", "agt_foreign", "foreign-box", "operations");
    seedClient(controlPlane, "cli_claude_web", "Claude", "https://claude.ai/callback");
    seedClient(controlPlane, "cli_claude_desktop", "Claude", "http://127.0.0.1:4123/callback");

    const now = new Date().toISOString();
    const webConn = controlPlane.store.createOAuthConnection(
      "usr_owner",
      "cli_claude_web",
      now,
      false,
    );
    const desktopConn = controlPlane.store.createOAuthConnection(
      "usr_owner",
      "cli_claude_desktop",
      now,
      false,
    );
    const ownerCookie = seedSession(controlPlane, "usr_owner");
    const otherCookie = seedSession(controlPlane, "usr_other");

    // Same display name never auto-groups connections.
    expect(
      controlPlane.store.listUserOAuthConnections("usr_owner").every((c) => c.profileId === null),
    ).toBe(true);

    // Owner explicitly creates a shared AI profile with workstation only.
    const createRes = await fetch(`${baseUrl}/api/dashboard/ai-profiles`, {
      method: "POST",
      headers: {
        Origin: baseUrl,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-SSH-MCP-Dashboard": "1",
      },
      body: JSON.stringify({ name: "Claude (Web + Desktop)", deviceIds: ["agt_workstation"] }),
    });
    expect(createRes.status).toBe(201);
    const { profile } = (await createRes.json()) as {
      profile: { id: string; deviceIds: string[] };
    };
    expect(profile.deviceIds).toEqual(["agt_workstation"]);

    // Cross-account user cannot access or mutate owner's profile.
    const foreignUpdate = await fetch(
      `${baseUrl}/api/dashboard/ai-profiles/${profile.id}/devices`,
      {
        method: "PUT",
        headers: {
          Origin: baseUrl,
          Cookie: otherCookie,
          "Content-Type": "application/json",
          "X-SSH-MCP-Dashboard": "1",
        },
        body: JSON.stringify({ deviceIds: ["agt_foreign"] }),
      },
    );
    expect(foreignUpdate.status).toBe(404);

    // Owner explicitly assigns both independent connections to the shared profile.
    for (const connId of [webConn, desktopConn]) {
      const assignRes = await fetch(`${baseUrl}/api/dashboard/ai-connections/${connId}/profile`, {
        method: "PUT",
        headers: {
          Origin: baseUrl,
          Cookie: ownerCookie,
          "Content-Type": "application/json",
          "X-SSH-MCP-Dashboard": "1",
        },
        body: JSON.stringify({ profileId: profile.id }),
      });
      expect(assignRes.status).toBe(200);
    }

    expect(controlPlane.store.listGrantedDevices("usr_owner", webConn)).toEqual([
      "agt_workstation",
    ]);
    expect(controlPlane.store.listGrantedDevices("usr_owner", desktopConn)).toEqual([
      "agt_workstation",
    ]);
    const webRevBefore = controlPlane.store.getDeviceGrantRevision(
      "usr_owner",
      webConn,
      "agt_workstation",
    );
    const desktopRevBefore = controlPlane.store.getDeviceGrantRevision(
      "usr_owner",
      desktopConn,
      "agt_workstation",
    );

    // Deleting an active profile is refused.
    const busyDelete = await fetch(`${baseUrl}/api/dashboard/ai-profiles/${profile.id}`, {
      method: "DELETE",
      headers: { Origin: baseUrl, Cookie: ownerCookie, "X-SSH-MCP-Dashboard": "1" },
    });
    expect(busyDelete.status).toBe(409);

    // Updating the shared profile immediately updates both connections and advances grant revisions.
    const updateRes = await fetch(`${baseUrl}/api/dashboard/ai-profiles/${profile.id}/devices`, {
      method: "PUT",
      headers: {
        Origin: baseUrl,
        Cookie: ownerCookie,
        "Content-Type": "application/json",
        "X-SSH-MCP-Dashboard": "1",
      },
      body: JSON.stringify({ deviceIds: ["agt_workstation", "agt_server"] }),
    });
    expect(updateRes.status).toBe(200);
    expect(controlPlane.store.listGrantedDevices("usr_owner", webConn)).toEqual([
      "agt_server",
      "agt_workstation",
    ]);
    expect(controlPlane.store.listGrantedDevices("usr_owner", desktopConn)).toEqual([
      "agt_server",
      "agt_workstation",
    ]);
    expect(controlPlane.store.getDeviceGrantRevision("usr_owner", webConn, "agt_workstation")).toBe(
      (webRevBefore ?? 0) + 1,
    );
    expect(
      controlPlane.store.getDeviceGrantRevision("usr_owner", desktopConn, "agt_workstation"),
    ).toBe((desktopRevBefore ?? 0) + 1);

    // Revoking a device via dashboard removes it from all connections in the profile.
    const revokeDeviceRes = await fetch(`${baseUrl}/api/dashboard/devices/agt_server/revoke`, {
      method: "POST",
      headers: { Origin: baseUrl, Cookie: ownerCookie, "X-SSH-MCP-Dashboard": "1" },
    });
    expect(revokeDeviceRes.status).toBe(200);
    expect(controlPlane.store.listGrantedDevices("usr_owner", webConn)).toEqual([
      "agt_workstation",
    ]);
    expect(controlPlane.store.listGrantedDevices("usr_owner", desktopConn)).toEqual([
      "agt_workstation",
    ]);

    // Disconnecting Claude Web revokes ONLY Claude Web; Claude Desktop stays active.
    const disconnectWeb = await fetch(
      `${baseUrl}/api/dashboard/ai-connections/${webConn}/disconnect`,
      {
        method: "POST",
        headers: { Origin: baseUrl, Cookie: ownerCookie, "X-SSH-MCP-Dashboard": "1" },
      },
    );
    expect(disconnectWeb.status).toBe(200);
    expect(controlPlane.store.listGrantedDevices("usr_owner", webConn)).toEqual([]);
    expect(controlPlane.store.listGrantedDevices("usr_owner", desktopConn)).toEqual([
      "agt_workstation",
    ]);

    // Detaching Claude Desktop snapshots its granted devices without expanding access.
    const detachRes = await fetch(
      `${baseUrl}/api/dashboard/ai-connections/${desktopConn}/profile`,
      {
        method: "PUT",
        headers: {
          Origin: baseUrl,
          Cookie: ownerCookie,
          "Content-Type": "application/json",
          "X-SSH-MCP-Dashboard": "1",
        },
        body: JSON.stringify({ profileId: null }),
      },
    );
    expect(detachRes.status).toBe(200);
    expect(controlPlane.store.listGrantedDevices("usr_owner", desktopConn)).toEqual([
      "agt_workstation",
    ]);

    // Now the unused profile can be removed cleanly.
    const removeRes = await fetch(`${baseUrl}/api/dashboard/ai-profiles/${profile.id}`, {
      method: "DELETE",
      headers: { Origin: baseUrl, Cookie: ownerCookie, "X-SSH-MCP-Dashboard": "1" },
    });
    expect(removeRes.status).toBe(200);
  });

  test("post-login OAuth flow displays owned devices and binds selected devices securely", async () => {
    const { baseUrl, controlPlane } = await createHarness();
    seedUser(controlPlane, "usr_owner", "owner");
    seedUser(controlPlane, "usr_other", "other");
    seedAgent(controlPlane, "usr_owner", "agt_one", "laptop-one", "read-only");
    seedAgent(controlPlane, "usr_owner", "agt_two", "server-two", "operations");
    seedAgent(controlPlane, "usr_owner", "agt_revoked", "old-box", "operations", "revoked");
    seedAgent(controlPlane, "usr_other", "agt_foreign", "other-box", "operations");
    seedClient(controlPlane, "cli_picker", "Claude Desktop", "https://claude.ai/callback");
    const sharedProfile = controlPlane.store.oauthProfiles.createProfile(
      "usr_owner",
      "Claude Shared",
      ["agt_one"],
      new Date().toISOString(),
    );
    const foreignProfile = controlPlane.store.oauthProfiles.createProfile(
      "usr_other",
      "Foreign Profile",
      ["agt_foreign"],
      new Date().toISOString(),
    );

    // Override GitHub exchange for isolated unit verification without live network.
    controlPlane.oauth.fetchGitHubUser = async () => ({
      id: "owner",
      login: "owner",
      name: "Owner",
    });

    const verifier = randomToken(32);
    const authUrl = new URL(`${baseUrl}/oauth/authorize`);
    authUrl.searchParams.set("client_id", "cli_picker");
    authUrl.searchParams.set("redirect_uri", "https://claude.ai/callback");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", pkceChallenge(verifier));
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("scope", "hosts:read agents:read status:read files:write");
    authUrl.searchParams.set("state", "st_123");

    const authRes = await fetch(authUrl);
    expect(authRes.status).toBe(200);
    const cookie = (authRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const authHtml = await authRes.text();
    const tx = /name="transaction" value="([^"]+)"/.exec(authHtml)?.[1] ?? "";
    expect(tx).toBeTruthy();
    expect(authHtml).toContain('value="select"');

    // Step 1 approval choosing post-login individual selection with default read-only mode.
    const approveRes = await fetch(`${baseUrl}/oauth/approve`, {
      method: "POST",
      redirect: "manual",
      headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        transaction: tx,
        provider: "github",
        device_access: "select",
        grant_mode: "read_only",
      }),
    });
    expect(approveRes.status).toBe(200);

    // Step 2 provider callback renders ONLY owner's active devices + owner's shared profiles.
    const cbRes = await fetch(
      `${baseUrl}/oauth/callback/github?code=gh_code&state=${encodeURIComponent(tx)}`,
      { headers: { Cookie: cookie } },
    );
    expect(cbRes.status).toBe(200);
    const pickerHtml = await cbRes.text();
    expect(pickerHtml).toContain("laptop-one");
    expect(pickerHtml).toContain("server-two");
    expect(pickerHtml).toContain("Claude Shared");
    expect(pickerHtml).not.toContain("old-box");
    expect(pickerHtml).not.toContain("other-box");
    expect(pickerHtml).not.toContain("Foreign Profile");
    const csrfField = "confirm_token";
    const confirmValue = /name="confirm_token" value="([^"]+)"/.exec(pickerHtml)?.[1] ?? "";
    expect(confirmValue).toBeTruthy();

    const postConfirm = (csrfValue: string, deviceId: string, redirect?: RequestRedirect) => {
      const form = new URLSearchParams();
      form.set("transaction", tx);
      form.set(csrfField, csrfValue);
      form.set("confirm_mode", "selected");
      form.set("device_id", deviceId);
      return fetch(`${baseUrl}/oauth/confirm-devices`, {
        method: "POST",
        ...(redirect ? { redirect } : {}),
        headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
        body: form,
      });
    };

    // Wrong confirm token is rejected without consuming the transaction.
    const badTokenRes = await postConfirm(randomToken(16), "agt_one");
    expect(badTokenRes.status).toBe(403);

    // Confirming ONLY agt_two creates an independent connection with only agt_two granted.
    const confirmRes = await postConfirm(confirmValue, "agt_two", "manual");
    expect(confirmRes.status).toBe(200);
    const confirmHtml = await confirmRes.text();
    const codeMatch = /code=([A-Za-z0-9_-]+)/.exec(confirmHtml);
    expect(codeMatch?.[1]).toBeTruthy();

    // Replaying the same confirmation transaction is rejected.
    const replayRes = await postConfirm(confirmValue, "agt_one");
    expect(replayRes.status).toBe(403);

    expect(controlPlane.store.listUserOAuthConnections("usr_owner")).toEqual([]);
    const exchange = await fetch(baseUrl + "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "cli_picker",
        code: codeMatch![1]!,
        redirect_uri: "https://claude.ai/callback",
        code_verifier: verifier,
      }),
    });
    expect(exchange.status).toBe(200);
    const connections = controlPlane.store.listUserOAuthConnections("usr_owner");
    expect(connections).toHaveLength(1);
    expect(connections[0]?.deviceIds).toEqual(["agt_two"]);
    expect(connections[0]?.allDevices).toBe(false);
    const oldConnection = connections[0]!;
    const oldTokens = (await exchange.json()) as { access_token: string; refresh_token: string };
    expect(oldTokens.refresh_token).toBeTruthy();

    // A fresh dynamic registration can represent the same external integration.
    // A matching known callback offers an explicit choice, never silent replacement.
    seedClient(controlPlane, "cli_reconnect", "Claude", "https://claude.ai/callback");
    async function prepareRenewal() {
      const proof = randomToken(32);
      const url = new URL(authUrl);
      url.searchParams.set("client_id", "cli_reconnect");
      url.searchParams.set("code_challenge", pkceChallenge(proof));
      const start = await fetch(url);
      const txCookie = (start.headers.get("set-cookie") ?? "").split(";")[0]!;
      const txId = /name="transaction" value="([^"]+)"/.exec(await start.text())?.[1]!;
      expect(txId).toBeTruthy();
      const approval = await fetch(baseUrl + "/oauth/approve", {
        method: "POST",
        headers: { Cookie: txCookie, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          transaction: txId,
          provider: "github",
          device_access: "current",
          grant_mode: "read_only",
        }),
      });
      expect(approval.status).toBe(200);
      const picker = await fetch(
        baseUrl + "/oauth/callback/github?code=gh_code&state=" + encodeURIComponent(txId),
        { headers: { Cookie: txCookie } },
      );
      const html = await picker.text();
      expect(picker.status).toBe(200);
      expect(html).toContain(">Reconnect</button>");
      expect(html).toContain('name="confirm_mode" value="renew"');
      expect(html).toContain("<details>");
      expect(html.match(/<form /gu)).toHaveLength(2);
      expect(html).toContain(oldConnection.id);
      expect(html).not.toContain("Choose connection");
      expect(html).toContain("New independent connection");
      const csrf = /name="confirm_token" value="([^"]+)"/.exec(html)?.[1]!;
      const renewalForm = new URLSearchParams({
        transaction: txId,
        confirm_mode: "renew",
        replace_connection_id: oldConnection.id,
      });
      renewalForm.set("confirm_token", csrf);
      const confirmation = await fetch(baseUrl + "/oauth/confirm-devices", {
        method: "POST",
        headers: { Cookie: txCookie, "Content-Type": "application/x-www-form-urlencoded" },
        body: renewalForm,
      });
      expect(confirmation.status).toBe(200);
      const code = /code=([A-Za-z0-9_-]+)/.exec(await confirmation.text())?.[1]!;
      expect(code).toBeTruthy();
      return { code, proof };
    }
    const first = await prepareRenewal();
    const competing = await prepareRenewal();
    const exchangeRenewal = (attempt: typeof first, proof = attempt.proof) =>
      fetch(baseUrl + "/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: "cli_reconnect",
          code: attempt.code,
          redirect_uri: "https://claude.ai/callback",
          code_verifier: proof,
        }),
      });
    // No new live cards and no revocation merely from consenting.
    expect(controlPlane.store.listUserOAuthConnections("usr_owner")).toHaveLength(1);
    expect(controlPlane.store.getOAuthConnection("usr_owner", oldConnection.id)?.status).toBe(
      "active",
    );
    expect((await exchangeRenewal(first, randomToken(32))).status).toBeGreaterThanOrEqual(400);
    expect(
      controlPlane.store.getRefreshTokenByHash(hashSecret(oldTokens.refresh_token))?.revokedAt,
    ).toBeUndefined();
    const renewed = await exchangeRenewal(first);
    expect(renewed.status).toBe(200);
    expect(((await renewed.json()) as { refresh_token: string }).refresh_token).toBeTruthy();
    expect(controlPlane.store.getOAuthConnection("usr_owner", oldConnection.id)?.status).toBe(
      "revoked",
    );
    expect(
      controlPlane.store.getRefreshTokenByHash(hashSecret(oldTokens.refresh_token))?.revokedAt,
    ).toBeTruthy();
    const live = controlPlane.store
      .listUserOAuthConnections("usr_owner")
      .filter((c) => c.status === "active");
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      clientId: "cli_reconnect",
      deviceIds: ["agt_two"],
      allDevices: false,
      providerGroup: "claude",
      renewableGrants: 1,
    });
    // Another outstanding replacement of the same retired connection must fail.
    expect((await exchangeRenewal(competing)).status).toBeGreaterThanOrEqual(400);
    expect(
      controlPlane.store
        .listUserOAuthConnections("usr_owner")
        .filter((c) => c.status === "active")
        .map((c) => c.id),
    ).toEqual([live[0]!.id]);
    const refreshForm = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: "cli_picker",
    });
    refreshForm.set("refresh_token", oldTokens.refresh_token);
    const refreshOld = await fetch(baseUrl + "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: refreshForm,
    });
    expect(refreshOld.status).toBe(400);

    // Verify foreign profile cannot be attached directly even with a valid profile ID.
    expect(() =>
      controlPlane.store.createOAuthConnection(
        "usr_owner",
        "cli_picker",
        new Date().toISOString(),
        {
          profileId: foreignProfile.id,
        },
      ),
    ).toThrow(/AI profile/);
    const profileConn = controlPlane.store.createOAuthConnection(
      "usr_owner",
      "cli_picker",
      new Date().toISOString(),
      { profileId: sharedProfile.id },
    );
    expect(controlPlane.store.listGrantedDevices("usr_owner", profileConn)).toEqual(["agt_one"]);
  });
});
