import type { IncomingMessage, ServerResponse } from "node:http";
import { escape as escapeHtml } from "html-escaper";
import { URL } from "node:url";
import { hashSecret, id, nowIso, randomToken } from "./crypto.js";
import { asString, readJsonOrForm, redirect, safeError, scopeList } from "./http-util.js";
import type { RemoteStore } from "./store.js";
import type { ReviewerSessionHandler } from "./reviewer-session.js";
import type {
  AuditEvent,
  GitHubUser,
  GoogleUser,
  OAuthAuthorizationCode,
  RemoteConfig,
} from "./types.js";
import { DEFAULT_INSPECTION_SCOPES, REVIEWER_DEMO_USER_ID } from "./types.js";
import { continueBrowserNavigation } from "./oauth-browser-navigation.js";
import {
  renderClientIdentityAsHtml,
  renderConsentProviderButtonsAsHtml,
} from "./oauth-authorization-consent-ui.js";
import { OAuthClientValidator } from "./oauth-client-validator.js";
import { ClientMetadataResolver, type MetadataFetcher } from "./oauth-client-metadata.js";
import {
  readOnlyConsentScope,
  reviewerConsentScope,
  resolveConsentDevices,
  resolveConsentScope,
  type OAuthDeviceSelection,
} from "./oauth-consent-scopes.js";
import {
  matchingConfirmToken,
  parsePostLoginDeviceSelection,
  renderConsentDeviceOptions,
  renderPostLoginDeviceSelectionPage,
} from "./oauth-post-login-consent.js";
import type { OAuthDeviceConnectionSelection } from "./store-oauth-device-grants.js";

/** Pending OAuth authorization transaction. */
export interface PendingAuthorize {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  state: string;
  expiresAt: number;
  approved?: boolean;
  /** Explicit choice, bound to the browser login transaction. */
  deviceSelection?: OAuthDeviceSelection;
  /** Bound post-login owner awaiting explicit per-device/profile confirmation. */
  authenticatedUserId?: string;
  confirmToken?: string;
  confirmedSelection?: OAuthDeviceConnectionSelection;
  replaceConnectionId?: string;
}

type AuthorizationIdentity = {
  testGitHubUser: () => GitHubUser | undefined;
  testGoogleUser: () => GoogleUser | undefined;
  fetchGitHubUser: (code: string) => Promise<GitHubUser>;
  fetchGoogleUser: (code: string) => Promise<GoogleUser>;
  upsertGitHubUser: (user: GitHubUser) => { id: string };
  upsertGoogleUser: (user: GoogleUser) => { id: string };
};

export class OAuthAuthorizationFlow {
  private readonly clientValidator: OAuthClientValidator;
  private readonly clientMetadata: ClientMetadataResolver;

  constructor(
    private readonly config: RemoteConfig,
    private readonly store: RemoteStore,
    private readonly authorizeTransactions: Map<string, PendingAuthorize>,
    private readonly reviewerSessions: ReviewerSessionHandler,
    private readonly identity: AuthorizationIdentity,
    audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void,
    metadataFetcher?: MetadataFetcher,
  ) {
    this.clientValidator = new OAuthClientValidator(config, store, audit);
    this.clientMetadata = new ClientMetadataResolver(store, audit, metadataFetcher);
  }

  private isReviewerEnabled(): boolean {
    return this.reviewerSessions.isEnabled();
  }

  private transactionCookie(value: string): string {
    const secure = this.config.publicBaseUrl.startsWith("https://") ? "; Secure" : "";
    return `ssh_mcp_oauth_tx=${value}; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=300${secure}`;
  }

  private matchingBrowser(req: IncomingMessage, transactionId: string): boolean {
    return (req.headers.cookie ?? "")
      .split(";")
      .some((part) => part.trim() === `ssh_mcp_oauth_tx=${transactionId}`);
  }

  /** GET /oauth/authorize */
  async handleAuthorize(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/oauth/authorize", this.config.publicBaseUrl);
    const clientId = url.searchParams.get("client_id") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const responseType = url.searchParams.get("response_type") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const resource = url.searchParams.get("resource") ?? this.config.mcpResourceUrl;
    const requestedScopes = url.searchParams.get("scope")?.trim() ?? "";
    const scope =
      requestedScopes.length > 0 ? requestedScopes : DEFAULT_INSPECTION_SCOPES.join(" ");

    // An https client_id names a Client ID Metadata Document (CIMD).
    await this.clientMetadata.ensureClient(clientId);
    this.clientValidator.validateAuthorizeParams(
      clientId,
      redirectUri,
      responseType,
      codeChallenge,
      codeChallengeMethod,
      resource,
      scope,
    );

    const reviewerUserId = this.reviewerSessions.getUserId(req);
    const reviewerSession = reviewerUserId === REVIEWER_DEMO_USER_ID;
    const pending: PendingAuthorize = {
      clientId,
      redirectUri,
      codeChallenge,
      resource,
      scope,
      state,
      expiresAt: Date.now() + this.config.authCodeTtlSeconds * 1000,
    };
    if (reviewerSession) {
      const reviewerScope = reviewerConsentScope(scope);
      if (!reviewerScope) {
        throw safeError(
          "INVALID_SCOPE",
          "Reviewer sandbox only supports read-only inspection scopes",
          403,
        );
      }
      pending.scope = reviewerScope;
    }

    if (this.maybeAuthorizeTestIdentity(pending, res, redirectUri, state)) return;
    this.renderAuthorizeConsent(res, url, pending, reviewerSession, scope, redirectUri);
  }

  private maybeAuthorizeTestIdentity(
    pending: PendingAuthorize,
    res: ServerResponse,
    redirectUri: string,
    state: string,
  ): boolean {
    const testUser = this.identity.testGitHubUser();
    if (testUser) {
      const user = this.identity.upsertGitHubUser(testUser);
      const code = this.issueAuthorizationCode(pending, user.id);
      const destination = new URL(redirectUri);
      destination.searchParams.set("code", code);
      destination.searchParams.set("iss", this.config.publicBaseUrl);
      if (state) {
        destination.searchParams.set("state", state);
      }
      redirect(res, destination.toString());
      return true;
    }

    const testGoogle = this.identity.testGoogleUser();
    if (testGoogle) {
      const user = this.identity.upsertGoogleUser(testGoogle);
      const code = this.issueAuthorizationCode(pending, user.id);
      const destination = new URL(redirectUri);
      destination.searchParams.set("code", code);
      destination.searchParams.set("iss", this.config.publicBaseUrl);
      if (state) {
        destination.searchParams.set("state", state);
      }
      redirect(res, destination.toString());
      return true;
    }

    return false;
  }

  /** Shell scopes alone do not enable command tools; say so before the user grants them. */
  private shellScopeNote(scope: string): string {
    const scopes = scopeList(scope);
    if (!scopes.includes("shell:exec") && !scopes.includes("sudo:exec")) return "";
    return '<small class="shell-note">Shell commands stay off until you turn on <strong>Shell commands for AI</strong> under Connected AI Apps in your workspace.</small>';
  }

  private consentDevices(): string {
    return renderConsentDeviceOptions();
  }

  private consentPermissions(
    reviewerSession: boolean,
    pendingScope: string,
    readOnlyScope: string | undefined,
    scope: string,
  ): string {
    if (reviewerSession) {
      return [
        '<p><span class="badge">Review sandbox — synthetic data only</span></p>',
        "<p>Only sample devices and synthetic system status are available. Real devices and actions are inaccessible.</p>",
        '<p><span class="scope-preview">',
        escapeHtml(pendingScope),
        "</span></p>",
        '<input type="hidden" name="grant_mode" value="read_only">',
      ].join("");
    }
    if (readOnlyScope && scopeList(readOnlyScope).length < scopeList(scope).length) {
      return [
        this.consentDevices(),
        '<fieldset class="permission-options"><legend>Choose access level</legend>',
        '<label class="permission-option"><input type="radio" name="grant_mode" value="read_only" checked>',
        '<span class="permission-copy"><strong>Read-only inspection (recommended)</strong>',
        "<small>Inspect devices and system status, and read logs or files when requested. No file changes, commands, desktop control, or administrator access.</small>",
        '<small class="scope-preview">',
        escapeHtml(readOnlyScope),
        "</small></span></label>",
        '<label class="permission-option"><input type="radio" name="grant_mode" value="requested">',
        '<span class="permission-copy"><strong>Full access (all requested permissions)</strong>',
        "<small>Includes sensitive actions such as file changes and command execution when requested by the client and allowed by the device profile. Grant only if you trust it.</small>",
        this.shellScopeNote(scope),
        '<small class="scope-preview">',
        escapeHtml(scope),
        "</small></span></label></fieldset>",
      ].join("");
    }
    if (readOnlyScope) {
      return [
        this.consentDevices(),
        '<p>Read-only access</p><p><span class="badge">',
        escapeHtml(readOnlyScope),
        "</span></p>",
        '<input type="hidden" name="grant_mode" value="read_only">',
      ].join("");
    }
    return [
      this.consentDevices(),
      '<fieldset class="permission-options"><legend>Choose access level</legend>',
      "<p>This app did not request any standard read-only permissions. To continue, explicitly approve the requested permissions, or leave without connecting.</p>",
      '<label class="permission-option"><input type="checkbox" name="grant_mode" value="requested" required>',
      '<span class="permission-copy"><strong>Approve requested elevated permissions</strong>',
      "<small>These permissions are not read-only. Device and account policies still apply.</small>",
      this.shellScopeNote(scope),
      '<small class="scope-preview">',
      escapeHtml(scope),
      "</small></span></label></fieldset>",
    ].join("");
  }

  private renderAuthorizeConsent(
    res: ServerResponse,
    url: URL,
    pending: PendingAuthorize,
    reviewerSession: boolean,
    scope: string,
    redirectUri: string,
  ): void {
    const hasGitHub = Boolean(this.config.githubClientId && this.config.githubClientSecret);
    const hasGoogle = Boolean(this.config.googleClientId && this.config.googleClientSecret);

    if (!hasGitHub && !hasGoogle && !reviewerSession && !this.isReviewerEnabled()) {
      throw safeError(
        "FORBIDDEN",
        "Neither GitHub nor Google OAuth nor reviewer access is configured",
        503,
      );
    }

    const transactionId = id("code");
    this.authorizeTransactions.set(transactionId, pending);
    const redirectHost = new URL(redirectUri).hostname;
    const hostname = escapeHtml(redirectHost);
    const identityAsHtml = renderClientIdentityAsHtml(pending.clientId, redirectHost, this.store);
    const readOnlyScope = reviewerSession ? pending.scope : readOnlyConsentScope(scope);
    const permissions = this.consentPermissions(
      reviewerSession,
      pending.scope,
      readOnlyScope,
      scope,
    );
    // Chromium also checks form-action on the redirect after POST /oauth/approve.
    // Permit only the configured identity providers, not arbitrary OAuth clients.
    const formActions = [
      "'self'",
      ...(!reviewerSession && hasGoogle ? ["https://accounts.google.com"] : []),
      ...(!reviewerSession && hasGitHub ? ["https://github.com"] : []),
    ].join(" ");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formActions}; frame-ancestors 'none'; base-uri 'none'`,
      "X-Content-Type-Options": "nosniff",
      "Set-Cookie": this.transactionCookie(transactionId),
    });

    const buttonsAsHtml = renderConsentProviderButtonsAsHtml(
      url,
      reviewerSession,
      hasGoogle,
      hasGitHub,
      this.isReviewerEnabled(),
      this.config.publicBaseUrl,
    );

    res.end(
      [
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Authorize ssh-mcp-pro</title>',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<style>body{background:#0d1117;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;}',
        ".card{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:32px;max-width:440px;width:100%;box-shadow:0 10px 30px rgba(0,0,0,0.5);text-align:center;}",
        "h1{font-size:22px;margin:0 0 12px;color:#f0f6fc;}p{font-size:14px;color:#8b949e;line-height:1.5;margin:0 0 24px;}",
        ".badge{background:#21262d;border:1px solid #30363d;border-radius:6px;padding:4px 8px;font-family:monospace;font-size:12px;color:#58a6ff;}",
        ".permission-options{border:0;padding:0;margin:0 0 18px;text-align:left;min-width:0;}.permission-options legend{font-size:14px;font-weight:600;color:#f0f6fc;margin-bottom:10px;}.permission-option{display:flex;align-items:flex-start;gap:10px;padding:12px;border:1px solid #30363d;border-radius:8px;margin-bottom:10px;cursor:pointer;}.permission-option:focus-within{border-color:#58a6ff;}.permission-option input{accent-color:#58a6ff;margin-top:3px;}.permission-copy{display:flex;flex-direction:column;gap:5px;min-width:0;color:#e6edf3;font-size:14px;}.permission-copy small{color:#a8b4c2;font-size:12px;line-height:1.5;overflow-wrap:anywhere;}.permission-copy .scope-preview{color:#79c0ff;font-family:monospace;}.shell-note{display:block;color:#f3d48b !important;}.shell-note strong{color:#f3d48b;}.shell-note-block{margin:-12px 0 20px;}.client-identity{margin:-12px 0 16px;color:#c9d1d9;}.permission-option.is-disabled{cursor:not-allowed;opacity:.6;}.local-warning{margin:-8px 0 18px;padding:10px 12px;border:1px solid #6b5320;border-radius:8px;background:#2a2213;color:#f3d48b;font-size:13px;}",
        "</style></head><body>",
        '<div class="card">',
        '<div style="margin-bottom:16px;"><span style="font-size:32px;">🔐</span></div>',
        "<h1>Authorize ssh-mcp-pro</h1>",
        '<p>Allow client at <strong style="color:#f0f6fc;">',
        hostname,
        "</strong> to access your account:</p>",
        identityAsHtml,
        '<form method="post" action="/oauth/approve"><input type="hidden" name="transaction" value="',
        escapeHtml(transactionId),
        '">',
        permissions,
        buttonsAsHtml,
        "</form>",
        '<div style="font-size:12px;color:#484f58;margin-top:20px;">Zero-Trust SSH Model Context Protocol Gateway</div>',
        "</div></body></html>",
      ].join(""),
    );
  }

  /** Explicit browser approval binds this client to the current login transaction. */
  async handleApprove(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = await readJsonOrForm(req);
    const transactionId = form.transaction ?? "";
    const provider = asString(form.provider) ?? "github";
    const pending = this.authorizeTransactions.get(transactionId);
    if (!pending || pending.expiresAt < Date.now() || !this.matchingBrowser(req, transactionId)) {
      throw safeError("INVALID_TOKEN", "OAuth transaction is missing or expired", 403);
    }
    if (pending.approved) {
      throw safeError("INVALID_TOKEN", "OAuth transaction is already approved", 403);
    }
    if (provider === "reviewer_demo") {
      this.approveReviewerConsent(req, res, pending, transactionId);
      return;
    }
    const approvedScope = resolveConsentScope(pending.scope, form.grant_mode);
    const deviceSelection = resolveConsentDevices(form.device_access);

    if (provider === "google") {
      if (!this.config.googleClientId || !this.config.googleClientSecret) {
        throw safeError("FORBIDDEN", "Google OAuth is not configured", 503);
      }
      pending.scope = approvedScope;
      pending.deviceSelection = deviceSelection;
      pending.approved = true;
      const googleUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      googleUrl.searchParams.set("client_id", this.config.googleClientId);
      googleUrl.searchParams.set("redirect_uri", this.config.googleCallbackUrl);
      googleUrl.searchParams.set("response_type", "code");
      googleUrl.searchParams.set("scope", "openid email profile");
      googleUrl.searchParams.set("state", transactionId);
      continueBrowserNavigation(res, googleUrl, "Google");
      return;
    }

    if (!this.config.githubClientId || !this.config.githubClientSecret) {
      throw safeError("FORBIDDEN", "GitHub OAuth is not configured", 503);
    }
    pending.scope = approvedScope;
    pending.deviceSelection = deviceSelection;
    pending.approved = true;
    const githubUrl = new URL("https://github.com/login/oauth/authorize");
    githubUrl.searchParams.set("client_id", this.config.githubClientId);
    githubUrl.searchParams.set("redirect_uri", this.config.githubCallbackUrl);
    githubUrl.searchParams.set("scope", "read:user");
    githubUrl.searchParams.set("state", transactionId);
    continueBrowserNavigation(res, githubUrl, "GitHub");
  }

  private approveReviewerConsent(
    req: IncomingMessage,
    res: ServerResponse,
    pending: PendingAuthorize,
    transactionId: string,
  ): void {
    const userId = this.reviewerSessions.getUserId(req);
    if (
      userId !== REVIEWER_DEMO_USER_ID ||
      req.headers.origin !== new URL(this.config.publicBaseUrl).origin
    ) {
      throw safeError("FORBIDDEN", "Reviewer session is missing or expired", 403);
    }
    const reviewerScope = reviewerConsentScope(pending.scope);
    if (!reviewerScope) {
      throw safeError(
        "INVALID_SCOPE",
        "Reviewer sandbox only supports read-only inspection scopes",
        403,
      );
    }
    pending.scope = reviewerScope;
    pending.approved = true;
    this.completeOAuthCallback(res, pending, userId);
    this.authorizeTransactions.delete(transactionId);
  }

  /** Consume one-use OAuth transaction and preserve the associated PKCE request. */
  private consumeOAuthCallback(
    req: IncomingMessage,
    provider: "github" | "google",
  ): {
    code: string;
    state: string;
    pending: PendingAuthorize;
  } {
    const url = new URL(req.url ?? `/oauth/callback/${provider}`, this.config.publicBaseUrl);
    const code = url.searchParams.get("code") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const pending = this.authorizeTransactions.get(state);
    this.authorizeTransactions.delete(state);
    if (
      !code ||
      !pending?.approved ||
      pending.authenticatedUserId !== undefined ||
      pending.expiresAt < Date.now() ||
      !this.matchingBrowser(req, state)
    ) {
      throw safeError("INVALID_TOKEN", "OAuth transaction is missing or expired");
    }
    return { code, state, pending };
  }

  private finishAuthenticatedCallback(
    res: ServerResponse,
    state: string,
    pending: PendingAuthorize,
    userId: string,
  ): void {
    const reconnectCandidates = this.store.listReconnectCandidates(
      userId,
      pending.clientId,
      pending.redirectUri,
    );
    if (pending.deviceSelection === "select" || reconnectCandidates.length > 0) {
      const confirmToken = randomToken(24);
      pending.authenticatedUserId = userId;
      pending.confirmToken = confirmToken;
      this.authorizeTransactions.set(state, pending);
      const client = this.store.getClient(pending.clientId);
      const redirectHost = new URL(pending.redirectUri).hostname;
      const clientName = client ? client.clientName.trim() : "";
      renderPostLoginDeviceSelectionPage(res, {
        transactionId: state,
        confirmToken,
        clientLabel: clientName.length > 0 ? clientName : redirectHost,
        redirectHost,
        devices: this.store.listAgents(userId),
        profiles: this.store.oauthProfiles.listProfiles(userId),
        reconnectCandidates,
      });
      return;
    }
    this.completeOAuthCallback(res, pending, userId);
  }

  /** POST /oauth/confirm-devices */
  async handleConfirmDevices(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = await parsePostLoginDeviceSelection(req);
    const pending = this.authorizeTransactions.get(parsed.transactionId);
    if (
      !pending?.approved ||
      !pending.authenticatedUserId ||
      pending.expiresAt < Date.now() ||
      !this.matchingBrowser(req, parsed.transactionId) ||
      !matchingConfirmToken(pending.confirmToken, parsed.confirmToken)
    ) {
      throw safeError("INVALID_TOKEN", "OAuth device confirmation is missing or expired", 403);
    }
    this.authorizeTransactions.delete(parsed.transactionId);
    pending.confirmedSelection = parsed.selection;
    if (parsed.replaceConnectionId !== undefined) {
      const candidates = this.store.listReconnectCandidates(
        pending.authenticatedUserId,
        pending.clientId,
        pending.redirectUri,
      );
      if (!candidates.some((candidate) => candidate.id === parsed.replaceConnectionId)) {
        throw safeError("FORBIDDEN", "Selected connection is unavailable", 400);
      }
      pending.replaceConnectionId = parsed.replaceConnectionId;
    }
    try {
      this.completeOAuthCallback(res, pending, pending.authenticatedUserId);
    } catch {
      throw safeError("FORBIDDEN", "Selected device or profile is invalid", 400);
    }
  }

  private completeOAuthCallback(
    res: ServerResponse,
    pending: PendingAuthorize,
    userId: string,
  ): void {
    const authCode = this.issueAuthorizationCode(pending, userId);
    const destination = new URL(pending.redirectUri);
    destination.searchParams.set("code", authCode);
    destination.searchParams.set("iss", this.config.publicBaseUrl);
    if (pending.state) destination.searchParams.set("state", pending.state);
    res.setHeader("Set-Cookie", this.transactionCookie("").replace("Max-Age=300", "Max-Age=0"));
    continueBrowserNavigation(res, destination, "MCP client");
  }

  /** GET /oauth/callback/github */
  async handleGitHubCallback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { code, state, pending } = this.consumeOAuthCallback(req, "github");
    const user = this.identity.upsertGitHubUser(await this.identity.fetchGitHubUser(code));
    this.finishAuthenticatedCallback(res, state, pending, user.id);
  }

  /** GET /oauth/callback/google */
  async handleGoogleCallback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { code, state, pending } = this.consumeOAuthCallback(req, "google");
    const user = this.identity.upsertGoogleUser(await this.identity.fetchGoogleUser(code));
    this.finishAuthenticatedCallback(res, state, pending, user.id);
  }

  private issueAuthorizationCode(pending: PendingAuthorize, userId: string): string {
    const code = randomToken(32);
    const now = nowIso();
    const initialSelection: OAuthDeviceConnectionSelection =
      pending.confirmedSelection ??
      (pending.deviceSelection === "current" ? "current" : pending.deviceSelection === "all");
    const selection: OAuthDeviceConnectionSelection =
      initialSelection === "current"
        ? {
            deviceIds: this.store
              .listAgents(userId)
              .filter((agent) => agent.status !== "revoked")
              .map((agent) => agent.id),
          }
        : initialSelection;
    // Validate the owner's selection now; validate again inside redemption.
    if (typeof selection === "object" && "deviceIds" in selection) {
      const owned = new Set(
        this.store
          .listAgents(userId)
          .filter((agent) => agent.status !== "revoked")
          .map((agent) => agent.id),
      );
      if (selection.deviceIds.some((device) => !owned.has(device)))
        throw new Error("Invalid device selection");
    }
    if (typeof selection === "object" && "profileId" in selection) {
      const profileId = selection.profileId;
      if (
        !this.store.oauthProfiles.listProfiles(userId).some((profile) => profile.id === profileId)
      ) {
        throw new Error("Invalid shared profile");
      }
    }
    const record: OAuthAuthorizationCode = {
      id: id("code"),
      codeHash: hashSecret(code),
      clientId: pending.clientId,
      userId,
      connectionId: id("con"),
      connectionIntent: pending.replaceConnectionId
        ? { replaceConnectionId: pending.replaceConnectionId }
        : { selection },
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      codeChallengeMethod: "S256",
      resource: pending.resource,
      scope: scopeList(pending.scope).join(" "),
      expiresAt: new Date(Date.now() + this.config.authCodeTtlSeconds * 1000).toISOString(),
      createdAt: now,
    };
    this.store.insertAuthorizationCode(record);
    return code;
  }
}
