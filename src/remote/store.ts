import { insertAction, updateAction } from "./store-actions.js";
import { pruneHistory, pruneUnusedOAuthClients } from "./store-retention.js";
import { insertAudit, listAudit } from "./store-audit.js";
import { BrowserProfiles } from "./store-browser-profiles.js";
import { createRequire } from "node:module";
import { migrateRemoteStoreSchema } from "./store-schema.js";
import { prepareRemoteStoreFile } from "./store-file-permissions.js";
import { RemoteAccountStore } from "./store-accounts.js";
import { RemoteAdminStore } from "./store-admin.js";
import { RemoteSignInMethodStore } from "./store-sign-in-methods.js";
import { SetupCounts, type SetupSummary } from "./setup-counts.js";
import { agentFromRow } from "./store-agent-row.js";
import {
  RemoteOAuthStore,
  type OAuthConnectionSummary,
  type OAuthClientSummary,
} from "./store-oauth.js";
import type { OAuthDeviceConnectionSelection } from "./store-oauth-device-grants.js";
import { RemoteOAuthProfileStore } from "./store-oauth-profiles.js";
import { rowString, optionalRowString, tokenUseConflict } from "./store-row-values.js";
import {
  type ActionRecord,
  type AgentEnrollmentTokenRecord,
  type AuditEvent,
  type GitHubUser,
  type GoogleUser,
  type OAuthAuthorizationCode,
  type OAuthRefreshTokenRecord,
  type OAuthSignInTarget,
  type OAuthClient,
  type RemoteAgentRecord,
} from "./types.js";

type SqlValue = string | number | null;
type DatabaseSyncConstructor = typeof import("node:sqlite").DatabaseSync;
type NodeSqliteModule = { DatabaseSync: unknown };

type RemoteStoreOptions = {
  loadSqlite?: () => NodeSqliteModule;
};

const require = createRequire(import.meta.url);

function loadNodeSqlite(): NodeSqliteModule {
  return require("node:sqlite") as NodeSqliteModule;
}

function resolveDatabaseSync(
  loadSqlite: () => NodeSqliteModule = loadNodeSqlite,
): DatabaseSyncConstructor {
  try {
    const { DatabaseSync } = loadSqlite();
    if (typeof DatabaseSync !== "function") {
      throw new TypeError("DatabaseSync is not a constructor");
    }
    return DatabaseSync as DatabaseSyncConstructor;
  } catch (error) {
    throw new Error(
      `node:sqlite is not available in this Node.js build (${process.version}). ` +
        "This feature requires Node.js >=24.24.0. " +
        "See ARCHITECTURE.md for the better-sqlite3 fallback path.",
      { cause: error },
    );
  }
}

function dbPathFromUrl(databaseUrl: string): string {
  if (databaseUrl === ":memory:" || databaseUrl === "file::memory:") {
    return ":memory:";
  }
  if (databaseUrl.startsWith("file:")) {
    return databaseUrl.slice("file:".length);
  }
  return databaseUrl;
}

export class RemoteStore {
  private readonly db: InstanceType<DatabaseSyncConstructor>;
  private readonly accounts: RemoteAccountStore;
  private readonly oauth: RemoteOAuthStore;
  readonly browserProfiles: BrowserProfiles;
  readonly oauthProfiles: RemoteOAuthProfileStore;
  readonly admin: RemoteAdminStore;
  readonly signInMethods: RemoteSignInMethodStore;
  readonly setupCounts: SetupCounts;

  constructor(databaseUrl: string, options: RemoteStoreOptions = {}) {
    const filePath = dbPathFromUrl(databaseUrl);
    const DatabaseSync = resolveDatabaseSync(options.loadSqlite);
    if (filePath !== ":memory:") prepareRemoteStoreFile(filePath);
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA foreign_keys = ON");
    // Overwrite deleted rows so expired commands and results leave the database file.
    this.db.exec("PRAGMA secure_delete = ON");
    migrateRemoteStoreSchema(this.db);
    this.browserProfiles = new BrowserProfiles(this.db);
    this.accounts = new RemoteAccountStore(this.db);
    this.oauth = new RemoteOAuthStore(this.db);
    this.oauthProfiles = new RemoteOAuthProfileStore(this.db);
    this.admin = new RemoteAdminStore(this.db);
    this.signInMethods = new RemoteSignInMethodStore(this.db);
    this.setupCounts = new SetupCounts(this.db);
  }

  /** True when a service owner has blocked this account. */
  isUserSuspended(userId: string): boolean {
    return this.admin.isUserSuspended(userId);
  }

  close(): void {
    this.db.close();
  }

  /** Read-only, bounded usage aggregates for explicitly configured service owners. */
  getServiceUsage(): {
    registeredUsers: number;
    registeredAgents: number;
    totalActions: number;
    actionsLast7Days: number;
    actionsLast30Days: number;
    completedActions: number;
    failedActions: number;
    accounts: Array<{
      provider: string;
      label: string;
      agents: number;
      actions: number;
      lastActionAt: string | null;
    }>;
    setup: SetupSummary;
  } {
    return { ...this.accounts.getServiceUsage(), setup: this.setupCounts.summary() };
  }

  /** Bounded, per-user usage summary for dashboard usage reporting. */
  getUserUsage(userId: string): {
    callsThisMonth: number;
    limit: number;
    dailyAverage: number;
    daysElapsed: number;
    daysRemaining: number;
    percentUsed: number;
    resetDate: string;
    callsOverTime: Array<{ month: string; count: number }>;
  } {
    return this.accounts.getUserUsage(userId);
  }

  pruneHistory(historyBefore: string): void {
    pruneHistory(this.db, historyBefore);
  }

  pruneUnusedOAuthClients(createdBefore: string, signingIn: ReadonlySet<string>): void {
    pruneUnusedOAuthClients(this.db, createdBefore, signingIn);
  }

  /**
   * Reclaim expired credentials and unclaimed device placeholders. Real
   * devices and accounts are preserved; history has its own retention periods.
   */
  pruneExpiredTransientRecords(now: string): void {
    // Remove only placeholders that have never enrolled and have no usable
    // token. Do this before pruning expired tokens, preserving their expiry
    // distinction and making an abandoned alias available for retry.
    this.db
      .prepare(
        `DELETE FROM agents
         WHERE status = 'pending'
           AND public_key IS NULL AND last_seen_at IS NULL
           AND created_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM agent_enrollment_tokens AS t
             WHERE t.agent_id = agents.id AND t.expires_at > ?
           )`,
      )
      .run(now, now);
    this.db.prepare("DELETE FROM dashboard_sessions WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM oauth_authorization_codes WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM oauth_refresh_tokens WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM agent_enrollment_tokens WHERE expires_at <= ?").run(now);
  }

  createDashboardSession(
    tokenHash: string,
    userId: string,
    expiresAt: string,
    createdAt: string,
  ): void {
    this.accounts.createDashboardSession(tokenHash, userId, expiresAt, createdAt);
  }

  getDashboardSession(tokenHash: string, now: string): { userId: string } | undefined {
    return this.accounts.getDashboardSession(tokenHash, now);
  }

  deleteDashboardSession(tokenHash: string): void {
    this.accounts.deleteDashboardSession(tokenHash);
  }

  upsertUser(user: GitHubUser & { internalId: string; now: string }): void {
    this.accounts.upsertUser(user);
  }

  upsertReviewerUser(now: string): void {
    this.accounts.upsertReviewerUser(now);
  }

  upsertGoogleUser(user: GoogleUser & { internalId: string; now: string }): void {
    this.accounts.upsertGoogleUser(user);
  }

  getUserByGitHubId(githubId: string):
    | {
        id: string;
        githubId: string;
        githubLogin: string;
        email?: string | undefined;
        displayName?: string | undefined;
      }
    | undefined {
    return this.accounts.getUserByGitHubId(githubId);
  }

  getUserByGoogleId(
    googleId: string,
  ): { id: string; googleId: string; email?: string | undefined; displayName: string } | undefined {
    return this.accounts.getUserByGoogleId(googleId);
  }

  getUserById(id: string):
    | {
        id: string;
        githubId?: string | undefined;
        githubLogin?: string | undefined;
        googleId?: string | undefined;
        email?: string | undefined;
        displayName: string;
        provider: "github" | "google" | "demo";
      }
    | undefined {
    return this.accounts.getUserById(id);
  }

  isShellToolsEnabled(userId: string): boolean {
    return this.accounts.isShellToolsEnabled(userId);
  }

  setShellToolsEnabled(userId: string, enabled: boolean, now: string): boolean {
    return this.accounts.setShellToolsEnabled(userId, enabled, now);
  }

  insertClient(client: OAuthClient): void {
    this.oauth.insertClient(client);
  }

  getClient(clientId: string): OAuthClient | undefined {
    return this.oauth.getClient(clientId);
  }

  updateClientRedirectUris(clientId: string, redirectUris: string[]): void {
    this.oauth.updateClientRedirectUris(clientId, redirectUris);
  }

  /** Authorization identity is connection-specific, not the shared OAuth registration. */
  createOAuthConnection(
    userId: string,
    clientId: string,
    now: string,
    selection: OAuthDeviceConnectionSelection = false,
  ): string {
    return this.oauth.createOAuthConnection(userId, clientId, now, selection);
  }

  getOAuthConnection(
    userId: string,
    connectionId: string,
  ): { id: string; clientId: string; status: string } | undefined {
    return this.oauth.getOAuthConnection(userId, connectionId);
  }

  isStrictVisibilityEnabled(userId: string): boolean {
    return this.oauth.isStrictVisibilityEnabled(userId);
  }

  listGrantedDevices(userId: string, connectionId: string): string[] {
    return this.oauth.listGrantedDevices(userId, connectionId);
  }

  isDeviceGranted(userId: string, connectionId: string, agentId: string): boolean {
    return this.oauth.isDeviceGranted(userId, connectionId, agentId);
  }

  getDeviceGrantRevision(
    userId: string,
    connectionId: string,
    agentId: string,
  ): number | undefined {
    return this.oauth.getDeviceGrantRevision(userId, connectionId, agentId);
  }

  /** Atomic account-owned update; "all" includes future devices. Ends unbound legacy tokens. */
  setOAuthConnectionDevices(
    userId: string,
    connectionId: string,
    agentIds: string[] | "all",
    now: string,
  ): void {
    this.oauth.setOAuthConnectionDevices(userId, connectionId, agentIds, now);
  }

  setOAuthProviderDevices(
    userId: string,
    provider: import("./oauth-provider-group.js").OAuthProviderGroup,
    connectionIds: string[],
    agentIds: string[] | "all",
    now: string,
  ): void {
    this.oauth.setOAuthProviderDevices(userId, provider, connectionIds, agentIds, now);
  }

  revokeOAuthConnection(userId: string, connectionId: string, now: string): boolean {
    return this.oauth.revokeOAuthConnection(userId, connectionId, now);
  }

  removeRevokedOAuthConnection(userId: string, connectionId: string): boolean {
    return this.oauth.removeRevokedOAuthConnection(userId, connectionId);
  }

  listUserOAuthConnections(userId: string): OAuthConnectionSummary[] {
    return this.oauth.listUserOAuthConnections(userId);
  }

  /** List only OAuth clients granted by this specific dashboard account. */
  listUserOAuthClients(userId: string, now: string): OAuthClientSummary[] {
    return this.oauth.listUserOAuthClients(userId, now);
  }

  /** Account-scoped disconnection: retain global DCR records and other users' grants. */
  revokeUserOAuthClientGrants(userId: string, clientId: string, now: string): number | undefined {
    return this.oauth.revokeUserOAuthClientGrants(userId, clientId, now);
  }

  removeUserOAuthClientHistory(
    userId: string,
    clientId: string,
    now: string,
  ): "removed" | "active" | "missing" {
    return this.oauth.removeUserOAuthClientHistory(userId, clientId, now);
  }

  countOAuthClients(): number {
    return this.oauth.countOAuthClients();
  }

  createRefreshToken(token: OAuthRefreshTokenRecord): void {
    this.oauth.createRefreshToken(token);
  }

  getRefreshTokenByHash(tokenHash: string): OAuthRefreshTokenRecord | undefined {
    return this.oauth.getRefreshTokenByHash(tokenHash);
  }

  /** Atomically consume and rotate. Replaying a consumed token revokes the family. */
  rotateRefreshToken(
    oldHash: string,
    clientId: string,
    successor: OAuthRefreshTokenRecord,
    now: string,
  ): boolean {
    return this.oauth.rotateRefreshToken(oldHash, clientId, successor, now);
  }

  /** Revoke all descendants of a credential without leaking whether it was valid. */
  revokeRefreshFamily(tokenHash: string, clientId: string, now: string): void {
    this.oauth.revokeRefreshFamily(tokenHash, clientId, now);
  }

  insertAuthorizationCode(code: OAuthAuthorizationCode): void {
    this.oauth.insertAuthorizationCode(code);
  }

  getAuthorizationCodeByHash(codeHash: string): OAuthAuthorizationCode | undefined {
    return this.oauth.getAuthorizationCodeByHash(codeHash);
  }

  listReconnectCandidates(userId: string, target: OAuthSignInTarget): OAuthConnectionSummary[] {
    return this.oauth.listReconnectCandidates(userId, target);
  }

  redeemAuthorizationCode(codeHash: string, now: string, refresh?: OAuthRefreshTokenRecord): void {
    this.oauth.redeemAuthorizationCode(codeHash, now, refresh);
  }

  markAuthorizationCodeUsed(codeHash: string, usedAt: string): void {
    this.oauth.markAuthorizationCodeUsed(codeHash, usedAt);
  }

  insertAgent(agent: RemoteAgentRecord): void {
    this.db
      .prepare(
        `INSERT INTO agents
         (id, user_id, alias, status, public_key, profile, policy_json, policy_version, host_metadata_json, last_seen_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.id,
        agent.userId,
        agent.alias,
        agent.status,
        agent.publicKey ?? null,
        agent.profile,
        JSON.stringify(agent.policy),
        agent.policyVersion,
        agent.hostMetadata ? JSON.stringify(agent.hostMetadata) : null,
        agent.lastSeenAt ?? null,
        agent.createdAt,
        agent.updatedAt,
      );
  }

  updateAgent(agent: RemoteAgentRecord): void {
    this.db
      .prepare(
        `UPDATE agents
         SET alias = ?, status = ?, public_key = ?, profile = ?, policy_json = ?, policy_version = ?,
             host_metadata_json = ?, last_seen_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        agent.alias,
        agent.status,
        agent.publicKey ?? null,
        agent.profile,
        JSON.stringify(agent.policy),
        agent.policyVersion,
        agent.hostMetadata ? JSON.stringify(agent.hostMetadata) : null,
        agent.lastSeenAt ?? null,
        agent.updatedAt,
        agent.id,
      );
  }

  /** Record liveness without rewriting the rest of the device record. */
  touchAgentLastSeen(agentId: string, seenAt: string): void {
    this.db
      .prepare("UPDATE agents SET last_seen_at = ? WHERE id = ? AND status != 'revoked'")
      .run(seenAt, agentId);
  }

  getAgent(agentId: string): RemoteAgentRecord | undefined {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId) as
      Record<string, unknown> | undefined;
    return row ? agentFromRow(row) : undefined;
  }

  /**
   * Discard a revoked device and enrollment/action data, while preserving
   * independent audit events for security review.
   */
  removeRevokedAgent(userId: string, agentId: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const removed = this.db
        .prepare("DELETE FROM agents WHERE id = ? AND user_id = ? AND status = 'revoked'")
        .run(agentId, userId);
      if (Number(removed.changes) !== 1) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.db
        .prepare("DELETE FROM agent_enrollment_tokens WHERE user_id = ? AND agent_id = ?")
        .run(userId, agentId);
      this.db
        .prepare("DELETE FROM actions WHERE user_id = ? AND agent_id = ?")
        .run(userId, agentId);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Remove a setup that never enrolled, with its token. A real device is never touched. */
  removeUnfinishedAgent(userId: string, alias: string): void {
    this.db
      .prepare(
        `DELETE FROM agents WHERE user_id = ? AND alias = ? AND status = 'pending'
           AND public_key IS NULL AND last_seen_at IS NULL`,
      )
      .run(userId, alias);
    this.db
      .prepare(
        `DELETE FROM agent_enrollment_tokens WHERE user_id = ?
           AND NOT EXISTS (SELECT 1 FROM agents AS a WHERE a.id = agent_enrollment_tokens.agent_id)`,
      )
      .run(userId);
  }

  getAgentByAlias(userId: string, alias: string): RemoteAgentRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM agents WHERE user_id = ? AND alias = ?")
      .get(userId, alias) as Record<string, unknown> | undefined;
    return row ? agentFromRow(row) : undefined;
  }

  listAgents(userId: string): RemoteAgentRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM agents WHERE user_id = ? ORDER BY created_at")
        .all(userId) as Record<string, unknown>[]
    ).map((row) => agentFromRow(row));
  }

  insertEnrollmentToken(token: AgentEnrollmentTokenRecord): void {
    this.db
      .prepare(
        `INSERT INTO agent_enrollment_tokens
         (id, agent_id, user_id, token_hash, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        token.id,
        token.agentId,
        token.userId,
        token.tokenHash,
        token.expiresAt,
        token.usedAt ?? null,
        token.createdAt,
      );
  }

  getEnrollmentTokenByHash(tokenHash: string): AgentEnrollmentTokenRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM agent_enrollment_tokens WHERE token_hash = ?")
      .get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) {
      return undefined;
    }
    return {
      id: rowString(row, "id"),
      agentId: rowString(row, "agent_id"),
      userId: rowString(row, "user_id"),
      tokenHash: rowString(row, "token_hash"),
      expiresAt: rowString(row, "expires_at"),
      usedAt: optionalRowString(row, "used_at"),
      createdAt: rowString(row, "created_at"),
    };
  }

  markEnrollmentTokenUsed(tokenHash: string, usedAt: string): void {
    const result = this.db
      .prepare(
        "UPDATE agent_enrollment_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL",
      )
      .run(usedAt, tokenHash);
    if (Number(result.changes) !== 1) {
      throw tokenUseConflict("Enrollment token already used");
    }
  }

  insertAction(action: ActionRecord): void {
    insertAction(this.db, action);
  }

  updateAction(action: ActionRecord): void {
    updateAction(this.db, action);
  }

  insertAudit(event: AuditEvent): void {
    insertAudit(this.db, event);
  }

  listAudit(userId: string, agentId: string | undefined, limit: number): AuditEvent[] {
    return listAudit(this.db, userId, agentId, limit);
  }

  run(sql: string, ...params: SqlValue[]): void {
    this.db.prepare(sql).run(...params);
  }
}
