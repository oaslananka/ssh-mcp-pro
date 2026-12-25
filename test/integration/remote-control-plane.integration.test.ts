import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AgentReadyTracker } from "../../src/remote/agent-ready-proof.js";
import { createAppliedPolicyAck } from "../../src/remote/agent-policy-evidence.js";
import { AgentExecutor, defaultHostMetadata } from "../../src/remote/agent-executor.js";
import { BrowserBridgeDispatcher } from "../../src/remote/agent-browser-bridge-dispatch.js";
import { makeFakeBrowserSocket } from "../helpers/browser-control-fixtures.js";
import {
  generateEd25519PemKeyPair,
  nowIso,
  randomToken,
  signEnvelope,
  verifyEnvelope,
} from "../../src/remote/crypto.js";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { parseControlPlaneEnvelope } from "../../src/remote/schemas.js";
import type { AgentHelloEnvelope, AgentPolicy, RemoteConfig } from "../../src/remote/types.js";
import { exercisePackedAgentFirstUse } from "../helpers/packed-agent-first-use.js";
import { writeTestHttpError } from "../helpers/http-error.js";

interface RuntimeWebSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}

type RuntimeWebSocketConstructor = new (url: string) => RuntimeWebSocket;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") {
          resolve(address.port);
        } else {
          reject(new Error("Unable to allocate port"));
        }
      });
    });
  });
}

function challenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function wsCtor(): RuntimeWebSocketConstructor {
  const candidate = (globalThis as unknown as { WebSocket?: RuntimeWebSocketConstructor })
    .WebSocket;
  if (!candidate) {
    throw new Error("WebSocket is not available in this Node runtime");
  }
  return candidate;
}

async function jsonFetch(
  url: string,
  init: RequestInit & { expectedStatus?: number; expectedCacheControl?: string } = {},
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (init.expectedCacheControl) {
    expect(response.headers.get("cache-control")).toBe(init.expectedCacheControl);
  }
  const payload = (await response.json()) as unknown;
  if (init.expectedStatus && response.status !== init.expectedStatus) {
    throw new Error(
      `Expected ${init.expectedStatus}, got ${response.status}: ${JSON.stringify(payload)}`,
    );
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Expected JSON object");
  }
  return payload as Record<string, unknown>;
}

function config(baseUrl: string, dir: string, overrides: Partial<RemoteConfig> = {}): RemoteConfig {
  return {
    enabled: true,
    publicBaseUrl: baseUrl,
    mcpResourceUrl: `${baseUrl}/mcp`,
    databaseUrl: ":memory:",
    githubCallbackUrl: `${baseUrl}/oauth/callback/github`,
    allowAllUsers: true,
    allowedGitHubLogins: [],
    allowedGitHubIds: [],
    accessTokenTtlSeconds: 900,
    authCodeTtlSeconds: 300,
    enrollmentTokenTtlSeconds: 600,
    controlPlaneSigningKeyPath: path.join(dir, "control-plane.json"),
    jwtSigningKeyPath: path.join(dir, "jwt.json"),
    agentWsPath: "/api/agents/connect",
    maxActionTimeoutSeconds: 30,
    maxOutputBytes: 64_000,
    maxOAuthClients: 100,
    ...overrides,
  };
}

async function startHarness(
  overrides: Partial<RemoteConfig> = {},
  fixtureDirectory?: string,
  fixturePort?: number,
): Promise<{
  baseUrl: string;
  controlPlane: RemoteControlPlane;
  server: ReturnType<typeof createServer>;
}> {
  const port = fixturePort ?? (await freePort());
  const baseUrl = `http://127.0.0.1:${port}`;
  const dir = fixtureDirectory ?? mkdtempSync(path.join(os.tmpdir(), "sshautomator-remote-"));
  const controlPlane = new RemoteControlPlane(config(baseUrl, dir, overrides));
  await controlPlane.initialize();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // Disk-backed recovery fixtures deliberately restart the same endpoint.
    // Do not retain HTTP keep-alive connections across those writer changes.
    if (overrides.databaseUrl && overrides.databaseUrl !== ":memory:") {
      res.shouldKeepAlive = false;
    }
    void controlPlane
      .handleHttp(req, res, new URL(req.url ?? "/", baseUrl).pathname)
      .catch((error) => {
        writeTestHttpError(res, error);
      });
  });
  server.on("upgrade", (req, socket, head) => {
    controlPlane.handleUpgrade(req, socket, head, new URL(req.url ?? "/", baseUrl).pathname);
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { baseUrl, controlPlane, server };
}

async function issueTestAccessToken(baseUrl: string, scope: string): Promise<string> {
  return (await issueTestCredentials(baseUrl, scope)).accessToken;
}

async function issueTestCredentials(baseUrl: string, scope: string) {
  const redirectUri = `${baseUrl}/callback-${randomToken(6)}`;
  const registration = await jsonFetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    body: JSON.stringify({ client_name: "Integration Test", redirect_uris: [redirectUri] }),
    expectedStatus: 201,
  });
  const clientId = String(registration.client_id);
  const verifier = `test-verifier-${randomToken(12)}`;
  const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("code_challenge", challenge(verifier));
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("state", randomToken(6));
  authorizeUrl.searchParams.set("resource", `${baseUrl}/mcp`);
  authorizeUrl.searchParams.set("scope", scope);
  const authorizeResponse = await fetch(authorizeUrl, { redirect: "manual" });
  const location = authorizeResponse.headers.get("location");
  expect(authorizeResponse.status).toBe(302);
  expect(location).toBeTruthy();
  const code = new URL(location ?? "").searchParams.get("code");
  expect(code).toBeTruthy();
  const token = await jsonFetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
    expectedStatus: 200,
  });
  return {
    accessToken: String(token.access_token),
    refreshToken: String(token.refresh_token),
    clientId,
  };
}

function signedHello(
  agentId: string,
  privateKeyPem: string,
  policy: AgentPolicy,
  nonce = randomToken(16),
): AgentHelloEnvelope {
  const hello: AgentHelloEnvelope = {
    type: "agent.hello",
    agent_id: agentId,
    timestamp: nowIso(),
    nonce,
    capabilities: Object.entries(policy.capabilities)
      .filter(([, enabled]) => enabled)
      .map(([capability]) => capability as AgentHelloEnvelope["capabilities"][number]),
    agent_version: "test",
    host: defaultHostMetadata(),
    signature: "",
  };
  hello.signature = signEnvelope(hello as unknown as Record<string, unknown>, privateKeyPem);
  return hello;
}

/** Verify the signed ready proof or the complete signed control message before
 * dispatching any fixture message. The policy challenge has its own signature. */
function verifyFixtureMessage(message: Record<string, unknown>, serverKey: string): void {
  const signed = message.type === "agent.ready" ? message.ready_proof : message;
  if (
    !signed ||
    typeof signed !== "object" ||
    Array.isArray(signed) ||
    !verifyEnvelope(signed as Record<string, unknown>, serverKey)
  ) {
    throw new Error("Fixture received an unauthenticated control-plane message");
  }
}

function connectAgent(
  websocketUrl: string,
  agentId: string,
  privateKeyPem: string,
  policy: AgentPolicy,
): Promise<RuntimeWebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new (wsCtor())(websocketUrl);
    const timeout = setTimeout(() => reject(new Error("agent connection timed out")), 5000);
    ws.onopen = () => {
      ws.send(JSON.stringify(signedHello(agentId, privateKeyPem, policy)));
    };
    ws.onmessage = (event) => {
      const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (payload.type === "agent.ready") {
        clearTimeout(timeout);
        resolve(ws);
      } else if (payload.type === "error") {
        clearTimeout(timeout);
        reject(new Error(String(payload.code ?? payload.message)));
      }
    };
    ws.onerror = (error) => {
      clearTimeout(timeout);
      reject(new Error(String(error)));
    };
  });
}

describe("remote control plane and outbound agent flow", () => {
  let previousId: string | undefined;
  let previousLogin: string | undefined;

  beforeEach(() => {
    previousId = process.env.SSHAUTOMATOR_TEST_GITHUB_ID;
    previousLogin = process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN;
    process.env.SSHAUTOMATOR_TEST_GITHUB_ID = "169144131";
    process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN = "oaslananka";
  });

  afterEach(() => {
    if (previousId === undefined) {
      delete process.env.SSHAUTOMATOR_TEST_GITHUB_ID;
    } else {
      process.env.SSHAUTOMATOR_TEST_GITHUB_ID = previousId;
    }
    if (previousLogin === undefined) {
      delete process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN;
    } else {
      process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN = previousLogin;
    }
  });

  test("registers OAuth client, enrolls agent, enforces policy, updates policy, and revokes", async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-remote-"));
    const controlPlane = new RemoteControlPlane(config(baseUrl, dir));
    await controlPlane.initialize();
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void controlPlane
        .handleHttp(req, res, new URL(req.url ?? "/", baseUrl).pathname)
        .catch((error) => {
          writeTestHttpError(res, error);
        });
    });
    server.on("upgrade", (req, socket, head) => {
      controlPlane.handleUpgrade(req, socket, head, new URL(req.url ?? "/", baseUrl).pathname);
    });

    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

    try {
      const redirectUri = `${baseUrl}/callback`;
      await jsonFetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        body: JSON.stringify({ client_name: "bad", redirect_uris: ["javascript:alert(1)"] }),
        expectedStatus: 400,
      });
      const registration = await jsonFetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        body: JSON.stringify({ client_name: "Integration Test", redirect_uris: [redirectUri] }),
        expectedStatus: 201,
      });
      const clientId = String(registration.client_id);
      const verifier = "test-verifier-1234567890";
      const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
      authorizeUrl.searchParams.set("client_id", clientId);
      authorizeUrl.searchParams.set("redirect_uri", redirectUri);
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("code_challenge", challenge(verifier));
      authorizeUrl.searchParams.set("code_challenge_method", "S256");
      authorizeUrl.searchParams.set("state", "state-1");
      authorizeUrl.searchParams.set("resource", `${baseUrl}/mcp`);
      authorizeUrl.searchParams.set(
        "scope",
        "hosts:read agents:read agents:admin status:read logs:read shell:exec sudo:exec",
      );
      const authorizeResponse = await fetch(authorizeUrl, { redirect: "manual" });
      const location = authorizeResponse.headers.get("location");
      expect(authorizeResponse.status).toBe(302);
      expect(location).toBeTruthy();
      const code = new URL(location ?? "").searchParams.get("code");
      expect(code).toBeTruthy();

      const token = await jsonFetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
        expectedStatus: 200,
      });
      const accessToken = String(token.access_token);
      await jsonFetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
        expectedStatus: 400,
      });

      const jwks = await jsonFetch(`${baseUrl}/oauth/jwks.json`, { expectedStatus: 200 });
      expect(Array.isArray(jwks.keys)).toBe(true);

      const unauthenticatedMcp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(unauthenticatedMcp.status).toBe(401);
      expect(unauthenticatedMcp.headers.get("www-authenticate")).toContain(
        `${baseUrl}/.well-known/oauth-protected-resource`,
      );

      const resourcePath = baseUrl + "/.well-known/oauth-protected-resource";
      const rootMetadata = await fetch(resourcePath);
      const scopedMetadata = await fetch(resourcePath + "/mcp");
      expect(scopedMetadata.status).toBe(200);
      expect(scopedMetadata.headers.get("cache-control")).toContain("no-store");
      const metadata = await scopedMetadata.json();
      expect(metadata).toEqual(await rootMetadata.json());
      expect(metadata).toMatchObject({
        resource: baseUrl + "/mcp",
        authorization_servers: [baseUrl],
      });

      const enrollment = await jsonFetch(`${baseUrl}/api/agents/enrollment-tokens`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ alias: "local-test", requested_profile: "read-only" }),
        expectedStatus: 201,
      });
      const enrollmentToken = String(enrollment.enrollment_token);
      const agentKeys = generateEd25519PemKeyPair();
      const enrollResponse = await jsonFetch(`${baseUrl}/api/agents/enroll`, {
        method: "POST",
        body: JSON.stringify({
          token: enrollmentToken,
          public_key: agentKeys.publicKeyPem,
          host: defaultHostMetadata(),
        }),
        expectedStatus: 200,
      });
      const agentId = String(enrollResponse.agent_id);
      // New OAuth connections have no device visibility until explicitly shared.
      const connection = controlPlane.store.listUserOAuthConnections("github:169144131")[0];
      expect(connection).toBeDefined();
      controlPlane.store.setOAuthConnectionDevices(
        "github:169144131",
        connection!.id,
        [agentId],
        nowIso(),
      );
      // Shell tools are opt-in per account; this flow exercises them.
      controlPlane.store.setShellToolsEnabled("github:169144131", true, nowIso());
      const controlPlanePublicKey = String(enrollResponse.control_plane_public_key);
      let policy = enrollResponse.policy as AgentPolicy;
      const executor = new AgentExecutor(policy, agentKeys.privateKeyPem);

      await jsonFetch(`${baseUrl}/api/agents/enroll`, {
        method: "POST",
        body: JSON.stringify({
          token: enrollmentToken,
          public_key: agentKeys.publicKeyPem,
          host: defaultHostMetadata(),
        }),
        expectedStatus: 401,
      });

      await new Promise<void>((resolve, reject) => {
        const ws = new (wsCtor())(String(enrollResponse.websocket_url));
        const timeout = setTimeout(() => reject(new Error("agent connection timed out")), 5000);
        let helloNonce = "";
        ws.onopen = () => {
          const hello: AgentHelloEnvelope = {
            type: "agent.hello",
            agent_id: agentId,
            timestamp: nowIso(),
            nonce: randomToken(16),
            capabilities: Object.entries(policy.capabilities)
              .filter(([, enabled]) => enabled)
              .map(([capability]) => capability as AgentHelloEnvelope["capabilities"][number]),
            agent_version: "test",
            host: defaultHostMetadata(),
            signature: "",
          };
          hello.signature = signEnvelope(
            hello as unknown as Record<string, unknown>,
            agentKeys.privateKeyPem,
          );
          helloNonce = hello.nonce;
          ws.send(JSON.stringify(hello));
        };
        ws.onmessage = (event) => {
          void (async () => {
            const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
            verifyFixtureMessage(payload, controlPlanePublicKey);
            if (payload.type === "agent.ready" || payload.type === "policy.challenge") {
              const ack = createAppliedPolicyAck(
                payload.type === "agent.ready" ? payload.policy_challenge : payload,
                agentId,
                helloNonce,
                policy,
                controlPlanePublicKey,
                agentKeys.privateKeyPem,
              );
              if (!ack) throw new Error("Missing or invalid signed policy challenge");
              ws.send(JSON.stringify(ack));
              if (payload.type === "policy.challenge") return;
              clearTimeout(timeout);
              resolve();
              return;
            }
            const envelope = parseControlPlaneEnvelope(payload);
            if (envelope.type === "policy.update") {
              const update = envelope;
              policy = update.policy;
              executor.updatePolicy(policy);
              return;
            }
            const action = envelope;
            ws.send(JSON.stringify(await executor.execute(action)));
          })().catch((error) => {
            ws.close();
            clearTimeout(timeout);
            reject(error);
          });
        };
        ws.onerror = (error) => reject(new Error(String(error)));
      });

      const readPolicyState = async () =>
        (
          await jsonFetch(`${baseUrl}/api/agents/${agentId}`, {
            headers: { Authorization: `Bearer ${accessToken}` },
            expectedStatus: 200,
          })
        ).agent;
      await expect.poll(readPolicyState).toMatchObject({
        policy_version: 1,
        applied_policy_version: 1,
        policy_application_state: "applied",
      });

      const statusResult = await jsonFetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_system_status", arguments: { agent_id_or_alias: "local-test" } },
        }),
        expectedStatus: 200,
      });
      expect(statusResult.result).toMatchObject({
        structuredContent: { action: { status: "ok" } },
      });
      for (const key of ["signature", "nonce", "agent_id", "action_id"]) {
        expect(JSON.stringify(statusResult.result)).not.toContain(key);
      }

      const deniedShell = await jsonFetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "run_shell",
            arguments: {
              agent_id_or_alias: "local-test",
              command: "node -e \"process.stdout.write('denied')\"",
            },
          },
        }),
        expectedStatus: 200,
      });
      // Policy denials are tool results with isError (HTTP 200), so the model can
      // read the stable code instead of a generic transport error.
      expect(deniedShell.error).toBeUndefined();
      expect(deniedShell.result).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "CAPABILITY_DENIED" } },
      });
      expect(JSON.stringify(deniedShell)).toContain("CAPABILITY_DENIED");
      expect(JSON.stringify(deniedShell)).not.toContain("mcp/www_authenticate");

      const policyChange = await jsonFetch(`${baseUrl}/api/agents/${agentId}/policy`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ policy: { profile: "full-admin" } }),
        expectedStatus: 200,
      });

      expect(policyChange.agent).toMatchObject({
        policy_version: 2,
        applied_policy_version: 1,
        policy_application_state: "pending",
      });
      await expect.poll(readPolicyState).toMatchObject({
        policy_version: 2,
        applied_policy_version: 2,
        policy_application_state: "applied",
      });

      let allowedShell: Record<string, unknown> | undefined;
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          allowedShell = await jsonFetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: { Authorization: `Bearer ${accessToken}` },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: {
                name: "run_shell",
                arguments: {
                  agent_id_or_alias: "local-test",
                  command: "node -e \"process.stdout.write('allowed')\"",
                  timeout_seconds: 10,
                },
              },
            }),
            expectedStatus: 200,
          });
          break;
        } catch (error) {
          if (attempt === 19) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      expect(JSON.stringify(allowedShell)).toContain("allowed");

      const audit = await jsonFetch(`${baseUrl}/api/audit`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        expectedStatus: 200,
      });
      expect(JSON.stringify(audit)).toContain("enrollment_token_created");
      expect(JSON.stringify(audit)).toContain("agent_connected");
      expect(JSON.stringify(audit)).toContain("action_requested");
      expect(JSON.stringify(audit)).toContain("action_allowed");
      expect(JSON.stringify(audit)).toContain("action_denied");
      await jsonFetch(`${baseUrl}/api/agents/${agentId}/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        expectedStatus: 200,
      });
      const revokedResult = await jsonFetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "get_system_status", arguments: { agent_id_or_alias: "local-test" } },
        }),
        expectedStatus: 200,
      });
      // Revoked-agent calls are isError tool results (HTTP 200) too.
      expect(revokedResult.error).toBeUndefined();
      expect(revokedResult.result).toMatchObject({ isError: true });
      expect(JSON.stringify(revokedResult)).toContain("AGENT_NOT_FOUND");
    } finally {
      controlPlane.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  test("closes invalid websocket messages and rejects malformed agent public keys", async () => {
    const { baseUrl, controlPlane, server } = await startHarness();
    try {
      const accessToken = await issueTestAccessToken(
        baseUrl,
        "agents:read agents:admin status:read",
      );
      await new Promise<void>((resolve, reject) => {
        const WebSocket = wsCtor();
        const ws = new WebSocket(`${baseUrl.replace(/^http/u, "ws")}/api/agents/connect`);
        const timeout = setTimeout(() => {
          reject(new Error("invalid websocket message was not rejected"));
        }, 5000);
        let sawError = false;
        ws.onopen = () => {
          ws.send(JSON.stringify([]));
        };
        ws.onmessage = (event) => {
          const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (payload.type === "error") {
            sawError = true;
          }
        };
        ws.onclose = () => {
          clearTimeout(timeout);
          expect(sawError).toBe(true);
          resolve();
        };
        ws.onerror = (error) => {
          clearTimeout(timeout);
          reject(new Error(String(error)));
        };
      });

      const enrollment = await jsonFetch(`${baseUrl}/api/agents/enrollment-tokens`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ alias: "invalid-key-test", requested_profile: "read-only" }),
        expectedStatus: 201,
      });
      await jsonFetch(`${baseUrl}/api/agents/enroll`, {
        method: "POST",
        body: JSON.stringify({
          token: String(enrollment.enrollment_token),
          public_key: "not-a-public-key",
          host: defaultHostMetadata(),
        }),
        expectedStatus: 400,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      controlPlane.close();
    }
  }, 30_000);

  test("keeps a reconnect online and rejects duplicate hello messages on one connection", async () => {
    const { baseUrl, controlPlane, server } = await startHarness();
    try {
      const accessToken = await issueTestAccessToken(
        baseUrl,
        "agents:read agents:admin status:read",
      );
      const enrollment = await jsonFetch(`${baseUrl}/api/agents/enrollment-tokens`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ alias: "reconnect-test", requested_profile: "read-only" }),
        expectedStatus: 201,
      });
      const agentKeys = generateEd25519PemKeyPair();
      const enrollResponse = await jsonFetch(`${baseUrl}/api/agents/enroll`, {
        method: "POST",
        body: JSON.stringify({
          token: String(enrollment.enrollment_token),
          public_key: agentKeys.publicKeyPem,
          host: defaultHostMetadata(),
        }),
        expectedStatus: 200,
      });
      const agentId = String(enrollResponse.agent_id);
      // New OAuth connections have no device visibility until explicitly shared.
      const connection = controlPlane.store.listUserOAuthConnections("github:169144131")[0];
      expect(connection).toBeDefined();
      controlPlane.store.setOAuthConnectionDevices(
        "github:169144131",
        connection!.id,
        [agentId],
        nowIso(),
      );
      const policy = enrollResponse.policy as AgentPolicy;
      const websocketUrl = String(enrollResponse.websocket_url);
      const first = await connectAgent(websocketUrl, agentId, agentKeys.privateKeyPem, policy);
      const second = await connectAgent(websocketUrl, agentId, agentKeys.privateKeyPem, policy);
      await new Promise((resolve) => setTimeout(resolve, 100));

      const current = await jsonFetch(`${baseUrl}/api/agents/${agentId}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        expectedStatus: 200,
      });
      expect(current.agent).toMatchObject({
        status: "online",
        policy_application_state: "unknown",
        applied_policy_version: null,
      });

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("duplicate hello was not rejected")),
          5000,
        );
        second.onmessage = (event) => {
          const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (payload.type === "error") {
            clearTimeout(timeout);
            expect(payload.code).toBe("ACTION_REPLAY_DETECTED");
            resolve();
          }
        };
        second.onerror = (error) => {
          clearTimeout(timeout);
          reject(new Error(String(error)));
        };
        second.send(
          JSON.stringify(signedHello(agentId, agentKeys.privateKeyPem, policy, randomToken(16))),
        );
      });

      first.close();
      second.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      controlPlane.close();
    }
  }, 30_000);
  test("isolates independent OAuth clients and accounts with signed actions, revocation and fresh reconnect evidence", async () => {
    const { baseUrl, controlPlane, server } = await startHarness();
    const sockets: RuntimeWebSocket[] = [];
    const executors: AgentExecutor[] = [];
    const owner = "github:169144131";
    const otherOwner = "github:169144132";
    const scope = "agents:read agents:admin status:read shell:exec";
    try {
      async function register(userId: string, scopes: string) {
        const before = new Set(
          controlPlane.store.listUserOAuthConnections(userId).map((c) => c.id),
        );
        const token = await issueTestAccessToken(baseUrl, scopes);
        const connection = controlPlane.store
          .listUserOAuthConnections(userId)
          .find((c) => !before.has(c.id));
        expect(connection).toBeDefined();
        return { headers: { Authorization: `Bearer ${token}` }, connection: connection! };
      }
      const a = await register(owner, scope);
      const b = await register(owner, "agents:read agents:admin status:read");
      process.env.SSHAUTOMATOR_TEST_GITHUB_ID = "169144132";
      process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN = "other-fixture";
      const c = await register(otherOwner, scope);
      expect(
        new Set([a.connection.clientId, b.connection.clientId, c.connection.clientId]).size,
      ).toBe(3);
      async function enroll(headers: Record<string, string>, alias: string, profile: string) {
        const enrollment = await jsonFetch(`${baseUrl}/api/agents/enrollment-tokens`, {
          method: "POST",
          headers,
          body: JSON.stringify({ alias, requested_profile: profile }),
          expectedStatus: 201,
        });
        const keys = generateEd25519PemKeyPair();
        const response = await jsonFetch(`${baseUrl}/api/agents/enroll`, {
          method: "POST",
          body: JSON.stringify({
            token: String(enrollment.enrollment_token),
            public_key: keys.publicKeyPem,
            host: defaultHostMetadata(),
          }),
          expectedStatus: 200,
        });
        return {
          keys,
          id: String(response.agent_id),
          url: String(response.websocket_url),
          policy: response.policy as AgentPolicy,
          serverKey: String(response.control_plane_public_key),
        };
      }
      const first = await enroll(a.headers, "first-fixture", "read-only");
      const second = await enroll(b.headers, "second-fixture", "full-admin");
      const third = await enroll(c.headers, "third-fixture", "read-only");
      const list = (headers: Record<string, string>) =>
        jsonFetch(`${baseUrl}/api/agents`, { headers, expectedStatus: 200 });
      expect((await list(a.headers)).agents).toEqual([]);
      expect((await list(b.headers)).agents).toEqual([]);
      expect((await list(c.headers)).agents).toEqual([]);
      controlPlane.store.setOAuthConnectionDevices(owner, a.connection.id, [first.id], nowIso());
      controlPlane.store.setOAuthConnectionDevices(owner, b.connection.id, [second.id], nowIso());
      controlPlane.store.setOAuthConnectionDevices(
        otherOwner,
        c.connection.id,
        [third.id],
        nowIso(),
      );
      expect(() =>
        controlPlane.store.setOAuthConnectionDevices(owner, b.connection.id, [third.id], nowIso()),
      ).toThrow();

      async function open(device: typeof first, acknowledge: boolean) {
        const socket = new (wsCtor())(device.url);
        sockets.push(socket);
        const executor = new AgentExecutor(device.policy, device.keys.privateKeyPem);
        executors.push(executor);
        const hello = signedHello(device.id, device.keys.privateKeyPem, device.policy);
        let ack: ReturnType<typeof createAppliedPolicyAck> = null;
        let dispatched = 0;
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("Fixture handshake timed out")), 5000);
          socket.onopen = () => socket.send(JSON.stringify(hello));
          socket.onerror = (error) => {
            clearTimeout(timeout);
            reject(new Error(String(error)));
          };
          const readiness = new AgentReadyTracker(device.serverKey);
          readiness.recordHello(hello);
          // Separate the handshake from action dispatch. After verified readiness,
          // every incoming message must be a complete signed action for this device.
          socket.onmessage = (event) => {
            try {
              const message = JSON.parse(String(event.data)) as Record<string, unknown>;
              if (
                message.type !== "agent.ready" ||
                readiness.accept(message.ready_proof) !== "verified"
              ) {
                throw new Error("Invalid fixture readiness proof");
              }
              ack = createAppliedPolicyAck(
                message.policy_challenge,
                device.id,
                hello.nonce,
                executor.appliedPolicy,
                device.serverKey,
                device.keys.privateKeyPem,
              );
              if (!ack) throw new Error("Invalid fixture policy challenge");
              socket.onmessage = (actionEvent) => {
                void (async () => {
                  const message = JSON.parse(String(actionEvent.data)) as Record<string, unknown>;
                  if (!verifyEnvelope(message, device.serverKey)) {
                    throw new Error("Invalid action signature");
                  }
                  const envelope = parseControlPlaneEnvelope(message);
                  if (envelope.type !== "action.request" || envelope.agent_id !== device.id) {
                    throw new Error("Unexpected fixture action");
                  }
                  dispatched++;
                  const result = await executor.execute(envelope);
                  expect(
                    verifyEnvelope(
                      result as unknown as Record<string, unknown>,
                      device.keys.publicKeyPem,
                    ),
                  ).toBe(true);
                  socket.send(JSON.stringify(result));
                })().catch((error) => {
                  reject(error);
                  socket.close();
                });
              };
              if (acknowledge) socket.send(JSON.stringify(ack));
              clearTimeout(timeout);
              resolve();
            } catch (error) {
              clearTimeout(timeout);
              reject(error);
              socket.close();
            }
          };
        });
        return { socket, ack: () => ack, dispatched: () => dispatched };
      }
      const one = await open(first, true);
      const two = await open(second, true);
      const three = await open(third, true);
      const state = async (headers: Record<string, string>, agentId: string) =>
        (await jsonFetch(`${baseUrl}/api/agents/${agentId}`, { headers, expectedStatus: 200 }))
          .agent;
      for (const [client, device] of [
        [a, first],
        [b, second],
        [c, third],
      ] as const) {
        await expect
          .poll(() => state(client.headers, device.id))
          .toMatchObject({ policy_application_state: "applied" });
        expect((await list(client.headers)).agents).toEqual([
          expect.objectContaining({ id: device.id }),
        ]);
      }
      const call = (headers: Record<string, string>, agentId: string, tool = "get_system_status") =>
        jsonFetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers,
          expectedStatus: 200,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: tool,
              arguments: {
                agent_id_or_alias: agentId,
                ...(tool === "run_shell" ? { command: "node --version" } : {}),
              },
            },
          }),
        });
      expect((await call(a.headers, first.id)).result).toBeDefined();
      expect((await call(b.headers, second.id)).result).toBeDefined();
      expect((await call(c.headers, third.id)).result).toBeDefined();
      for (const [client, target] of [
        [a, second],
        [b, first],
        [a, third],
        [c, second],
      ] as const) {
        await jsonFetch(`${baseUrl}/api/agents/${target.id}`, {
          headers: client.headers,
          expectedStatus: 404,
        });
        expect(JSON.stringify(await call(client.headers, target.id))).toContain("AGENT_NOT_FOUND");
      }
      expect(JSON.stringify(await call(a.headers, first.id, "run_shell"))).toContain(
        "CAPABILITY_DENIED",
      );
      expect(JSON.stringify(await call(b.headers, second.id, "run_shell"))).toContain(
        "INVALID_SCOPE",
      );
      expect([one.dispatched(), two.dispatched(), three.dispatched()]).toEqual([1, 1, 1]);

      // A previous connection's valid acknowledgement cannot certify the replacement.
      const oldAck = two.ack();
      const replacement = await open(second, false);
      await expect
        .poll(() => state(b.headers, second.id))
        .toMatchObject({
          status: "online",
          policy_application_state: "unknown",
          applied_policy_version: null,
        });
      replacement.socket.send(JSON.stringify(oldAck));
      // A completed signed action is an ordering barrier on the same socket.
      expect((await call(b.headers, second.id)).result).toBeDefined();
      expect(await state(b.headers, second.id)).toMatchObject({
        policy_application_state: "unknown",
      });
      replacement.socket.send(JSON.stringify(replacement.ack()));
      await expect
        .poll(() => state(b.headers, second.id))
        .toMatchObject({ policy_application_state: "applied" });
      expect((await call(b.headers, second.id)).result).toBeDefined();
      expect(replacement.dispatched()).toBe(2);
      expect(controlPlane.store.revokeOAuthConnection(owner, a.connection.id, nowIso())).toBe(true);
      await jsonFetch(`${baseUrl}/api/agents`, { headers: a.headers, expectedStatus: 401 });
      await jsonFetch(`${baseUrl}/mcp`, {
        headers: a.headers,
        method: "POST",
        expectedStatus: 401,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_system_status", arguments: { agent_id_or_alias: first.id } },
        }),
      });
      expect(one.dispatched()).toBe(1);
      expect((await call(b.headers, second.id)).result).toBeDefined();
      expect(replacement.dispatched()).toBe(3);
    } finally {
      for (const socket of sockets) socket.close();
      for (const executor of executors) executor.dispose();
      controlPlane.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  test("binds SDK browser calls to signed grants and suppresses revoked results and durable content", async () => {
    // The MCP client, OAuth, control plane, WebSocket signatures, executor and
    // dispatcher are production components. Only the browser socket is synthetic.
    const root = mkdtempSync(path.join(os.tmpdir(), "ssh-browser-sdk-fixture-"));
    const { baseUrl, controlPlane, server } = await startHarness({}, root);
    const clients: Client[] = [];
    const dispatcher = new BrowserBridgeDispatcher();
    const { socket: browserSocket, written } = makeFakeBrowserSocket();
    dispatcher.registerSocket(browserSocket, "synthetic-browser");
    dispatcher.handleClientMessage(browserSocket, {
      type: "hello",
      browser: { name: "fixture" },
      paused: true,
    });
    let ws: RuntimeWebSocket | undefined;
    let executor: AgentExecutor | undefined;
    let transportError: unknown;
    const owner = "github:169144131";
    const insertAction = vi.spyOn(controlPlane.store, "insertAction");
    const updateAction = vi.spyOn(controlPlane.store, "updateAction");
    const privateContent = "SYNTHETIC_BROWSER_PAGE_CONTENT";
    const typedContent = "SYNTHETIC_BROWSER_TYPED_CONTENT";
    try {
      const fullToken = await issueTestAccessToken(
        baseUrl,
        "agents:read agents:admin browser:read browser:control",
      );
      const full = controlPlane.store.listUserOAuthConnections(owner)[0]!;
      const narrowToken = await issueTestAccessToken(baseUrl, "agents:read browser:read");
      const narrow = controlPlane.store
        .listUserOAuthConnections(owner)
        .find((c) => c.id !== full.id)!;
      const headers = { Authorization: "Bearer " + fullToken };
      const enrollment = await jsonFetch(baseUrl + "/api/agents/enrollment-tokens", {
        method: "POST",
        headers,
        body: JSON.stringify({ alias: "browser-sdk-fixture", requested_profile: "read-only" }),
        expectedStatus: 201,
      });
      expect(typeof enrollment.enrollment_token).toBe("string");
      expect(String(enrollment.enrollment_token).length).toBeGreaterThan(0);
      const keys = generateEd25519PemKeyPair();
      const enrolled = await jsonFetch(baseUrl + "/api/agents/enroll", {
        method: "POST",
        body: JSON.stringify({
          token: String(enrollment.enrollment_token),
          public_key: keys.publicKeyPem,
          host: defaultHostMetadata(),
        }),
        expectedStatus: 200,
      });
      const agentId = String(enrolled.agent_id);
      const serverKey = String(enrolled.control_plane_public_key);
      expect((enrolled.policy as AgentPolicy).capabilities["browser.read"]).not.toBe(true);
      for (const connection of [full, narrow])
        controlPlane.store.setOAuthConnectionDevices(owner, connection.id, [agentId], nowIso());
      await jsonFetch(baseUrl + "/api/agents/" + agentId + "/policy", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          policy: {
            profile: "read-only",
            capabilities: { "browser.read": true, "browser.control": true },
            allowBrowserOrigins: ["https://fixture.example"],
          },
        }),
        expectedStatus: 200,
      });
      const policy = controlPlane.store.getAgent(agentId)!.policy;
      let appliedPolicy = enrolled.policy as AgentPolicy;
      executor = new AgentExecutor(appliedPolicy, keys.privateKeyPem, (action, timeout) =>
        dispatcher.dispatch(action, appliedPolicy, timeout),
      );
      const agent = executor;
      const live = new (wsCtor())(String(enrolled.websocket_url));
      ws = live;
      const hello = signedHello(agentId, keys.privateKeyPem, appliedPolicy);
      const ready = new AgentReadyTracker(serverKey);
      ready.recordHello(hello);
      expect(policy.version).toBeGreaterThan(1);
      let awaitingPolicyUpdate = true;
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Fixture handshake timed out")), 5000);
        live.onopen = () => live.send(JSON.stringify(hello));
        live.onerror = (error) => {
          clearTimeout(timeout);
          reject(error);
        };
        live.onmessage = (event) => {
          try {
            const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
            // The server always sends a signed policy update before readiness
            // for this fixture (policy version > 1). Local handshake state,
            // not an untrusted message discriminator, selects verification.
            if (awaitingPolicyUpdate) {
              if (!verifyEnvelope(payload, serverKey))
                throw new Error("Invalid signed policy update");
              const update = parseControlPlaneEnvelope(payload);
              if (update.type !== "policy.update" || update.agent_id !== agentId)
                throw new Error("Unexpected policy update");
              appliedPolicy = update.policy;
              agent.updatePolicy(appliedPolicy);
              awaitingPolicyUpdate = false;
              return;
            }
            if (ready.accept(payload.ready_proof) !== "verified")
              throw new Error("Invalid signed readiness proof");
            expect(payload.type).toBe("agent.ready");
            expect(appliedPolicy).toEqual(policy);
            const ack = createAppliedPolicyAck(
              payload.policy_challenge,
              agentId,
              hello.nonce,
              appliedPolicy,
              serverKey,
              keys.privateKeyPem,
            );
            if (!ack) throw new Error("Missing signed policy acknowledgement");
            live.onmessage = (actionEvent) => {
              void (async () => {
                const message = JSON.parse(String(actionEvent.data)) as Record<string, unknown>;
                if (!verifyEnvelope(message, serverKey))
                  throw new Error("Invalid action signature");
                const action = parseControlPlaneEnvelope(message);
                if (action.type !== "action.request" || action.agent_id !== agentId)
                  throw new Error("Unexpected fixture action");
                const result = await agent.execute(action);
                expect(
                  verifyEnvelope(result as unknown as Record<string, unknown>, keys.publicKeyPem),
                ).toBe(true);
                live.send(JSON.stringify(result));
              })().catch((error) => {
                transportError = error;
                live.close();
              });
            };
            live.send(JSON.stringify(ack));
            clearTimeout(timeout);
            resolve();
          } catch (error) {
            clearTimeout(timeout);
            reject(error);
          }
        };
      });
      await expect
        .poll(
          async () =>
            (await jsonFetch(baseUrl + "/api/agents/" + agentId, { headers, expectedStatus: 200 }))
              .agent,
        )
        .toMatchObject({ policy_application_state: "applied" });
      async function connect(token: string) {
        const client = new Client(
          { name: "browser-sdk-fixture", version: "1.0.0" },
          { versionNegotiation: { mode: { pin: "2026-07-28" } } },
        );
        clients.push(client);
        await client.connect(
          new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), {
            requestInit: { headers: { Authorization: "Bearer " + token } },
          }),
        );
        return client;
      }
      const [controller, reader] = await Promise.all([connect(fullToken), connect(narrowToken)]);
      const args = { agent_id_or_alias: agentId, browser: "fixture", tab_id: 7 };
      expect((await controller.listTools()).tools.map((t) => t.name)).toContain("browser_type");
      expect((await reader.listTools()).tools.map((t) => t.name)).not.toContain("browser_type");
      const denied = await controller.callTool({ name: "browser_read_page", arguments: args });
      expect(denied.isError).toBe(true);
      expect(written).toHaveLength(0);
      const narrowDenied = await reader.callTool({
        name: "browser_type",
        arguments: { ...args, ref: "fixture-ref", text: typedContent },
      });
      expect(narrowDenied.isError).toBe(true);
      expect(written).toHaveLength(0);
      // Synthetic socket status is a test fixture, never a real local consent.
      dispatcher.handleClientMessage(browserSocket, { type: "status", paused: false });
      async function nextFrame(count: number) {
        await expect.poll(() => written.length).toBe(count);
        return JSON.parse(written.at(-1)!.subarray(4).toString("utf8")) as {
          id: string;
          op: string;
          authority: Record<string, unknown>;
          args: Record<string, unknown>;
        };
      }
      const pendingRead = controller.callTool({ name: "browser_read_page", arguments: args });
      const frame = await nextFrame(1);
      expect(frame.op).toBe("page.read");
      expect(frame.authority).toMatchObject({
        connection_id: full.id,
        grant_revision: controlPlane.store.getDeviceGrantRevision(owner, full.id, agentId),
        policy_version: policy.version,
        allowed_origins: ["https://fixture.example"],
      });
      expect(frame.args).toEqual({ browser: "fixture", tab_id: 7 });
      dispatcher.handleClientMessage(browserSocket, {
        type: "response",
        id: frame.id,
        ok: true,
        result: {
          title: privateContent,
          url: "https://fixture.example/page",
          origin: "https://fixture.example",
          documentToken: "fixture-document",
          text: privateContent,
          truncated: false,
          sensitiveFieldsHidden: 0,
          elements: [],
        },
      });
      expect((await pendingRead).structuredContent).toMatchObject({ title: privateContent });
      const pendingType = controller.callTool({
        name: "browser_type",
        arguments: { ...args, ref: "fixture-ref", text: typedContent },
      });
      const typeFrame = await nextFrame(2);
      expect(typeFrame.op).toBe("page.type");
      expect(typeFrame.args).toEqual({
        browser: "fixture",
        tab_id: 7,
        ref: "fixture-ref",
        text: typedContent,
      });
      dispatcher.handleClientMessage(browserSocket, {
        type: "response",
        id: typeFrame.id,
        ok: true,
        result: { ok: true, typedLength: typedContent.length, ref: "fixture-ref" },
      });
      expect((await pendingType).isError).not.toBe(true);
      const lateRead = controller.callTool({ name: "browser_read_page", arguments: args });
      const lateFrame = await nextFrame(3);
      controlPlane.store.setOAuthConnectionDevices(owner, full.id, [], nowIso());
      dispatcher.handleClientMessage(browserSocket, {
        type: "response",
        id: lateFrame.id,
        ok: true,
        result: {
          title: privateContent,
          url: "https://fixture.example/page",
          origin: "https://fixture.example",
          documentToken: "fixture-document",
          text: privateContent,
          truncated: false,
          sensitiveFieldsHidden: 0,
          elements: [],
        },
      });
      const revoked = await lateRead;
      expect(revoked.isError).toBe(true);
      expect(JSON.stringify(revoked)).not.toContain(privateContent);
      expect(JSON.stringify(revoked)).toContain("POLICY_DENIED");
      expect(JSON.stringify(controlPlane.store.listAudit(owner, agentId, 100))).not.toContain(
        privateContent,
      );
      expect(JSON.stringify(controlPlane.store.listAudit(owner, agentId, 100))).not.toContain(
        typedContent,
      );
      expect(insertAction.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(updateAction.mock.calls.length).toBeGreaterThanOrEqual(3);
      for (const [record] of insertAction.mock.calls) {
        expect(record.args).toEqual({ redacted: true });
      }
      for (const [record] of updateAction.mock.calls) {
        expect(JSON.stringify(record)).not.toContain(privateContent);
        expect(JSON.stringify(record)).not.toContain(typedContent);
        if (record.result) expect(record.result.stdout).toBe("[browser result omitted]");
      }
      expect(transportError).toBeUndefined();
    } finally {
      insertAction.mockRestore();
      updateAction.mockRestore();
      dispatcher.unregisterSocket(browserSocket);
      for (const client of clients) await client.close();
      ws?.close();
      executor?.dispose();
      controlPlane.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 30_000);

  const hasRecoveryTools =
    process.platform !== "win32" &&
    existsSync("/usr/bin/age") &&
    existsSync("/usr/bin/openssl") &&
    spawnSync("age-keygen", ["--version"], { timeout: 2000 }).status === 0 &&
    spawnSync("python3", ["--version"], { timeout: 2000 }).status === 0;
  test.skipIf(!hasRecoveryTools && process.env.SSH_MCP_REQUIRE_BACKUP_TESTS !== "true")(
    "restores an encrypted application database and signing identity without losing post-cutover grants",
    async () => {
      expect(hasRecoveryTools, "Required recovery fixture tools are missing").toBe(true);
      const root = mkdtempSync(path.join(os.tmpdir(), "ssh-recovery-fixture-"));
      const source = path.join(root, "source");
      const target = path.join(root, "target");
      const reverse = path.join(root, "reverse");
      for (const dir of [source, target, reverse]) mkdirSync(dir, { mode: 0o700 });
      let harness: Awaited<ReturnType<typeof startHarness>> | undefined;
      let live: RuntimeWebSocket | undefined;
      let executor: AgentExecutor | undefined;
      let wireError: unknown;
      const owner = "github:169144131";
      const scope = "agents:read agents:admin status:read";
      const repo = process.cwd();
      const run = (file: "python3" | "age-keygen", args: string[]) => {
        const result = spawnSync(file, args, {
          cwd: root,
          encoding: "utf8",
          timeout: 30_000,
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
        });
        if (result.status !== 0) throw new Error("Synthetic backup command failed: " + file);
        return result.stdout.trim();
      };
      const configFor = (dir: string) => ({
        databaseUrl: path.join(dir, "sshautomator.db"),
        controlPlaneSigningKeyPath: path.join(dir, "control-plane-ed25519.json"),
        jwtSigningKeyPath: path.join(dir, "jwt-ed25519.json"),
      });
      async function stopWriter() {
        live?.close();
        live = undefined;
        executor?.dispose();
        executor = undefined;
        if (!harness) return;
        const previous = harness;
        harness = undefined;
        previous.controlPlane.close();
        await new Promise<void>((resolve) => previous.server.close(() => resolve()));
      }
      try {
        harness = await startHarness(configFor(source), root);
        const { baseUrl } = harness;
        const port = Number(new URL(baseUrl).port);
        const active = await issueTestCredentials(baseUrl, scope);
        expect(active.refreshToken).toMatch(/^[a-zA-Z0-9_-]{32,128}$/u);
        const revoked = await issueTestCredentials(baseUrl, scope);
        const activeHeaders = { Authorization: "Bearer " + active.accessToken };
        const revokedHeaders = { Authorization: "Bearer " + revoked.accessToken };
        const connections = harness.controlPlane.store.listUserOAuthConnections(owner);
        const activeConnection = connections.find((c) => c.clientId === active.clientId)!;
        const revokedConnection = connections.find((c) => c.clientId === revoked.clientId)!;
        const enrollment = await jsonFetch(baseUrl + "/api/agents/enrollment-tokens", {
          method: "POST",
          headers: activeHeaders,
          body: JSON.stringify({ alias: "recovery-fixture", requested_profile: "read-only" }),
          expectedStatus: 201,
        });
        const keys = generateEd25519PemKeyPair();
        const enrolled = await jsonFetch(baseUrl + "/api/agents/enroll", {
          method: "POST",
          body: JSON.stringify({
            token: String(enrollment.enrollment_token),
            public_key: keys.publicKeyPem,
            host: defaultHostMetadata(),
          }),
          expectedStatus: 200,
        });
        const agentId = String(enrolled.agent_id);
        const serverKey = String(enrolled.control_plane_public_key);
        const policy = enrolled.policy as AgentPolicy;
        for (const connection of [activeConnection, revokedConnection]) {
          harness.controlPlane.store.setOAuthConnectionDevices(
            owner,
            connection.id,
            [agentId],
            nowIso(),
          );
        }
        const jwks = await jsonFetch(baseUrl + "/oauth/jwks.json", { expectedStatus: 200 });
        const getAgents = (headers: Record<string, string>, status = 200) =>
          jsonFetch(baseUrl + "/api/agents", { headers, expectedStatus: status });
        expect((await getAgents(activeHeaders)).agents).toEqual([
          expect.objectContaining({ id: agentId }),
        ]);
        async function signedAction(headers: Record<string, string>) {
          executor = new AgentExecutor(policy, keys.privateKeyPem);
          const agent = executor;
          const ws = new (wsCtor())(String(enrolled.websocket_url));
          live = ws;
          const hello = signedHello(agentId, keys.privateKeyPem, policy);
          const tracker = new AgentReadyTracker(serverKey);
          tracker.recordHello(hello);
          await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error("Recovery fixture handshake timed out")),
              5000,
            );
            ws.onopen = () => ws.send(JSON.stringify(hello));
            ws.onerror = (error) => {
              clearTimeout(timeout);
              reject(error);
            };
            ws.onmessage = (event) => {
              try {
                const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
                if (tracker.accept(payload.ready_proof) !== "verified")
                  throw new Error("Restored readiness signature rejected");
                expect(payload.type).toBe("agent.ready");
                const ack = createAppliedPolicyAck(
                  payload.policy_challenge,
                  agentId,
                  hello.nonce,
                  policy,
                  serverKey,
                  keys.privateKeyPem,
                );
                if (!ack) throw new Error("Restored policy proof rejected");
                ws.onmessage = (actionEvent) => {
                  void (async () => {
                    const message = JSON.parse(String(actionEvent.data)) as Record<string, unknown>;
                    if (!verifyEnvelope(message, serverKey))
                      throw new Error("Restored action signature rejected");
                    const envelope = parseControlPlaneEnvelope(message);
                    if (envelope.type !== "action.request" || envelope.agent_id !== agentId)
                      throw new Error("Unexpected recovery action");
                    const result = await agent.execute(envelope);
                    if (
                      !verifyEnvelope(
                        result as unknown as Record<string, unknown>,
                        keys.publicKeyPem,
                      )
                    )
                      throw new Error("Invalid agent result");
                    ws.send(JSON.stringify(result));
                  })().catch((error) => {
                    wireError = error;
                    ws.close();
                  });
                };
                ws.send(JSON.stringify(ack));
                clearTimeout(timeout);
                resolve();
              } catch (error) {
                clearTimeout(timeout);
                reject(error);
              }
            };
          });
          await expect
            .poll(
              async () =>
                (
                  await jsonFetch(baseUrl + "/api/agents/" + agentId, {
                    headers,
                    expectedStatus: 200,
                  })
                ).agent,
            )
            .toMatchObject({ policy_application_state: "applied" });
          const reply = await jsonFetch(baseUrl + "/mcp", {
            method: "POST",
            headers,
            expectedStatus: 200,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "get_system_status", arguments: { agent_id_or_alias: agentId } },
            }),
          });
          expect(reply.result).toMatchObject({ structuredContent: { action: { status: "ok" } } });
          expect(wireError).toBeUndefined();
        }
        await signedAction(activeHeaders);
        await stopWriter();

        run("age-keygen", ["-o", "age-identity.txt"]);
        const recipient = run("age-keygen", ["-y", "age-identity.txt"]);
        const identity = path.join(root, "age-identity.txt");
        function snapshot(from: string, to: string, file: string) {
          // The only inputs are our own disposable fixture and generated keys.
          run("python3", [
            path.join(repo, "scripts/create-encrypted-backup.py"),
            "--source-dir",
            from,
            "--recipient",
            recipient,
            "--output",
            file,
          ]);
          const archive = path.join(root, file);
          const verified = run("python3", [
            path.join(repo, "scripts/verify-encrypted-backup.py"),
            "--archive",
            archive,
            "--identity",
            identity,
          ]);
          expect(JSON.parse(verified)).toMatchObject({
            status: "pass",
            database: "ok",
            validatedKeyPairs: 2,
          });
          // Test-only extraction uses the production verifier's safe member selection
          // into a new private fixture directory, never a live service path.
          run("python3", [
            path.join(repo, "test/helpers/restore-encrypted-fixture.py"),
            archive,
            identity,
            to,
          ]);
        }
        snapshot(source, target, "forward.tar.gz.age");
        harness = await startHarness(configFor(target), root, port);
        expect(await jsonFetch(baseUrl + "/oauth/jwks.json", { expectedStatus: 200 })).toEqual(
          jwks,
        );
        expect((await getAgents(activeHeaders)).agents).toEqual([
          expect.objectContaining({ id: agentId }),
        ]);
        await signedAction(activeHeaders);
        // OAuth token endpoint requests use the standard form encoding.
        const refreshBody = new URLSearchParams({
          grant_type: "refresh_token",
          client_id: active.clientId,
        });
        refreshBody.set("refresh_token", active.refreshToken);
        const refresh = (expectedStatus: number) =>
          jsonFetch(baseUrl + "/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: refreshBody.toString(),
            expectedStatus,
          });
        const refreshed = await refresh(200);
        const resumedHeaders = { Authorization: "Bearer " + String(refreshed.access_token) };
        // New committed authorization changes on the destination must survive reverse migration.
        expect(
          harness.controlPlane.store.revokeOAuthConnection(owner, revokedConnection.id, nowIso()),
        ).toBe(true);
        await getAgents(revokedHeaders, 401);
        const newClient = await issueTestCredentials(baseUrl, scope);
        const newConnection = harness.controlPlane.store
          .listUserOAuthConnections(owner)
          .find((c) => c.clientId === newClient.clientId)!;
        harness.controlPlane.store.setOAuthConnectionDevices(
          owner,
          newConnection.id,
          [agentId],
          nowIso(),
        );
        await stopWriter();

        snapshot(target, reverse, "reverse.tar.gz.age");
        harness = await startHarness(configFor(reverse), root, port);
        expect(await jsonFetch(baseUrl + "/oauth/jwks.json", { expectedStatus: 200 })).toEqual(
          jwks,
        );
        await getAgents(revokedHeaders, 401);
        expect(await refresh(400)).toMatchObject({ error: "invalid_grant" });
        expect(
          (await getAgents({ Authorization: "Bearer " + newClient.accessToken })).agents,
        ).toEqual([expect.objectContaining({ id: agentId })]);
        await signedAction(resumedHeaders);
      } finally {
        await stopWriter();
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      }
    },
    60_000,
  );

  test("modern tool discovery is private and scope-specific; malformed requests never invoke tools", async () => {
    const { baseUrl, controlPlane, server } = await startHarness();
    const clients: Client[] = [];
    try {
      const narrow = await issueTestAccessToken(baseUrl, "agents:read status:read");
      const broader = await issueTestAccessToken(
        baseUrl,
        "agents:read agents:admin status:read shell:exec",
      );
      const connect = async (token: string) => {
        const client = new Client(
          { name: "contract-fixture", version: "1.0.0" },
          {
            versionNegotiation: { mode: { pin: "2026-07-28" } },
          },
        );
        clients.push(client);
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
        );
        expect(client.getProtocolEra()).toBe("modern");
        expect(client.getServerVersion()?.name).toBe("ssh-mcp-pro");
        return client;
      };
      const a = await connect(narrow);
      const b = await connect(broader);
      // A shell scope alone does not expose shell tools until the account opts in.
      expect((await b.listTools()).tools.map((t) => t.name)).not.toContain("run_shell");
      controlPlane.store.setShellToolsEnabled("github:169144131", true, nowIso());
      const [narrowList, broadList] = await Promise.all([a.listTools(), b.listTools()]);
      expect(narrowList).toMatchObject({ ttlMs: 0, cacheScope: "private" });
      expect(broadList).toMatchObject({ ttlMs: 0, cacheScope: "private" });
      expect(narrowList.tools.map((t) => t.name)).toEqual(["list_agents", "get_system_status"]);
      expect(broadList.tools.map((t) => t.name)).toContain("run_shell");
      expect(
        narrowList.tools.find((t) => t.name === "get_system_status")?.annotations,
      ).toMatchObject({
        readOnlyHint: true,
        openWorldHint: false,
        title: "Get System Status",
      });
      expect(narrowList.tools.find((t) => t.name === "get_system_status")?._meta).toMatchObject({
        securitySchemes: [{ type: "oauth2", scopes: ["status:read"] }],
      });
      const insufficient = await a.callTool({ name: "list_hosts", arguments: {} });
      expect(insufficient.isError).toBe(true);
      expect(insufficient._meta?.["mcp/www_authenticate"]).toEqual([
        `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource", error="insufficient_scope", scope="hosts:read"`,
      ]);
      const listed = await a.callTool({ name: "list_agents", arguments: {} });
      expect(listed.structuredContent).toEqual({
        agents: [],
        setup: expect.objectContaining({ state: "no_devices" }),
      });
      const meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      };
      const headers = {
        Authorization: `Bearer ${broader}`,
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "create_enrollment_token",
      };
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "create_enrollment_token",
          arguments: { alias: "must-not-exist" },
          _meta: meta,
        },
      });
      for (const override of [
        { "Mcp-Method": "tools/list" },
        { "Mcp-Name": "run_shell" },
        { "MCP-Protocol-Version": "2025-11-25" },
      ]) {
        const rejection = await jsonFetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { ...headers, ...override },
          body,
          expectedStatus: 400,
        });
        expect(rejection).toMatchObject({ error: { code: -32020 } });
      }
      const { "Mcp-Name": _name, ...noName } = headers;
      const missingName = await jsonFetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: noName,
        body,
        expectedStatus: 400,
      });
      expect(missingName).toMatchObject({ error: { code: -32020 } });
      const noMeta = await jsonFetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers,
        expectedStatus: 400,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "tools/call",
          params: { name: "list_agents", arguments: {} },
        }),
      });
      expect(noMeta).toMatchObject({ error: { code: -32602 } });
      expect(controlPlane.store.listAgents("github:169144131")).toEqual([]);
      const handoff = await b.callTool({
        name: "create_enrollment_token",
        arguments: { alias: "new & device", requested_profile: "full-admin" },
      });
      expect(handoff.structuredContent).toMatchObject({
        requires_confirmation: true,
        dashboard_url: baseUrl + "/dashboard#enroll=new+%26+device",
      });
      expect(JSON.stringify(handoff)).not.toMatch(/enrollment_token|--token|full-admin/u);
      expect(controlPlane.store.listAgents("github:169144131")).toEqual([]);
      const legacyHeaders = { Authorization: `Bearer ${narrow}` };
      const legacyList = await jsonFetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: legacyHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 43, method: "tools/list" }),
        expectedStatus: 200,
        expectedCacheControl: "no-store",
      });
      expect(legacyList.result).not.toHaveProperty("ttlMs");
      expect(legacyList.result).not.toHaveProperty("cacheScope");
      for (const name of ["constructor", "__proto__", "toString"]) {
        const legacyUnknown = await jsonFetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: legacyHeaders,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 44,
            method: "tools/call",
            params: { name, arguments: {} },
          }),
          expectedStatus: 200,
        });
        expect(legacyUnknown).toMatchObject({ error: { code: -32602 } });
      }
      const privateModernList = await jsonFetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${narrow}`,
          Accept: headers.Accept,
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 46,
          method: "tools/list",
          params: { _meta: meta },
        }),
        expectedStatus: 200,
        expectedCacheControl: "no-store",
      });
      expect(privateModernList.result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
      const denied = await jsonFetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { ...headers, Authorization: `Bearer ${narrow}`, "Mcp-Name": "run_shell" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 45,
          method: "tools/call",
          params: {
            name: "run_shell",
            arguments: { agent_id_or_alias: "missing", command: "node --version" },
            _meta: meta,
          },
        }),
        expectedStatus: 200,
      });
      expect(denied.result).toMatchObject({ isError: true });
      expect(JSON.stringify(denied)).not.toContain("node --version");
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      controlPlane.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  test.each(["legacy", "modern"] as const)(
    "reports an interrupted action to a %s MCP client",
    async (transportKind) => {
      const { baseUrl, controlPlane, server } = await startHarness();
      let ws: RuntimeWebSocket | undefined;
      let client: Client | undefined;
      try {
        const token = await issueTestAccessToken(baseUrl, "agents:read agents:admin status:read");
        const headers = { Authorization: `Bearer ${token}` };
        const enrollment = await jsonFetch(`${baseUrl}/api/agents/enrollment-tokens`, {
          method: "POST",
          headers,
          body: JSON.stringify({ alias: "interrupted-fixture", requested_profile: "read-only" }),
          expectedStatus: 201,
        });
        const keys = generateEd25519PemKeyPair();
        const enrolled = await jsonFetch(`${baseUrl}/api/agents/enroll`, {
          method: "POST",
          body: JSON.stringify({
            token: String(enrollment.enrollment_token),
            public_key: keys.publicKeyPem,
            host: defaultHostMetadata(),
          }),
          expectedStatus: 200,
        });
        const agentId = String(enrolled.agent_id);
        const connection = controlPlane.store.listUserOAuthConnections("github:169144131")[0]!;
        controlPlane.store.setOAuthConnectionDevices(
          "github:169144131",
          connection.id,
          [agentId],
          nowIso(),
        );
        const policy = enrolled.policy as AgentPolicy;
        ws = await connectAgent(
          String(enrolled.websocket_url),
          agentId,
          keys.privateKeyPem,
          policy,
        );
        let dispatched = 0;
        const socket = ws;
        socket.onmessage = (event) => {
          const message = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (message.type === "action.request") {
            dispatched += 1;
            socket.close();
          }
        };
        const args = { agent_id_or_alias: agentId, timeout_seconds: 30 };
        let result: unknown;
        if (transportKind === "modern") {
          client = new Client(
            { name: "interruption-test", version: "1.0.0" },
            { versionNegotiation: { mode: { pin: "2026-07-28" } } },
          );
          await client.connect(
            new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
              requestInit: { headers },
            }),
          );
          expect(client.getProtocolEra()).toBe("modern");
          result = await client.callTool({ name: "get_system_status", arguments: args });
          expect(result).toMatchObject({
            isError: true,
            structuredContent: { code: "ACTION_OUTCOME_UNKNOWN" },
          });
        } else {
          result = await jsonFetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "get_system_status", arguments: args },
            }),
            expectedStatus: 200,
          });
          expect(result).toMatchObject({
            result: { isError: true, structuredContent: { code: "ACTION_OUTCOME_UNKNOWN" } },
          });
        }
        expect(JSON.stringify(result)).toContain("outcome is unknown");
        expect(JSON.stringify(result)).toContain("do not automatically replay");
        expect(dispatched).toBe(1);
      } finally {
        await client?.close();
        ws?.close();
        controlPlane.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    10_000,
  );

  test("closes unauthenticated agent sockets at the configured hello deadline", async () => {
    const { baseUrl, controlPlane, server } = await startHarness({
      agentHelloTimeoutMs: 1_000,
      agentHeartbeatIntervalMs: 1_000,
      agentIdleTimeoutMs: 2_000,
      maxAgentConnections: 4,
      maxAgentConnectionsPerAgent: 2,
    });
    try {
      const websocketUrl = `${baseUrl.replace(/^http/u, "ws")}/api/agents/connect`;
      const WebSocket = wsCtor();
      const ws = new WebSocket(websocketUrl);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("websocket did not open")), 5_000);
        ws.onopen = () => {
          clearTimeout(timeout);
          resolve();
        };
        ws.onerror = (error) => {
          clearTimeout(timeout);
          reject(new Error(String(error)));
        };
      });

      const waiting = await jsonFetch(`${baseUrl}/readyz`, { expectedStatus: 200 });
      expect(waiting).toEqual(
        expect.objectContaining({
          agent_connections_open: 1,
          agent_connections_unauthenticated: 1,
        }),
      );

      let errorCode: unknown;
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("hello deadline was not enforced")),
          5_000,
        );
        ws.onmessage = (event) => {
          const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
          errorCode = payload.code;
        };
        ws.onclose = () => {
          clearTimeout(timeout);
          resolve();
        };
        ws.onerror = (error) => {
          clearTimeout(timeout);
          reject(new Error(String(error)));
        };
      });
      expect(errorCode).toBe("AGENT_TIMEOUT");

      let closed: Record<string, unknown> | undefined;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        closed = await jsonFetch(`${baseUrl}/readyz`, { expectedStatus: 200 });
        if (closed.agent_connections_open === 0 && closed.agent_connections_unauthenticated === 0) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(closed).toEqual(
        expect.objectContaining({
          agent_connections_open: 0,
          agent_connections_unauthenticated: 0,
        }),
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      controlPlane.close();
    }
  }, 15_000);
  test.skipIf(!process.env.SSH_MCP_PACKED_CONSUMER)(
    "installed package first-use loopback acceptance",
    async () => {
      const workspace = process.env.SSH_MCP_PACKED_CONSUMER!;
      const root = mkdtempSync(path.join(workspace, "agent-first-use-"));
      try {
        const { baseUrl, controlPlane, server } = await startHarness({}, root);
        try {
          const token = await issueTestAccessToken(
            baseUrl,
            "agents:read agents:admin status:read shell:exec",
          );
          await exercisePackedAgentFirstUse(
            workspace,
            root,
            baseUrl,
            controlPlane,
            token,
            jsonFetch,
          );
        } finally {
          controlPlane.close();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      } finally {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      }
    },
    120000,
  );
});
