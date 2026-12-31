import Ajv from "ajv/dist/2020.js";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentPolicy } from "../../src/remote/policy.js";
import {
  hashSecret,
  issueAccessToken,
  loadJwtKeyPair,
  randomToken,
} from "../../src/remote/crypto.js";
import {
  REMOTE_CAPABILITIES,
  REMOTE_SCOPES,
  REVIEWER_DEMO_SCOPES,
  REVIEWER_DEMO_USER_ID,
  type RemoteAgentRecord,
  type RemotePrincipal,
  type RemoteToolName,
} from "../../src/remote/types.js";
import { jsonRequest, request } from "../helpers/web-dashboard-fixture.js";
import { describe, expect, test, vi } from "vitest";
import {
  PUBLIC_BASE_URL,
  createControlPlane,
  dispatch,
  setCookie,
  login,
  authorizationUrl,
  jsonBodyRequest,
  formRequest,
} from "../helpers/reviewer-sandbox-fixture.js";

describe("OpenAI reviewer sandbox browser authentication", () => {
  test.each([
    ["local", "http://localhost/reviewer-synthetic-callback", "hosts:read agents:read status:read"],
    [
      "ChatGPT",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "hosts:read agents:read status:read",
    ],
    ["Claude", "https://claude.ai/api/mcp/auth_callback", ""],
  ])(
    "%s OAuth returns only synthetic devices and status without production dispatch",
    async (client, redirectUri, scopes) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "reviewer-synthetic-mcp-"));
      const controlPlane = createControlPlane(dir);
      try {
        await controlPlane.initialize();
        const loginResult = await login(controlPlane);
        const sessionCookie = setCookie(loginResult.response, "ssh_mcp_reviewer_session")!;
        const registered = await dispatch(
          controlPlane,
          jsonRequest("POST", "/oauth/register", {
            client_name: client,
            redirect_uris: [redirectUri],
          }),
          "/oauth/register",
        );
        const clientId = String(JSON.parse(registered.response.body).client_id);

        const authorize = await dispatch(
          controlPlane,
          request("GET", authorizationUrl(clientId, redirectUri, scopes), {
            cookie: sessionCookie,
          }),
          "/oauth/authorize",
        );
        const transactionCookie = setCookie(authorize.response, "ssh_mcp_oauth_tx")!;
        const transaction = transactionCookie.slice("ssh_mcp_oauth_tx=".length);
        const approved = await dispatch(
          controlPlane,
          formRequest(
            "POST",
            "/oauth/approve",
            { transaction, provider: "reviewer_demo" },
            { origin: PUBLIC_BASE_URL, cookie: `${sessionCookie}; ${transactionCookie}` },
          ),
          "/oauth/approve",
        );
        const callbackHref = /href="([^"]+)"/u.exec(approved.response.body)?.[1];
        if (!callbackHref)
          throw new Error("Reviewer approval did not return an authorization code");
        const callback = new URL(callbackHref.replaceAll("&amp;", "&"));
        expect(callback.origin + callback.pathname).toBe(redirectUri);
        expect(callback.searchParams.get("state")).toBe("reviewer-state");
        expect(callback.searchParams.get("iss")).toBe(PUBLIC_BASE_URL);
        const code = callback.searchParams.get("code") ?? "";
        const tokenResult = await dispatch(
          controlPlane,
          formRequest("POST", "/oauth/token", {
            grant_type: "authorization_code",
            client_id: clientId,
            code,
            redirect_uri: redirectUri,
            code_verifier: "reviewer-pkce-verifier",
          }),
          "/oauth/token",
        );
        expect(tokenResult.response.statusCode).toBe(200);
        const accessToken = String(JSON.parse(tokenResult.response.body).access_token);
        const authorization = { authorization: `Bearer ${accessToken}` };

        const ownerId = "github:reviewer-synthetic-owner";
        const now = new Date().toISOString();
        controlPlane.store.upsertUser({
          internalId: ownerId,
          id: "reviewer-synthetic-owner",
          login: "reviewer-synthetic-owner",
          now,
        });
        const ownerAgent: RemoteAgentRecord = {
          id: "owner-production-agent",
          userId: ownerId,
          alias: "owner-production-device",
          status: "online",
          profile: "read-only",
          policy: createAgentPolicy("read-only"),
          policyVersion: 1,
          hostMetadata: {
            hostname: "owner-production-device",
            os: "Ubuntu 24.04 LTS",
            arch: "x86_64",
            platform: "linux",
          },
          createdAt: now,
          updatedAt: now,
        };
        controlPlane.store.insertAgent(ownerAgent);

        const listAgentsSpy = vi.spyOn(controlPlane.store, "listAgents");
        const getAgentByAliasSpy = vi.spyOn(controlPlane.store, "getAgentByAlias");
        const listAuditSpy = vi.spyOn(controlPlane.store, "listAudit");
        const insertActionSpy = vi.spyOn(controlPlane.store, "insertAction");
        const insertAuditSpy = vi.spyOn(controlPlane.store, "insertAudit");
        const dispatchActionSpy = vi.spyOn(
          (
            controlPlane as unknown as {
              agentOperations: { dispatchAction: (...args: unknown[]) => Promise<unknown> };
            }
          ).agentOperations,
          "dispatchAction",
        );

        const mcpCall = async (method: string, params?: Record<string, unknown>) => {
          const result = await dispatch(
            controlPlane,
            jsonBodyRequest(
              "POST",
              "/mcp",
              { jsonrpc: "2.0", id: randomToken(6), method, ...(params ? { params } : {}) },
              authorization,
            ),
            "/mcp",
          );
          return JSON.parse(result.response.body) as Record<string, unknown>;
        };

        const stream = await dispatch(
          controlPlane,
          request("GET", "/mcp", { ...authorization, accept: "text/event-stream" }),
          "/mcp",
        );
        expect(stream.response.statusCode).toBe(405);
        expect(stream.response.body).toBe("");

        const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
        const acknowledged = await dispatch(
          controlPlane,
          jsonBodyRequest("POST", "/mcp", initialized, {
            ...authorization,
            "mcp-protocol-version": "2025-11-25",
          }),
          "/mcp",
        );
        expect(acknowledged.response.statusCode).toBe(202);
        expect(acknowledged.response.body).toBe("");
        expect(await mcpCall(initialized.method)).toMatchObject({ error: { code: -32601 } });

        for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
          for (const id of [0, "health"]) {
            const ping = await dispatch(
              controlPlane,
              jsonBodyRequest(
                "POST",
                "/mcp",
                { jsonrpc: "2.0", id, method: "ping" },
                { ...authorization, "mcp-protocol-version": version },
              ),
              "/mcp",
            );
            expect(ping.response.statusCode).toBe(200);
            expect(JSON.parse(ping.response.body)).toEqual({ jsonrpc: "2.0", id, result: {} });
          }
        }
        expect(await mcpCall("ping", {})).toMatchObject({ result: {} });
        expect(await mcpCall("unknown")).toMatchObject({ error: { code: -32601 } });

        const toolList = await mcpCall("tools/list");
        const tools = (toolList.result as { tools: Array<{ name: string }> }).tools;
        expect(new Set(tools.map((t) => t.name)).size).toBe(61);

        // The inspection resource never offers the reviewer catalog, only the
        // three read-only inspection tools, and refuses every other tool.
        const inspectCall = async (method: string, params?: Record<string, unknown>) => {
          const result = await dispatch(
            controlPlane,
            jsonBodyRequest(
              "POST",
              "/mcp/inspect",
              { jsonrpc: "2.0", id: randomToken(6), method, ...(params ? { params } : {}) },
              authorization,
            ),
            "/mcp/inspect",
          );
          return result.response.body;
        };
        const inspectTools = (
          JSON.parse(await inspectCall("tools/list")) as {
            result: { tools: Array<{ name: string }> };
          }
        ).result.tools;
        expect(inspectTools.map((t) => t.name).sort()).toEqual([
          "get_system_status",
          "list_agents",
          "list_hosts",
        ]);
        const refused = await inspectCall("tools/call", {
          name: "run_shell",
          arguments: { agent_id_or_alias: "reviewer-linux-online", command: "id" },
        });
        expect(refused).toContain("not available on the inspection resource");
        expect(
          await inspectCall("tools/call", { name: "list_hosts", arguments: {} }),
        ).not.toContain("not available on the inspection resource");
        const ajv = new Ajv();
        const fields = new Map<string, unknown>(
          Object.entries({
            agent_id_or_alias: "reviewer-linux-online",
            browser: "default",
            tab_id: 1,
            ref: "r1",
            key: "Tab",
            delta_y: 100,
            url: "https://example.invalid/demo",
            text: "never-echo-input",
            alias: "demo",
            service: "sample-api",
            unit_or_file: "sample-api",
            path: "/demo/report.txt",
            command: "never-echo-input",
            content: "never-echo-input",
            name_pattern: "*.txt",
            query: "sample",
            old_text: "ready",
            new_text: "updated",
            process_id: "sample-process-1",
            input: "never-echo-input",
            policy: {},
            operation: "stat",
            x: 1,
            y: 1,
            from_x: 1,
            from_y: 1,
            to_x: 2,
            to_y: 2,
            direction: "down",
            keys: "tab",
            target: "never-echo-input",
            expression: "never-echo-input",
            index: 0,
            pinned: true,
            muted: true,
            factor: 1,
            state: "normal",
            window_id: 1,
          }),
        );
        const overrides = new Map<string, Record<string, unknown>>([
          ["file_manage", { operation: "mkdir" }],
          ["desktop_mouse_button", { action: "down" }],
          ["desktop_window_control", { action: "minimize", window_id: "sample-window" }],
          ["desktop_clipboard", { action: "read" }],
          ["browser_capture", { action: "start" }],
          ["browser_dialog", { action: "dismiss" }],
        ]);
        for (const t of tools as Array<{
          name: string;
          inputSchema: { required?: string[] };
          outputSchema: object;
        }>) {
          const args = {
            ...Object.fromEntries(
              (t.inputSchema.required ?? []).map((key) => [key, fields.get(key)]),
            ),
            ...overrides.get(t.name),
          };
          expect(ajv.validate(t.inputSchema, args), t.name).toBe(true);
          const reply = await mcpCall("tools/call", { name: t.name, arguments: args });
          const data = (reply.result as { structuredContent: Record<string, unknown> })
            .structuredContent;
          expect(data, t.name).toMatchObject({ sample_data: true, source: "synthetic" });
          expect(ajv.validate(t.outputSchema, data), t.name).toBe(true);
          expect(JSON.stringify(data)).not.toMatch(/owner-production-device|never-echo-input/);
        }

        const hostsCall = await mcpCall("tools/call", { name: "list_hosts", arguments: {} });
        const hosts = (hostsCall.result as { structuredContent: Record<string, unknown> })
          .structuredContent;
        expect(hosts).toMatchObject({ sample_data: true, source: "synthetic" });
        expect(hosts.hosts).toHaveLength(2);
        expect(JSON.stringify(hosts)).not.toContain("owner-production-device");

        const agentsCall = await mcpCall("tools/call", { name: "list_agents", arguments: {} });
        const agents = (agentsCall.result as { structuredContent: Record<string, unknown> })
          .structuredContent;
        expect(agents).toMatchObject({ sample_data: true, source: "synthetic" });
        expect(agents.agents).toHaveLength(2);
        expect(JSON.stringify(agents)).not.toContain("owner-production-device");

        const statusCall = await mcpCall("tools/call", {
          name: "get_system_status",
          arguments: { agent_id_or_alias: "reviewer-linux-online" },
        });
        const status = (statusCall.result as { structuredContent: Record<string, unknown> })
          .structuredContent;
        expect(status).toMatchObject({ sample_data: true, source: "synthetic" });
        expect(status.action).toMatchObject({ status: "ok", exit_code: 0, synthetic: true });
        expect((status.action as { stdout: string }).stdout).toContain("SYNTHETIC SAMPLE DATA");

        const offline = await mcpCall("tools/call", {
          name: "get_system_status",
          arguments: { agent_id_or_alias: "reviewer-linux-offline" },
        });
        expect(offline.result).toMatchObject({
          isError: true,
          structuredContent: { error: { code: "AGENT_OFFLINE" } },
        });
        const unknown = await mcpCall("tools/call", {
          name: "get_system_status",
          arguments: { agent_id_or_alias: "not-a-sample-device" },
        });
        expect(unknown.result).toMatchObject({
          isError: true,
          structuredContent: { error: { code: "AGENT_NOT_FOUND" } },
        });
        const deniedTool = await mcpCall("tools/call", {
          name: "run_shell",
          arguments: { agent_id_or_alias: "owner-production-device", command: "id" },
        });
        expect(deniedTool.result).toMatchObject({
          isError: true,
          structuredContent: { error: { code: "AGENT_NOT_FOUND" } },
        });

        const overScopedPrincipal: RemotePrincipal = {
          userId: REVIEWER_DEMO_USER_ID,
          provider: "demo",
          tokenId: "reviewer-over-scoped-test",
          githubId: "",
          githubLogin: "",
          scopes: [...REMOTE_SCOPES],
          capabilities: [...REMOTE_CAPABILITIES],
        };
        const directControlPlane = controlPlane as unknown as {
          callRemoteTool: (
            principal: RemotePrincipal,
            tool: RemoteToolName,
            args: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>;
        };
        await expect(
          directControlPlane.callRemoteTool(overScopedPrincipal, "run_shell", {
            agent_id_or_alias: "owner-production-device",
            command: "id",
          }),
        ).rejects.toMatchObject({ code: "AGENT_NOT_FOUND" });

        // Screen tools answer with a marked sample and never reach a device.
        const screen = await mcpCall("tools/call", {
          name: "desktop_screenshot",
          arguments: { agent_id_or_alias: "reviewer-linux-online" },
        });
        expect(screen.result).toMatchObject({
          structuredContent: { sample_data: true, source: "synthetic" },
        });

        for (const name of ["browser_screenshot", "browser_api", "browser_cdp", "docker_ps"]) {
          const blocked = await mcpCall("tools/call", {
            name,
            arguments: { agent_id_or_alias: "reviewer-linux-online" },
          });
          expect(blocked.result).toMatchObject({
            isError: true,
            structuredContent: { error: { code: "INVALID_SCOPE" } },
          });
        }
        expect(listAgentsSpy).not.toHaveBeenCalled();
        expect(getAgentByAliasSpy).not.toHaveBeenCalled();
        expect(listAuditSpy).not.toHaveBeenCalled();
        expect(insertActionSpy).not.toHaveBeenCalled();
        expect(insertAuditSpy).not.toHaveBeenCalled();
        expect(dispatchActionSpy).not.toHaveBeenCalled();
        vi.restoreAllMocks();
        expect(controlPlane.store.listAgents(ownerId)).toHaveLength(1);
        expect(controlPlane.store.listAgents(REVIEWER_DEMO_USER_ID)).toEqual([]);
      } finally {
        vi.restoreAllMocks();
        controlPlane.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("rejects reviewer authorization-code exchange, refresh, and bearer access when disabled", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewer-disabled-token-boundary-"));
    const enabled = createControlPlane(dir);
    let enabledClosed = false;
    let disabled: RemoteControlPlane | undefined;
    try {
      await enabled.initialize();
      const loginResult = await login(enabled);
      const sessionCookie = setCookie(loginResult.response, "ssh_mcp_reviewer_session")!;
      const registered = await dispatch(
        enabled,
        jsonRequest("POST", "/oauth/register", {
          client_name: "Reviewer Token Boundary",
          redirect_uris: ["http://localhost/reviewer-token-callback"],
        }),
        "/oauth/register",
      );
      const clientId = String(JSON.parse(registered.response.body).client_id);
      const redirectUri = "http://localhost/reviewer-token-callback";
      const issueCode = async () => {
        const authorize = await dispatch(
          enabled,
          request(
            "GET",
            authorizationUrl(clientId, redirectUri, "hosts:read agents:read status:read"),
            { cookie: sessionCookie },
          ),
          "/oauth/authorize",
        );
        const transactionCookie = setCookie(authorize.response, "ssh_mcp_oauth_tx")!;
        const transaction = transactionCookie.slice("ssh_mcp_oauth_tx=".length);
        const approved = await dispatch(
          enabled,
          formRequest(
            "POST",
            "/oauth/approve",
            { transaction, provider: "reviewer_demo" },
            { origin: PUBLIC_BASE_URL, cookie: `${sessionCookie}; ${transactionCookie}` },
          ),
          "/oauth/approve",
        );
        const callbackHref = /href="([^"]+)"/u.exec(approved.response.body)?.[1];
        if (!callbackHref)
          throw new Error("Reviewer approval did not return an authorization code");
        return new URL(callbackHref.replaceAll("&amp;", "&")).searchParams.get("code") ?? "";
      };

      const codeForToken = await issueCode();
      const tokenResult = await dispatch(
        enabled,
        formRequest("POST", "/oauth/token", {
          grant_type: "authorization_code",
          client_id: clientId,
          code: codeForToken,
          redirect_uri: redirectUri,
          code_verifier: "reviewer-pkce-verifier",
        }),
        "/oauth/token",
      );
      expect(tokenResult.response.statusCode).toBe(200);
      const tokenBody = JSON.parse(tokenResult.response.body) as Record<string, string>;
      expect(tokenBody.scope).toBe("hosts:read agents:read status:read");
      expect(tokenBody.refresh_token).toBeTruthy();
      const codeAfterDisable = await issueCode();

      enabled.close();
      enabledClosed = true;
      disabled = createControlPlane(dir, false);
      await disabled.initialize();

      const codeExchange = await dispatch(
        disabled,
        formRequest("POST", "/oauth/token", {
          grant_type: "authorization_code",
          client_id: clientId,
          code: codeAfterDisable,
          redirect_uri: redirectUri,
          code_verifier: "reviewer-pkce-verifier",
        }),
        "/oauth/token",
      );
      expect(codeExchange.response.statusCode).toBe(403);

      // Exercise the actual server-issued refresh credential, never a fixture secret.
      const refreshField = "refresh_token";
      const refreshPayload: Record<string, string> = {
        grant_type: "refresh_token",
        client_id: clientId,
      };
      refreshPayload[refreshField] = tokenBody[refreshField]!;
      const refresh = await dispatch(
        disabled,
        formRequest("POST", "/oauth/token", refreshPayload),
        "/oauth/token",
      );
      expect(refresh.response.statusCode).toBe(400);
      expect(JSON.parse(refresh.response.body)).toEqual({ error: "invalid_grant" });

      const mcp = await dispatch(
        disabled,
        jsonBodyRequest(
          "POST",
          "/mcp",
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { authorization: `Bearer ${tokenBody.access_token}` },
        ),
        "/mcp",
      );
      expect(mcp.response.statusCode).toBe(401);
    } finally {
      if (!enabledClosed) enabled.close();
      disabled?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("grants the review account the requested public scopes and nothing real", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewer-oauth-consent-"));
    const controlPlane = createControlPlane(dir);
    try {
      const loginResult = await login(controlPlane);
      expect(loginResult.response.statusCode).toBe(200);
      const sessionCookie = setCookie(loginResult.response, "ssh_mcp_reviewer_session")!;

      const registered = await dispatch(
        controlPlane,
        jsonRequest("POST", "/oauth/register", {
          client_name: "OpenAI Reviewer Sandbox",
          redirect_uris: ["http://localhost/reviewer-callback"],
        }),
        "/oauth/register",
      );
      expect(registered.response.statusCode).toBe(201);
      const clientId = String(JSON.parse(registered.response.body).client_id);
      const authPath = authorizationUrl(
        clientId,
        "http://localhost/reviewer-callback",
        "hosts:read agents:read status:read logs:read files:write shell:exec docker:manage",
      );
      const authorize = await dispatch(
        controlPlane,
        request("GET", authPath, { cookie: sessionCookie }),
        "/oauth/authorize",
      );
      expect(authorize.response.statusCode).toBe(200);
      expect(authorize.response.body).toContain("Continue with reviewer sandbox");
      expect(authorize.response.body).toContain("Review sandbox — synthetic data only");
      expect(authorize.response.body).toContain("files:write");
      expect(authorize.response.body).toContain("shell:exec");
      expect(authorize.response.body).not.toContain("docker:manage");
      expect(authorize.response.body).not.toContain("All requested permissions");
      expect(authorize.response.body).not.toContain("Continue with Google");
      expect(authorize.response.body).not.toContain("Continue with GitHub");

      const transactionCookie = setCookie(authorize.response, "ssh_mcp_oauth_tx")!;
      const transaction = transactionCookie.slice("ssh_mcp_oauth_tx=".length);
      const denied = await dispatch(
        controlPlane,
        formRequest(
          "POST",
          "/oauth/approve",
          { transaction, provider: "reviewer_demo" },
          { origin: PUBLIC_BASE_URL, cookie: transactionCookie },
        ),
        "/oauth/approve",
      );
      expect(denied.response.statusCode).toBe(403);

      const deniedWriteOnly = await dispatch(
        controlPlane,
        request(
          "GET",
          authorizationUrl(clientId, "http://localhost/reviewer-callback", "docker:manage"),
          { cookie: sessionCookie },
        ),
        "/oauth/authorize",
      );
      expect(deniedWriteOnly.response.statusCode).toBe(403);

      const approved = await dispatch(
        controlPlane,
        formRequest(
          "POST",
          "/oauth/approve",
          { transaction, provider: "reviewer_demo", grant_mode: "requested" },
          { origin: PUBLIC_BASE_URL, cookie: `${sessionCookie}; ${transactionCookie}` },
        ),
        "/oauth/approve",
      );
      expect(approved.response.statusCode).toBe(200);
      const callbackHref = /href="([^"]+)"/u.exec(approved.response.body)?.[1];
      expect(callbackHref).toBeTruthy();
      const callback = new URL(callbackHref!.replaceAll("&amp;", "&"));
      const code = callback.searchParams.get("code");
      expect(code).toBeTruthy();
      expect(callback.searchParams.get("state")).toBe("reviewer-state");
      expect(controlPlane.store.getAuthorizationCodeByHash(hashSecret(code!))).toMatchObject({
        userId: REVIEWER_DEMO_USER_ID,
      });
      const granted = controlPlane.store.getAuthorizationCodeByHash(hashSecret(code!))!.scope;
      expect(granted.split(" ").sort()).toEqual(
        "hosts:read agents:read status:read logs:read files:write shell:exec".split(" ").sort(),
      );
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps the account API closed to the review account, whatever its scopes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewer-account-api-"));
    const controlPlane = createControlPlane(dir);
    try {
      await controlPlane.initialize();
      const keyPair = await loadJwtKeyPair(controlPlane.config.jwtSigningKeyPath);
      const { token } = await issueAccessToken(
        controlPlane.config,
        keyPair,
        { id: REVIEWER_DEMO_USER_ID, provider: "demo" },
        [...REVIEWER_DEMO_SCOPES],
      );
      const authorization = { authorization: `Bearer ${token}` };
      for (const [method, url] of [
        ["POST", "/api/agents/enrollment-tokens"],
        ["GET", "/api/agents"],
        ["GET", "/api/audit"],
      ] as const) {
        const result = await dispatch(
          controlPlane,
          jsonBodyRequest(method, url, { alias: "not-a-real-device" }, authorization),
          url,
        );
        expect(result.response.statusCode).toBe(403);
      }
      expect(controlPlane.store.listAgents(REVIEWER_DEMO_USER_ID)).toEqual([]);
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
