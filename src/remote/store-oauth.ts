import type { DatabaseSync } from "node:sqlite";
import type {
  OAuthAuthorizationCode,
  OAuthRefreshTokenRecord,
  OAuthClient,
  OAuthConnectionIntent,
} from "./types.js";
import { oauthProviderGroup, type OAuthProviderGroup } from "./oauth-provider-group.js";
import { parseJson, rowString, optionalRowString, tokenUseConflict } from "./store-row-values.js";
import {
  assertOwnedActiveDevices,
  completeOAuthDeviceGrantChange,
  createOAuthDeviceConnection,
  insertOAuthDeviceConnection,
  isOAuthConnectionAllDevices,
  isOAuthDeviceGranted,
  listOAuthGrantedDevices,
  readOAuthDeviceGrantRevision,
  validateAgentIdList,
  type OAuthDeviceConnectionSelection,
} from "./store-oauth-device-grants.js";

export interface OAuthConnectionSummary {
  id: string;
  clientId: string;
  clientName: string;
  status: string;
  createdAt: string;
  deviceIds: string[];
  allDevices: boolean;
  profileId: string | null;
  redirectHosts: string[];
  providerGroup?: OAuthProviderGroup | undefined;
  lastTokenAt?: string | undefined;
  renewableGrants: number;
  pendingAuthorizations: number;
}

export interface OAuthClientSummary {
  clientId: string;
  clientName: string;
  redirectHosts: string[];
  registeredAt: string;
  lastTokenAt: string;
  activeGrants: number;
  canRemove: boolean;
  scopes: string[];
}

export class RemoteOAuthStore {
  constructor(private readonly db: DatabaseSync) {}

  insertClient(client: OAuthClient): void {
    this.db
      .prepare(
        `INSERT INTO oauth_clients
         (id, client_id, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        client.id,
        client.clientId,
        client.clientName,
        JSON.stringify(client.redirectUris),
        JSON.stringify(client.grantTypes),
        JSON.stringify(client.responseTypes),
        client.tokenEndpointAuthMethod,
        client.createdAt,
      );
  }

  getClient(clientId: string): OAuthClient | undefined {
    const row = this.db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as
      Record<string, unknown> | undefined;
    if (!row) {
      return undefined;
    }
    return {
      id: rowString(row, "id"),
      clientId: rowString(row, "client_id"),
      clientName: rowString(row, "client_name"),
      redirectUris: parseJson<string[]>(rowString(row, "redirect_uris")),
      grantTypes: parseJson<string[]>(rowString(row, "grant_types")),
      responseTypes: parseJson<string[]>(rowString(row, "response_types")),
      tokenEndpointAuthMethod: "none",
      createdAt: rowString(row, "created_at"),
    };
  }

  updateClientRedirectUris(clientId: string, redirectUris: string[]): void {
    this.db
      .prepare("UPDATE oauth_clients SET redirect_uris = ? WHERE client_id = ?")
      .run(JSON.stringify(redirectUris), clientId);
  }

  /** Authorization identity is connection-specific, not the shared OAuth registration. */
  createOAuthConnection(
    userId: string,
    clientId: string,
    now: string,
    selection: OAuthDeviceConnectionSelection = false,
  ): string {
    return createOAuthDeviceConnection(this.db, userId, clientId, now, selection);
  }

  getOAuthConnection(
    userId: string,
    connectionId: string,
  ): { id: string; clientId: string; status: string } | undefined {
    return this.db
      .prepare(
        "SELECT id, client_id AS clientId, status FROM oauth_connections WHERE user_id = ? AND id = ?",
      )
      .get(userId, connectionId) as { id: string; clientId: string; status: string } | undefined;
  }

  isStrictVisibilityEnabled(userId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM oauth_visibility_users WHERE user_id = ?").get(userId);
  }

  listGrantedDevices(userId: string, connectionId: string): string[] {
    return listOAuthGrantedDevices(this.db, userId, connectionId);
  }

  isDeviceGranted(userId: string, connectionId: string, agentId: string): boolean {
    return isOAuthDeviceGranted(this.db, userId, connectionId, agentId);
  }

  /** Current selection generation, only for a currently granted device. */
  getDeviceGrantRevision(
    userId: string,
    connectionId: string,
    agentId: string,
  ): number | undefined {
    return readOAuthDeviceGrantRevision(this.db, userId, connectionId, agentId);
  }

  /** Atomic account-owned update. First selection also ends acceptance of unbound legacy tokens. */
  setOAuthConnectionDevices(
    userId: string,
    connectionId: string,
    agentIds: string[] | "all",
    now: string,
  ): void {
    if (agentIds !== "all") validateAgentIdList(agentIds);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.writeStandaloneDeviceGrant(userId, connectionId, agentIds, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Grant every current and future device of the account to one connection. */
  setOAuthConnectionAllDevices(userId: string, connectionId: string, now: string): void {
    this.setOAuthConnectionDevices(userId, connectionId, "all", now);
  }

  private writeStandaloneDeviceGrant(
    userId: string,
    connectionId: string,
    agentIds: string[] | "all",
    now: string,
  ): void {
    if (this.getOAuthConnection(userId, connectionId)?.status !== "active") {
      throw new Error("AI connection is not available");
    }
    if (agentIds !== "all") assertOwnedActiveDevices(this.db, userId, agentIds);
    this.db
      .prepare("DELETE FROM oauth_connection_devices WHERE connection_id = ?")
      .run(connectionId);
    if (agentIds !== "all") {
      const insert = this.db.prepare(
        "INSERT INTO oauth_connection_devices (connection_id, agent_id) VALUES (?, ?)",
      );
      for (const agentId of agentIds) insert.run(connectionId, agentId);
    }
    this.db
      .prepare(
        "UPDATE oauth_connections SET all_devices = ?, profile_id = NULL WHERE id = ? AND user_id = ?",
      )
      .run(agentIds === "all" ? 1 : 0, connectionId, userId);
    completeOAuthDeviceGrantChange(this.db, userId, connectionId, now);
  }

  /** One explicit, atomic device-list update for the displayed standalone provider group. */
  setOAuthProviderDevices(
    userId: string,
    provider: OAuthProviderGroup,
    connectionIds: string[],
    agentIds: string[] | "all",
    now: string,
  ): void {
    if (
      connectionIds.length < 2 ||
      connectionIds.length > 100 ||
      new Set(connectionIds).size !== connectionIds.length
    )
      throw new Error("Invalid connection list");
    if (agentIds !== "all") validateAgentIdList(agentIds);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const count = this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM oauth_connections WHERE user_id = ? AND status = 'active'",
        )
        .get(userId);
      if (Number(count?.count) > 100) throw new Error("Too many connections for a group update");
      const current = this.listUserOAuthConnections(userId).filter(
        (connection) => connection.status === "active" && connection.providerGroup === provider,
      );
      if (
        current.length !== connectionIds.length ||
        current.some(
          (connection) => connection.profileId !== null || !connectionIds.includes(connection.id),
        )
      ) {
        throw new Error("Group membership or shared profile changed; refresh before editing");
      }
      for (const connection of current) {
        this.writeStandaloneDeviceGrant(userId, connection.id, agentIds, now);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  revokeOAuthConnection(userId: string, connectionId: string, now: string): boolean {
    const updated = this.db
      .prepare(
        "UPDATE oauth_connections SET status = 'revoked', revoked_at = ? " +
          "WHERE id = ? AND user_id = ? AND status = 'active'",
      )
      .run(now, connectionId, userId);
    this.db
      .prepare(
        "UPDATE oauth_refresh_tokens SET revoked_at = ? " +
          "WHERE user_id = ? AND connection_id = ? AND revoked_at IS NULL",
      )
      .run(now, userId, connectionId);
    return Number(updated.changes) === 1;
  }

  /** Remove a disconnected connection without touching shared client registrations or audit events. */
  removeRevokedOAuthConnection(userId: string, connectionId: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db
        .prepare(
          "DELETE FROM oauth_connections WHERE user_id = ? AND id = ? AND status = 'revoked'",
        )
        .run(userId, connectionId);
      if (Number(result.changes) !== 1) {
        this.db.exec("COMMIT");
        return false;
      }
      // Device grants cascade; bound credentials must not remain in the client inventory.
      this.db
        .prepare("DELETE FROM oauth_refresh_tokens WHERE user_id = ? AND connection_id = ?")
        .run(userId, connectionId);
      this.db
        .prepare("DELETE FROM oauth_authorization_codes WHERE user_id = ? AND connection_id = ?")
        .run(userId, connectionId);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listUserOAuthConnections(userId: string): OAuthConnectionSummary[] {
    const now = new Date().toISOString();
    const records = this.db
      .prepare(
        "SELECT c.id, c.client_id AS clientId, c.status, c.created_at AS createdAt, " +
          "c.profile_id AS profileId, o.client_name AS clientName, o.redirect_uris AS redirectUris, " +
          "(SELECT MAX(t.created_at) FROM oauth_refresh_tokens t WHERE t.connection_id = c.id AND t.user_id = c.user_id) AS lastTokenAt, " +
          "(SELECT COUNT(DISTINCT t.family_id) FROM oauth_refresh_tokens t WHERE t.connection_id = c.id AND t.user_id = c.user_id " +
          "AND t.revoked_at IS NULL AND t.used_at IS NULL AND t.expires_at > ?) AS renewableGrants, " +
          "(SELECT COUNT(*) FROM oauth_authorization_codes a WHERE a.connection_id = c.id AND a.user_id = c.user_id " +
          "AND a.used_at IS NULL AND a.expires_at > ?) AS pendingAuthorizations " +
          "FROM oauth_connections c JOIN oauth_clients o ON o.client_id = c.client_id " +
          "WHERE c.user_id = ? ORDER BY (c.status = 'active') DESC, c.created_at DESC LIMIT 100",
      )
      .all(now, now, userId) as Array<{
      id: string;
      clientId: string;
      status: string;
      createdAt: string;
      profileId: string | null;
      clientName: string | null;
      redirectUris: string;
      lastTokenAt: string | null;
      renewableGrants: number;
      pendingAuthorizations: number;
    }>;
    return records.map((record) => ({
      id: record.id,
      clientId: record.clientId,
      clientName: record.clientName?.trim() ?? "AI connection",
      status: record.status,
      createdAt: record.createdAt,
      deviceIds: this.listGrantedDevices(userId, record.id),
      allDevices: isOAuthConnectionAllDevices(this.db, userId, record.id),
      profileId: record.profileId ?? null,
      providerGroup: oauthProviderGroup(parseJson<string[]>(record.redirectUris)),
      lastTokenAt: record.lastTokenAt ?? undefined,
      renewableGrants: Number(record.renewableGrants),
      pendingAuthorizations: Number(record.pendingAuthorizations),
      redirectHosts: [
        ...new Set(
          parseJson<string[]>(record.redirectUris).flatMap((uri) => {
            try {
              return [new URL(uri).hostname];
            } catch {
              return [];
            }
          }),
        ),
      ],
    }));
  }

  private canReplaceConnection(
    userId: string,
    connectionId: string,
    clientId: string,
    redirectUri: string,
  ): boolean {
    const existing = this.getOAuthConnection(userId, connectionId);
    const next = this.getClient(clientId);
    if (existing?.status !== "active" || !next?.redirectUris.includes(redirectUri)) return false;
    if (existing.clientId === clientId) return true;
    const previous = this.getClient(existing.clientId);
    const provider = oauthProviderGroup(next.redirectUris);
    if (
      !provider ||
      !previous ||
      oauthProviderGroup(previous.redirectUris) !== provider ||
      !previous.redirectUris.includes(redirectUri)
    )
      return false;
    // A registration alone does not establish a completed connection.
    return !!this.db
      .prepare(
        "SELECT 1 FROM oauth_authorization_codes a WHERE a.user_id = ? AND a.connection_id = ? " +
          "AND a.client_id = ? AND a.redirect_uri = ? AND a.used_at IS NOT NULL " +
          "AND EXISTS (SELECT 1 FROM oauth_refresh_tokens t WHERE t.connection_id = a.connection_id AND t.user_id = a.user_id) LIMIT 1",
      )
      .get(userId, connectionId, existing.clientId, redirectUri);
  }

  listReconnectCandidates(
    userId: string,
    clientId: string,
    redirectUri: string,
  ): OAuthConnectionSummary[] {
    return this.listUserOAuthConnections(userId).filter((connection) =>
      this.canReplaceConnection(userId, connection.id, clientId, redirectUri),
    );
  }

  /** Commit the new token family and connection together, before retiring any predecessor. */
  redeemAuthorizationCode(codeHash: string, now: string, refresh?: OAuthRefreshTokenRecord): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const code = this.getAuthorizationCodeByHash(codeHash);
      if (!code || code.usedAt || code.expiresAt <= now)
        throw tokenUseConflict("Authorization code expired or used");
      this.activateAuthorizationConnection(code, now);
      this.markAuthorizationCodeUsed(codeHash, now);
      if (refresh) this.persistAuthorizationRefresh(code, refresh);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private activateAuthorizationConnection(code: OAuthAuthorizationCode, now: string): void {
    if (code.connectionIntent) {
      if (!code.connectionId) throw new Error("Missing deferred connection identity");
      const intent = code.connectionIntent;
      let selection: OAuthDeviceConnectionSelection;
      let replaced: string | undefined;
      if ("replaceConnectionId" in intent) {
        replaced = intent.replaceConnectionId;
        if (!this.canReplaceConnection(code.userId, replaced, code.clientId, code.redirectUri)) {
          throw new Error("Selected connection is no longer available");
        }
        const existing = this.db
          .prepare(
            "SELECT profile_id AS profileId, all_devices AS allDevices FROM oauth_connections WHERE id = ? AND user_id = ? AND status = 'active'",
          )
          .get(replaced, code.userId);
        if (!existing) throw new Error("Selected connection is no longer available");
        // Preserve the effective device grant as it exists at redemption time.
        selection =
          typeof existing.profileId === "string"
            ? { profileId: existing.profileId }
            : existing.allDevices === 1
              ? true
              : { deviceIds: this.listGrantedDevices(code.userId, replaced) };
      } else {
        selection = intent.selection;
      }
      insertOAuthDeviceConnection(
        this.db,
        code.connectionId,
        code.userId,
        code.clientId,
        now,
        selection,
      );
      if (replaced && !this.revokeOAuthConnection(code.userId, replaced, now)) {
        throw new Error("Selected connection was already replaced");
      }
    } else if (code.connectionId) {
      const connection = this.getOAuthConnection(code.userId, code.connectionId);
      if (connection?.status !== "active" || connection.clientId !== code.clientId) {
        throw new Error("Authorization connection is no longer available");
      }
    }
  }

  private persistAuthorizationRefresh(
    code: OAuthAuthorizationCode,
    refresh: OAuthRefreshTokenRecord,
  ): void {
    if (
      refresh.connectionId !== code.connectionId ||
      refresh.clientId !== code.clientId ||
      refresh.userId !== code.userId ||
      refresh.resource !== code.resource
    ) {
      throw new Error("Refresh credential does not match authorization");
    }
    this.createRefreshToken(refresh);
  }

  /** A zero refresh count alone does not prove a client is safe to remove. */
  private hasLiveClientAccess(userId: string, clientId: string, now: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM oauth_connections WHERE user_id = ? AND client_id = ? AND status = 'active' " +
          "UNION ALL SELECT 1 FROM oauth_refresh_tokens WHERE user_id = ? AND client_id = ? " +
          "AND revoked_at IS NULL AND used_at IS NULL AND expires_at > ? " +
          "UNION ALL SELECT 1 FROM oauth_authorization_codes WHERE user_id = ? AND client_id = ? " +
          "AND used_at IS NULL AND expires_at > ? LIMIT 1",
      )
      .get(userId, clientId, userId, clientId, now, userId, clientId, now);
  }

  /** Remove only inactive account credential history, not shared registrations or audit records. */
  removeUserOAuthClientHistory(
    userId: string,
    clientId: string,
    now: string,
  ): "removed" | "active" | "missing" {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const known = this.db
        .prepare("SELECT 1 FROM oauth_refresh_tokens WHERE user_id = ? AND client_id = ? LIMIT 1")
        .get(userId, clientId);
      let outcome: "removed" | "active" | "missing" = "missing";
      if (known) {
        if (this.hasLiveClientAccess(userId, clientId, now)) {
          outcome = "active";
        } else {
          this.db
            .prepare("DELETE FROM oauth_refresh_tokens WHERE user_id = ? AND client_id = ?")
            .run(userId, clientId);
          this.db
            .prepare("DELETE FROM oauth_authorization_codes WHERE user_id = ? AND client_id = ?")
            .run(userId, clientId);
          outcome = "removed";
        }
      }
      this.db.exec("COMMIT");
      return outcome;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** List only OAuth clients granted by this specific dashboard account. */
  listUserOAuthClients(userId: string, now: string): OAuthClientSummary[] {
    const rows = this.db
      .prepare(
        "SELECT c.client_id AS clientId, c.client_name AS clientName, " +
          "c.redirect_uris AS redirectUris, c.created_at AS registeredAt, " +
          "MAX(t.created_at) AS lastTokenAt, " +
          "COUNT(DISTINCT CASE WHEN t.revoked_at IS NULL AND t.used_at IS NULL " +
          "AND t.expires_at > ? THEN t.family_id END) AS activeGrants, " +
          "GROUP_CONCAT(DISTINCT CASE WHEN t.revoked_at IS NULL AND t.used_at IS NULL " +
          "AND t.expires_at > ? THEN t.scope END) AS activeScopes " +
          "FROM oauth_clients c JOIN oauth_refresh_tokens t ON t.client_id = c.client_id " +
          "WHERE t.user_id = ? GROUP BY c.client_id " +
          "ORDER BY MAX(t.created_at) DESC LIMIT 100",
      )
      .all(now, now, userId) as Array<{
      clientId: string;
      clientName: string | null;
      redirectUris: string;
      registeredAt: string;
      lastTokenAt: string;
      activeGrants: number;
      activeScopes: string | null;
    }>;
    return rows.map((row) => ({
      clientId: row.clientId,
      clientName: row.clientName?.trim() ? row.clientName : "Unnamed AI client",
      redirectHosts: [
        ...new Set(
          parseJson<string[]>(row.redirectUris).flatMap((uri) => {
            try {
              return [new URL(uri).hostname];
            } catch {
              return [];
            }
          }),
        ),
      ],
      registeredAt: row.registeredAt,
      lastTokenAt: row.lastTokenAt,
      activeGrants: Number(row.activeGrants),
      canRemove:
        Number(row.activeGrants) === 0 && !this.hasLiveClientAccess(userId, row.clientId, now),
      scopes: [
        ...new Set(
          (row.activeScopes ?? "")
            .split(",")
            .flatMap((scope) => scope.split(/\s+/u))
            .filter(Boolean),
        ),
      ],
    }));
  }

  /** Account-scoped disconnection: retain global DCR records and other users' grants. */
  revokeUserOAuthClientGrants(userId: string, clientId: string, now: string): number | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const known = this.db
        .prepare("SELECT 1 FROM oauth_refresh_tokens WHERE user_id = ? AND client_id = ? LIMIT 1")
        .get(userId, clientId);
      if (!known) {
        this.db.exec("COMMIT");
        return undefined;
      }
      const result = this.db
        .prepare(
          "UPDATE oauth_refresh_tokens SET revoked_at = ? " +
            "WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL",
        )
        .run(now, userId, clientId);
      this.db
        .prepare(
          "UPDATE oauth_connections SET status = 'revoked', revoked_at = ? " +
            "WHERE user_id = ? AND client_id = ? AND status = 'active'",
        )
        .run(now, userId, clientId);
      // Invalidate unredeemed authorization codes from the same account.
      this.db
        .prepare(
          "UPDATE oauth_authorization_codes SET used_at = ? " +
            "WHERE user_id = ? AND client_id = ? AND used_at IS NULL",
        )
        .run(now, userId, clientId);
      this.db.exec("COMMIT");
      return Number(result.changes);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  countOAuthClients(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM oauth_clients").get() as
      Record<string, unknown> | undefined;
    return Number(row?.count ?? 0);
  }

  createRefreshToken(token: OAuthRefreshTokenRecord): void {
    this.db
      .prepare(
        "INSERT INTO oauth_refresh_tokens " +
          "(token_hash, family_id, client_id, user_id, resource, scope, expires_at, used_at, revoked_at, created_at, connection_id) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
      )
      .run(
        token.tokenHash,
        token.familyId,
        token.clientId,
        token.userId,
        token.resource,
        token.scope,
        token.expiresAt,
        token.createdAt,
        token.connectionId ?? null,
      );
  }

  getRefreshTokenByHash(tokenHash: string): OAuthRefreshTokenRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?")
      .get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      tokenHash: rowString(row, "token_hash"),
      familyId: rowString(row, "family_id"),
      connectionId: optionalRowString(row, "connection_id"),
      clientId: rowString(row, "client_id"),
      userId: rowString(row, "user_id"),
      resource: rowString(row, "resource"),
      scope: rowString(row, "scope"),
      expiresAt: rowString(row, "expires_at"),
      usedAt: optionalRowString(row, "used_at"),
      revokedAt: optionalRowString(row, "revoked_at"),
      createdAt: rowString(row, "created_at"),
    };
  }

  /** Atomically consume and rotate. Replaying a consumed token revokes the family. */
  rotateRefreshToken(
    oldHash: string,
    clientId: string,
    successor: OAuthRefreshTokenRecord,
    now: string,
  ): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.getRefreshTokenByHash(oldHash);
      if (!previous) {
        this.db.exec("COMMIT");
        return false;
      }
      if (
        previous.clientId !== clientId ||
        previous.resource !== successor.resource ||
        previous.scope !== successor.scope ||
        previous.userId !== successor.userId ||
        previous.familyId !== successor.familyId ||
        previous.connectionId !== successor.connectionId ||
        previous.revokedAt ||
        previous.expiresAt <= now
      ) {
        this.db.exec("COMMIT");
        return false;
      }
      if (previous.usedAt) {
        this.db
          .prepare(
            "UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL",
          )
          .run(now, previous.familyId);
        this.db.exec("COMMIT");
        return false;
      }
      const result = this.db
        .prepare(
          "UPDATE oauth_refresh_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL",
        )
        .run(now, oldHash);
      if (Number(result.changes) !== 1) {
        throw tokenUseConflict("Refresh token already consumed");
      }
      this.createRefreshToken(successor);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Revoke all descendants of a credential without leaking whether it was valid. */
  revokeRefreshFamily(tokenHash: string, clientId: string, now: string): void {
    const token = this.getRefreshTokenByHash(tokenHash);
    if (!token) return;
    if (token.clientId !== clientId) return;
    this.db
      .prepare(
        "UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL",
      )
      .run(now, token.familyId);
  }

  insertAuthorizationCode(code: OAuthAuthorizationCode): void {
    this.db
      .prepare(
        `INSERT INTO oauth_authorization_codes
         (id, code_hash, client_id, user_id, redirect_uri, code_challenge, code_challenge_method, resource, scope, expires_at, used_at, created_at, connection_id, connection_intent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        code.id,
        code.codeHash,
        code.clientId,
        code.userId,
        code.redirectUri,
        code.codeChallenge,
        code.codeChallengeMethod,
        code.resource,
        code.scope,
        code.expiresAt,
        code.usedAt ?? null,
        code.createdAt,
        code.connectionId ?? null,
        code.connectionIntent ? JSON.stringify(code.connectionIntent) : null,
      );
  }

  getAuthorizationCodeByHash(codeHash: string): OAuthAuthorizationCode | undefined {
    const row = this.db
      .prepare("SELECT * FROM oauth_authorization_codes WHERE code_hash = ?")
      .get(codeHash) as Record<string, unknown> | undefined;
    if (!row) {
      return undefined;
    }
    return {
      id: rowString(row, "id"),
      codeHash: rowString(row, "code_hash"),
      clientId: rowString(row, "client_id"),
      userId: rowString(row, "user_id"),
      redirectUri: rowString(row, "redirect_uri"),
      codeChallenge: rowString(row, "code_challenge"),
      codeChallengeMethod: "S256",
      connectionId: optionalRowString(row, "connection_id"),
      connectionIntent:
        typeof row.connection_intent === "string"
          ? parseJson<OAuthConnectionIntent>(row.connection_intent)
          : undefined,
      resource: rowString(row, "resource"),
      scope: rowString(row, "scope"),
      expiresAt: rowString(row, "expires_at"),
      usedAt: optionalRowString(row, "used_at"),
      createdAt: rowString(row, "created_at"),
    };
  }

  markAuthorizationCodeUsed(codeHash: string, usedAt: string): void {
    const result = this.db
      .prepare(
        "UPDATE oauth_authorization_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL",
      )
      .run(usedAt, codeHash);
    if (Number(result.changes) !== 1) {
      throw tokenUseConflict("Authorization code already used");
    }
  }
}
