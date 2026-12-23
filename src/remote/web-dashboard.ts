import { dashboardDevices } from "./browser-device-list.js";
import { saveConnectionDevices } from "./dashboard-connection-devices.js";
import { manageBrowser } from "./browser-profiles.js";
import { pairBrowser } from "./browser-pairing.js";
import { parseSetupResumeRequest, SetupResumeStore } from "./setup-resume.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dashboardPolicyInput } from "./desktop-support.js";
import type { JwtKeyPair } from "./crypto.js";
import { addNoStore, readJson, safeError } from "./http-util.js";
import type { OAuthHandler } from "./oauth-handler.js";
import type { AgentWebSocketHandler } from "./agent-handler.js";
import { RemoteStore } from "./store.js";
import type { AuditEvent, RemoteAgentRecord, RemoteConfig, RemotePrincipal } from "./types.js";
import { jsonResponse } from "./util.js";
import { renderDashboardHtml } from "./web-dashboard-html.js";
import { servePublicDiscovery } from "./web-dashboard-public-routes.js";
import { serveDashboardBrandAsset } from "./web-dashboard-brand.js";
import { serveAgentScript } from "./web-dashboard-static.js";
import { createDashboardClientConfigs } from "./web-dashboard-client-config.js";
import { buildDashboardEnrollmentCommands } from "./dashboard-enrollment-commands.js";
import { DashboardAuthHandler } from "./web-dashboard-auth.js";
import { hostedAccountConfirmLabel } from "./hosted-account-identity.js";
import { handleAdminRoute } from "./web-dashboard-admin-routes.js";
import { handleSelfAccountDelete } from "./web-dashboard-account-routes.js";
import {
  handleAiClientMutation,
  handleAiConnectionMutation,
  handleAiProviderDevices,
  handleShellToolsSetting,
} from "./web-dashboard-ai-connection-routes.js";
import {
  handleAiConnectionProfileRoute,
  handleAiProfileRoute,
} from "./web-dashboard-ai-profile-routes.js";

export interface WebDashboardDependencies {
  browserSigningKey?: string;
  config: RemoteConfig;
  store: RemoteStore;
  oauth: OAuthHandler;
  agentHandler: AgentWebSocketHandler;
  getJwtKeyPair: () => JwtKeyPair;
  audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void;
  createEnrollmentToken: (
    principal: RemotePrincipal,
    args: Record<string, unknown>,
  ) => Record<string, unknown>;
  updateAgentPolicy: (
    principal: RemotePrincipal,
    agent: RemoteAgentRecord,
    policyInput: unknown,
  ) => RemoteAgentRecord;
  revokeAgent: (principal: RemotePrincipal, agent: RemoteAgentRecord) => RemoteAgentRecord;
}

export class WebDashboardHandler {
  private readonly auth: DashboardAuthHandler;
  private readonly setupResume = new SetupResumeStore();

  constructor(private readonly deps: WebDashboardDependencies) {
    this.auth = new DashboardAuthHandler(deps);
  }

  getPrincipalFromSession(req: IncomingMessage): RemotePrincipal | undefined {
    return this.auth.getPrincipalFromSession(req);
  }

  async handleSharedGoogleCallback(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    return this.auth.handleSharedGoogleCallback(req, res);
  }

  /** Handle routes for web UI, authentication, dashboard APIs, and agent scripts. */
  async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    if (this.handleScriptRoutes(req, res, pathname)) return true;
    if (await this.auth.handleAuthRoutes(req, res, pathname)) return true;
    if (await this.handleDashboardApiRoutes(req, res, pathname)) return true;
    if (this.handleDashboardPageRoutes(req, res, pathname)) return true;

    return false;
  }

  private handleScriptRoutes(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
    if (
      servePublicDiscovery(req, res, pathname, this.deps.config, () =>
        Boolean(this.getPrincipalFromSession(req)),
      )
    )
      return true;
    if (req.method === "GET" && serveDashboardBrandAsset(res, pathname)) {
      return true;
    }
    if (pathname === "/.well-known/openai-apps-challenge" && req.method === "GET") {
      const challenge = process.env.SSH_MCP_OPENAI_DOMAIN_CHALLENGE?.trim();
      if (challenge && /^[A-Za-z0-9._-]{8,2048}$/u.test(challenge)) {
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(challenge);
        return true;
      }
    }
    // 1. Static installation scripts
    if (
      (pathname === "/install-agent.sh" ||
        pathname === "/install/remote-linux.sh" ||
        pathname === "/install/remote-macos.sh") &&
      req.method === "GET"
    ) {
      serveAgentScript(res, "scripts/install-agent.sh", "text/x-shellscript; charset=utf-8", {
        browserDefault: pathname !== "/install-agent.sh",
        publicBaseUrl: this.deps.config.publicBaseUrl,
      });
      return true;
    }
    if (
      (pathname === "/install-agent.ps1" || pathname === "/install/remote-windows.ps1") &&
      req.method === "GET"
    ) {
      serveAgentScript(res, "scripts/install-agent.ps1", "text/plain; charset=utf-8", {
        publicBaseUrl: this.deps.config.publicBaseUrl,
      });
      return true;
    }

    return false;
  }

  private async handleDashboardApiRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    // Browser mutations require both exact Origin and a non-simple request header.
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method ?? "")) {
      this.auth.assertBrowserMutation(req);
    }
    if (pathname === "/api/dashboard/setup-resume" && req.method === "POST") {
      const principal = this.getPrincipalFromSession(req);
      if (!principal) {
        jsonResponse(res, 401, { error: "Unauthorized" }, addNoStore());
        return true;
      }
      const parsed = parseSetupResumeRequest(await readJson(req));
      if (!parsed) {
        jsonResponse(res, 400, { error: "Invalid setup resume request" }, addNoStore());
        return true;
      }
      jsonResponse(res, 201, this.setupResume.create(principal.userId, parsed), addNoStore());
      return true;
    }
    if (pathname === "/api/dashboard/setup-resume/consume" && req.method === "POST") {
      const principal = this.getPrincipalFromSession(req);
      if (!principal) {
        jsonResponse(res, 401, { error: "Unauthorized" }, addNoStore());
        return true;
      }
      const body = await readJson(req);
      const resumeId = typeof body.resumeId === "string" ? body.resumeId : "";
      const outcome = this.setupResume.consume(resumeId, principal.userId);
      if (!outcome.ok) {
        const status = outcome.reason === "account_mismatch" ? 409 : 410;
        jsonResponse(res, status, { error: outcome.reason }, addNoStore());
        return true;
      }
      jsonResponse(res, 200, outcome.payload, addNoStore());
      return true;
    }
    if (pathname === "/api/dashboard/browser-pair" && req.method === "POST") {
      const paired = pairBrowser(this.deps, this.getPrincipalFromSession(req), await readJson(req));
      jsonResponse(res, 201, paired, addNoStore());
      return true;
    }
    if (pathname === "/api/dashboard/browser-profile" && req.method === "PUT") {
      const result = manageBrowser(
        this.deps,
        this.getPrincipalFromSession(req),
        await readJson(req),
      );
      jsonResponse(res, 200, result, addNoStore());
      return true;
    }
    if (
      await handleAdminRoute(
        this.deps,
        this.auth,
        this.getPrincipalFromSession(req),
        req,
        res,
        pathname,
      )
    ) {
      return true;
    }
    // 3. Web Dashboard REST APIs
    if (pathname === "/api/dashboard/me" && req.method === "GET") {
      this.auth.handleApiMe(req, res);
      return true;
    }
    if (pathname === "/api/dashboard/usage" && req.method === "GET") {
      this.handleApiUsage(req, res);
      return true;
    }
    if (pathname === "/api/dashboard/user-usage" && req.method === "GET") {
      this.handleApiUserUsage(req, res);
      return true;
    }
    if (pathname === "/api/dashboard/ai-clients" && req.method === "GET") {
      this.handleApiAiClients(req, res);
      return true;
    }
    if (pathname === "/api/dashboard/settings/shell-tools" && req.method === "PUT") {
      await handleShellToolsSetting(this.deps, this.getPrincipalFromSession(req), req, res);
      return true;
    }
    if (pathname === "/api/dashboard/account/delete" && req.method === "POST") {
      await handleSelfAccountDelete(
        {
          store: this.deps.store,
          agentHandler: this.deps.agentHandler,
          audit: this.deps.audit,
          clearSessionCookie: () => this.auth.clearSessionCookie(),
        },
        this.getPrincipalFromSession(req),
        req,
        res,
      );
      return true;
    }
    if (pathname.startsWith("/api/dashboard/ai-clients/")) {
      if (req.method === "DELETE" || (req.method === "POST" && pathname.endsWith("/revoke"))) {
        handleAiClientMutation(
          this.deps,
          this.getPrincipalFromSession(req),
          res,
          pathname,
          req.method === "DELETE" ? "remove" : "revoke",
        );
        return true;
      }
    }
    if (pathname.startsWith("/api/dashboard/ai-profiles")) {
      if (
        await handleAiProfileRoute(this.deps, this.getPrincipalFromSession(req), req, res, pathname)
      ) {
        return true;
      }
    }
    if (pathname === "/api/dashboard/ai-provider-devices" && req.method === "PUT") {
      await handleAiProviderDevices(this.deps, this.getPrincipalFromSession(req), req, res);
      return true;
    }
    if (pathname.startsWith("/api/dashboard/ai-connections/")) {
      if (req.method === "DELETE") {
        handleAiConnectionMutation(
          this.deps,
          this.getPrincipalFromSession(req),
          res,
          pathname,
          "remove",
        );
        return true;
      }
      if (req.method === "PUT" && pathname.endsWith("/devices")) {
        await saveConnectionDevices(
          this.deps,
          this.getPrincipalFromSession(req),
          req,
          res,
          pathname,
        );
        return true;
      }
      if (req.method === "PUT" && pathname.endsWith("/profile")) {
        await handleAiConnectionProfileRoute(
          this.deps,
          this.getPrincipalFromSession(req),
          req,
          res,
          pathname,
        );
        return true;
      }
      if (req.method === "POST" && pathname.endsWith("/disconnect")) {
        handleAiConnectionMutation(
          this.deps,
          this.getPrincipalFromSession(req),
          res,
          pathname,
          "disconnect",
        );
        return true;
      }
    }
    if (await this.handleDashboardDeviceRoutes(req, res, pathname)) return true;
    if (pathname === "/api/dashboard/audit" && req.method === "GET") {
      this.handleApiAudit(req, res);
      return true;
    }
    if (pathname === "/api/dashboard/client-configs" && req.method === "GET") {
      this.handleApiClientConfigs(res);
      return true;
    }

    return false;
  }

  private async handleDashboardDeviceRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    if (pathname === "/api/dashboard/devices" && req.method === "GET") {
      this.handleApiDevices(req, res);
      return true;
    }
    if (pathname === "/api/dashboard/devices/enroll" && req.method === "POST") {
      await this.handleApiEnrollDevice(req, res);
      return true;
    }
    if (
      pathname.startsWith("/api/dashboard/devices/") &&
      pathname.endsWith("/revoke") &&
      req.method === "POST"
    ) {
      this.handleApiRevokeDevice(req, res, pathname.slice(0, -"/revoke".length));
      return true;
    }
    if (pathname.startsWith("/api/dashboard/devices/") && req.method === "PATCH") {
      await this.handleApiUpdateDevicePolicy(req, res, pathname);
      return true;
    }
    if (pathname.startsWith("/api/dashboard/devices/") && req.method === "DELETE") {
      await this.handleApiRemoveDevice(req, res, pathname);
      return true;
    }
    return false;
  }

  private handleDashboardPageRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): boolean {
    // 4. HTML Dashboard & Landing
    if (pathname === "/dashboard" && req.method === "GET") {
      this.serveDashboardHtml(req, res);
      return true;
    }

    return false;
  }

  private handleApiAiClients(req: IncomingMessage, res: ServerResponse): void {
    const principal = this.getPrincipalFromSession(req);
    if (!principal) {
      jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
      return;
    }
    jsonResponse(
      res,
      200,
      {
        clients: this.deps.store.listUserOAuthClients(principal.userId, new Date().toISOString()),
        connections: this.deps.store.listUserOAuthConnections(principal.userId),
        profiles: this.deps.store.oauthProfiles.listProfiles(principal.userId),
        strictVisibility: this.deps.store.isStrictVisibilityEnabled(principal.userId),
        shellTools: this.deps.store.isShellToolsEnabled(principal.userId),
      },
      addNoStore(),
    );
  }

  private handleApiUsage(req: IncomingMessage, res: ServerResponse): void {
    const principal = this.getPrincipalFromSession(req);
    if (!principal) {
      jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
      return;
    }
    if (!this.auth.isUsageOwner(principal)) {
      jsonResponse(res, 403, { error: "Service owner access required" }, addNoStore());
      return;
    }
    jsonResponse(res, 200, this.deps.store.getServiceUsage(), addNoStore());
  }

  private handleApiUserUsage(req: IncomingMessage, res: ServerResponse): void {
    const principal = this.getPrincipalFromSession(req);
    if (!principal) {
      jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
      return;
    }
    jsonResponse(res, 200, this.deps.store.getUserUsage(principal.userId), addNoStore());
  }

  private handleApiDevices(req: IncomingMessage, res: ServerResponse): void {
    const principal = this.getPrincipalFromSession(req);
    if (!principal) {
      jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
      return;
    }
    jsonResponse(
      res,
      200,
      {
        devices: dashboardDevices(this.deps.store, this.deps.agentHandler, principal),
        strictVisibility: this.deps.store.isStrictVisibilityEnabled(principal.userId),
      },
      addNoStore(),
    );
  }

  private async handleApiEnrollDevice(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const principal = this.getPrincipalFromSession(req);
    if (!principal) {
      jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
      return;
    }
    const body = await readJson(req);
    const tokenResult = this.deps.createEnrollmentToken(principal, body);
    const serverUrl = this.deps.config.publicBaseUrl;
    const alias = typeof tokenResult.alias === "string" ? tokenResult.alias : "";
    const token = tokenResult.enrollment_token;
    if (typeof token !== "string" || !token) {
      throw safeError("INVALID_TOKEN", "Enrollment token was not generated", 500);
    }

    const commands = buildDashboardEnrollmentCommands(serverUrl, token, alias);

    jsonResponse(
      res,
      201,
      {
        ...tokenResult,
        commands,
      },
      addNoStore(),
    );
  }

  /** Resolve devices only through the authenticated tenant's ownership boundary. */
  private findOwnedDashboardDevice(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): { principal: RemotePrincipal; agent: RemoteAgentRecord } | undefined {
    const principal = this.getPrincipalFromSession(req);
    if (!principal) {
      jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
      return undefined;
    }
    const agentId = pathname.slice("/api/dashboard/devices/".length);
    const agent = this.deps.store.getAgent(agentId);
    if (agent?.userId !== principal.userId) {
      jsonResponse(res, 404, { error: "Device not found" }, addNoStore());
      return undefined;
    }
    return { principal, agent };
  }

  private async handleApiUpdateDevicePolicy(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const owned = this.findOwnedDashboardDevice(req, res, pathname);
    if (!owned) return;
    const body = await readJson(req);
    const updated = this.deps.updateAgentPolicy(
      owned.principal,
      owned.agent,
      dashboardPolicyInput(owned.agent, body),
    );
    jsonResponse(res, 200, { device: this.deps.agentHandler.describeAgent(updated) }, addNoStore());
  }

  /** Revoke access without deleting the inventory or the retained audit trail. */
  private handleApiRevokeDevice(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    const owned = this.findOwnedDashboardDevice(req, res, pathname);
    if (!owned) return;
    // Repeated revoke requests should not duplicate audit events.
    const revoked =
      owned.agent.status === "revoked"
        ? owned.agent
        : this.deps.revokeAgent(owned.principal, owned.agent);
    jsonResponse(res, 200, { device: this.deps.agentHandler.describeAgent(revoked) }, addNoStore());
  }

  private async handleApiRemoveDevice(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const owned = this.findOwnedDashboardDevice(req, res, pathname);
    if (!owned) return;
    // Revoke and disconnect before destroying the agent record or token hashes.
    const revoked =
      owned.agent.status === "revoked"
        ? owned.agent
        : this.deps.revokeAgent(owned.principal, owned.agent);
    if (!this.deps.store.removeRevokedAgent(owned.principal.userId, revoked.id)) {
      throw safeError("AGENT_NOT_FOUND", "Device not found", 404);
    }
    this.deps.audit({
      userId: owned.principal.userId,
      agentId: revoked.id,
      eventType: "agent_removed",
      severity: "warn",
      metadata: {},
    });
    jsonResponse(res, 200, { removed: true, agent_id: revoked.id }, addNoStore());
  }

  private handleApiAudit(req: IncomingMessage, res: ServerResponse): void {
    const principal = this.getPrincipalFromSession(req);
    if (!principal) {
      jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
      return;
    }
    const aliases = new Map(
      this.deps.store.listAgents(principal.userId).map((agent) => [agent.id, agent.alias]),
    );
    const clientNames = new Map(
      this.deps.store
        .listUserOAuthConnections(principal.userId)
        .map((connection) => [connection.id, connection.clientName]),
    );
    const events = this.deps.store.listAudit(principal.userId, undefined, 50).map((event) => {
      const connectionId = event.metadata.connection_id;
      return {
        ...event,
        agentAlias: event.agentId ? aliases.get(event.agentId) : undefined,
        clientName: typeof connectionId === "string" ? clientNames.get(connectionId) : undefined,
      };
    });
    jsonResponse(res, 200, { events }, addNoStore());
  }

  private handleApiClientConfigs(res: ServerResponse): void {
    const configs = createDashboardClientConfigs(
      this.deps.config.publicBaseUrl,
      this.deps.config.mcpResourceUrl,
    );
    jsonResponse(res, 200, configs, addNoStore());
  }

  private serveDashboardHtml(req: IncomingMessage, res: ServerResponse): void {
    const principal = this.getPrincipalFromSession(req);
    const user = principal ? this.deps.store.getUserById(principal.userId) : undefined;
    const initialUserJson = JSON.stringify(
      principal
        ? {
            id: principal.userId,
            displayName: user?.displayName ?? principal.displayName ?? principal.githubLogin,
            email: user?.email ?? principal.email,
            provider: user?.provider ?? principal.provider ?? "github",
            accountLabel: user
              ? hostedAccountConfirmLabel(user)
              : (principal.email ?? principal.displayName ?? principal.githubLogin),
            serviceOwner: this.auth.isUsageOwner(principal),
            userUsage: this.deps.store.getUserUsage(principal.userId),
          }
        : null,
    );

    // Base64 keeps untrusted user fields out of executable JavaScript syntax.
    const initialUserBase64 = Buffer.from(initialUserJson, "utf8").toString("base64");
    const mcpUrlJson = JSON.stringify(this.deps.config.mcpResourceUrl).replaceAll(
      "<",
      String.raw`\u003c`,
    );
    const publicUrlJson = JSON.stringify(this.deps.config.publicBaseUrl).replaceAll(
      "<",
      String.raw`\u003c`,
    );

    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      // The signed-in dashboard sends a one-time enrollment token only to
      // its local 127.0.0.1 listener on an ephemeral port. Restrict this
      // exception to loopback IPv4 (not arbitrary LAN/HTTP origins).
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'self'",
      "X-Content-Type-Options": "nosniff",
    });

    res.end(
      renderDashboardHtml(
        initialUserBase64,
        mcpUrlJson,
        publicUrlJson,
        JSON.stringify({
          github: Boolean(this.deps.config.githubClientId && this.deps.config.githubClientSecret),
          google: Boolean(this.deps.config.googleClientId && this.deps.config.googleClientSecret),
        }),
      ),
    );
  }
}
