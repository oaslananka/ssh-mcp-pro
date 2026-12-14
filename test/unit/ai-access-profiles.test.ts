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
        const message = error instanceof Error ? error.message : String(error);
        if (!res.writableEnded) {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: message }));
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
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(pickerHtml)?.[1] ?? "";
    expect(confirmToken).toBeTruthy();

    // Wrong confirm token is rejected without consuming the transaction.
    const badTokenRes = await fetch(`${baseUrl}/oauth/confirm-devices`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        transaction: tx,
        confirm_token: randomToken(16),
        confirm_mode: "selected",
        device_id: "agt_one",
      }),
    });
    expect(badTokenRes.status).toBe(403);

    // Confirming ONLY agt_two creates an independent connection with only agt_two granted.
    const confirmRes = await fetch(`${baseUrl}/oauth/confirm-devices`, {
      method: "POST",
      redirect: "manual",
      headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        transaction: tx,
        confirm_token: confirmToken,
        confirm_mode: "selected",
        device_id: "agt_two",
      }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmHtml = await confirmRes.text();
    const codeMatch = /code=([A-Za-z0-9_-]+)/.exec(confirmHtml);
    expect(codeMatch?.[1]).toBeTruthy();

    // Replaying the same confirmation transaction is rejected.
    const replayRes = await fetch(`${baseUrl}/oauth/confirm-devices`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        transaction: tx,
        confirm_token: confirmToken,
        confirm_mode: "selected",
        device_id: "agt_one",
      }),
    });
    expect(replayRes.status).toBe(403);

    const connections = controlPlane.store.listUserOAuthConnections("usr_owner");
    expect(connections).toHaveLength(1);
    expect(connections[0]?.deviceIds).toEqual(["agt_two"]);
    expect(connections[0]?.allDevices).toBe(false);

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
