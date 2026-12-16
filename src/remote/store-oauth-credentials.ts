import type { DatabaseSync } from "node:sqlite";
import type {
  OAuthAuthorizationCode,
  OAuthRefreshTokenRecord,
  OAuthConnectionIntent,
} from "./types.js";
import { parseJson, rowString, optionalRowString, tokenUseConflict } from "./store-row-values.js";

/** OAuth credential operations share their caller's database transaction. */
export class OAuthCredentialStore {
  constructor(protected readonly db: DatabaseSync) {}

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
