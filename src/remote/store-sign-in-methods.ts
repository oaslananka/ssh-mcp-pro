import type { DatabaseSync } from "node:sqlite";
import { eraseUserRows } from "./store-admin.js";
import { optionalRowString, rowString } from "./store-row-values.js";
import type { SignInIdentity, SignInProvider } from "./types.js";

/**
 * A second provider sign-in for an existing account. The provider an account was
 * created with stays its main sign-in: the account ID derives from it, so it can
 * never be removed or moved to another account.
 */
export class RemoteSignInMethodStore {
  constructor(private readonly db: DatabaseSync) {}

  /** When the signed-in browser session started. */
  sessionStartedAt(tokenHash: string): string | undefined {
    const row = this.db
      .prepare("SELECT created_at FROM dashboard_sessions WHERE token_hash = ?")
      .get(tokenHash) as Record<string, unknown> | undefined;
    return row ? rowString(row, "created_at") : undefined;
  }

  /** The account a provider identity currently signs in to. */
  findOwner(
    provider: SignInProvider,
    subject: string,
  ): { userId: string; suspended: boolean } | undefined {
    const row = this.db
      .prepare(
        provider === "github"
          ? "SELECT id, suspended_at FROM users WHERE github_id = ?"
          : "SELECT id, suspended_at FROM users WHERE google_id = ?",
      )
      .get(subject) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      userId: rowString(row, "id"),
      suspended: optionalRowString(row, "suspended_at") !== undefined,
    };
  }

  /** True when erasing the account would not disconnect a device or an AI app. */
  isEmptyAccount(userId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM agents WHERE user_id = ?1 AND status <> 'revoked')
             OR EXISTS (SELECT 1 FROM oauth_connections WHERE user_id = ?1 AND status = 'active')
             OR EXISTS (SELECT 1 FROM oauth_refresh_tokens
                          WHERE user_id = ?1 AND revoked_at IS NULL AND used_at IS NULL
                            AND expires_at > ?2)
             OR EXISTS (SELECT 1 FROM oauth_authorization_codes
                          WHERE user_id = ?1 AND used_at IS NULL AND expires_at > ?2) AS used`,
      )
      .get(userId, new Date().toISOString()) as { used: number };
    return row.used === 0;
  }

  /**
   * Add a provider identity to an account. An account that already owns the identity
   * is erased only when the caller named it and it is still empty and not suspended.
   */
  attach(userId: string, identity: SignInIdentity, now: string, emptyOwnerId?: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const owner = this.findOwner(identity.provider, identity.id);
      const replaceable =
        owner !== undefined &&
        owner.userId === emptyOwnerId &&
        owner.userId !== userId &&
        !owner.suspended &&
        this.isEmptyAccount(owner.userId);
      if (owner && !replaceable) {
        this.db.exec("ROLLBACK");
        return false;
      }
      if (owner) eraseUserRows(this.db, owner.userId);
      const result =
        identity.provider === "github"
          ? this.db
              .prepare(
                `UPDATE users SET github_id = ?, github_login = ?, updated_at = ?
                 WHERE id = ? AND provider = 'google' AND github_id IS NULL AND suspended_at IS NULL`,
              )
              .run(identity.id, identity.label, now, userId)
          : this.db
              .prepare(
                `UPDATE users SET google_id = ?, email = ?, updated_at = ?
                 WHERE id = ? AND provider = 'github' AND google_id IS NULL AND suspended_at IS NULL`,
              )
              .run(identity.id, identity.label, now, userId);
      const attached = Number(result.changes) === 1;
      this.db.exec(attached ? "COMMIT" : "ROLLBACK");
      return attached;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Remove an added sign-in and end every other dashboard session of the account. */
  detach(userId: string, provider: SignInProvider, currentTokenHash: string, now: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db
        .prepare(
          provider === "github"
            ? `UPDATE users SET github_id = NULL, github_login = NULL, updated_at = ?
               WHERE id = ? AND provider = 'google' AND github_id IS NOT NULL`
            : `UPDATE users SET google_id = NULL, email = NULL, updated_at = ?
               WHERE id = ? AND provider = 'github' AND google_id IS NOT NULL`,
        )
        .run(now, userId);
      const detached = Number(result.changes) === 1;
      if (detached) {
        this.db
          .prepare("DELETE FROM dashboard_sessions WHERE user_id = ? AND token_hash <> ?")
          .run(userId, currentTokenHash);
      }
      this.db.exec("COMMIT");
      return detached;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
