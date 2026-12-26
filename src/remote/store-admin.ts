import type { DatabaseSync } from "node:sqlite";
import { optionalRowString, rowString } from "./store-row-values.js";

export interface AdminUserSummary {
  id: string;
  provider: string;
  label: string;
  email: string | null;
  createdAt: string;
  lastLoginAt: string | null;
  devices: number;
  actions: number;
  actionsLast30Days: number;
  lastActionAt: string | null;
  suspendedAt: string | null;
}

export interface AdminUserDetail extends AdminUserSummary {
  suspendedReason: string | null;
  activeAiConnections: number;
  deviceList: Array<{
    alias: string;
    status: string;
    profile: string;
    lastSeenAt: string | null;
    createdAt: string;
  }>;
  recentEvents: Array<{ eventType: string; severity: string; createdAt: string }>;
}

export interface AdminUserListQuery {
  query?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

const SUMMARY_SQL = `
  SELECT u.id, u.provider, u.email, u.created_at, u.suspended_at, u.suspended_reason,
         CASE WHEN u.provider = 'github' THEN COALESCE(u.github_login, u.display_name)
              ELSE COALESCE(u.email, u.display_name, 'Google account') END AS label,
         (SELECT MAX(e.created_at) FROM audit_events e
            WHERE e.user_id = u.id AND e.event_type = 'user_login') AS last_login_at,
         (SELECT COUNT(*) FROM agents a WHERE a.user_id = u.id) AS devices,
         (SELECT COUNT(*) FROM actions ac WHERE ac.user_id = u.id) AS actions,
         (SELECT COUNT(*) FROM actions ac WHERE ac.user_id = u.id
            AND ac.issued_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')) AS actions_30d,
         (SELECT MAX(ac.issued_at) FROM actions ac WHERE ac.user_id = u.id) AS last_action_at
  FROM users u`;

function summaryFromRow(row: Record<string, unknown>): AdminUserSummary {
  return {
    id: rowString(row, "id"),
    provider: rowString(row, "provider"),
    label: rowString(row, "label"),
    email: optionalRowString(row, "email") ?? null,
    createdAt: rowString(row, "created_at"),
    lastLoginAt: optionalRowString(row, "last_login_at") ?? null,
    devices: Number(rowString(row, "devices")),
    actions: Number(rowString(row, "actions")),
    actionsLast30Days: Number(rowString(row, "actions_30d")),
    lastActionAt: optionalRowString(row, "last_action_at") ?? null,
    suspendedAt: optionalRowString(row, "suspended_at") ?? null,
  };
}

function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;
}

/** Delete an account and everything it owns. The caller holds the transaction. */
export function eraseUserRows(db: DatabaseSync, userId: string): void {
  // Tables without a foreign key to users must be cleared explicitly.
  for (const table of [
    "oauth_authorization_codes",
    "agent_enrollment_tokens",
    "actions",
    "audit_events",
    "agents",
  ]) {
    db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(userId);
  }
  // Sessions, refresh tokens, connections, profiles and settings cascade from users.
  db.prepare("DELETE FROM users WHERE id = ?").run(userId);
}

/** Service-owner account administration. Reads metadata only, never action content. */
export class RemoteAdminStore {
  constructor(private readonly db: DatabaseSync) {}

  listUsers(options: AdminUserListQuery): { users: AdminUserSummary[]; total: number } {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 25), 1), 100);
    const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
    const query = (options.query ?? "").trim().slice(0, 100);
    const filter = query
      ? "WHERE u.provider <> 'demo' AND (u.email LIKE ?1 ESCAPE '\\' OR u.github_login LIKE ?1 ESCAPE '\\' OR u.display_name LIKE ?1 ESCAPE '\\' OR u.id = ?2)"
      : "WHERE u.provider <> 'demo'";
    const args: string[] = query ? [likePattern(query), query] : [];
    const total = Number(
      (
        this.db.prepare(`SELECT COUNT(*) AS n FROM users u ${filter}`).get(...args) as {
          n: number;
        }
      ).n,
    );
    const rows = this.db
      .prepare(
        `${SUMMARY_SQL} ${filter} ORDER BY u.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      )
      .all(...args) as Record<string, unknown>[];
    return { users: rows.map(summaryFromRow), total };
  }

  getUserDetail(userId: string): AdminUserDetail | undefined {
    const row = this.db
      .prepare(`${SUMMARY_SQL} WHERE u.id = ? AND u.provider <> 'demo'`)
      .get(userId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const devices = this.db
      .prepare(
        "SELECT alias, status, profile, last_seen_at, created_at FROM agents WHERE user_id = ? ORDER BY created_at DESC LIMIT 100",
      )
      .all(userId) as Record<string, unknown>[];
    const events = this.db
      .prepare(
        "SELECT event_type, severity, created_at FROM audit_events WHERE user_id = ? ORDER BY created_at DESC LIMIT 20",
      )
      .all(userId) as Record<string, unknown>[];
    const connections = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM oauth_connections WHERE user_id = ? AND status = 'active'",
      )
      .get(userId) as { n: number };
    return {
      ...summaryFromRow(row),
      suspendedReason: optionalRowString(row, "suspended_reason") ?? null,
      activeAiConnections: Number(connections.n),
      deviceList: devices.map((device) => ({
        alias: rowString(device, "alias"),
        status: rowString(device, "status"),
        profile: rowString(device, "profile"),
        lastSeenAt: optionalRowString(device, "last_seen_at") ?? null,
        createdAt: rowString(device, "created_at"),
      })),
      recentEvents: events.map((event) => ({
        eventType: rowString(event, "event_type"),
        severity: rowString(event, "severity"),
        createdAt: rowString(event, "created_at"),
      })),
    };
  }

  isUserSuspended(userId: string): boolean {
    const row = this.db.prepare("SELECT suspended_at FROM users WHERE id = ?").get(userId) as
      Record<string, unknown> | undefined;
    return optionalRowString(row ?? {}, "suspended_at") !== undefined;
  }

  /** Block or unblock sign-in and API use. Returns false for unknown or demo accounts. */
  setSuspended(userId: string, suspendedAt: string | null, reason: string | null): boolean {
    const result = this.db
      .prepare(
        "UPDATE users SET suspended_at = ?, suspended_reason = ? WHERE id = ? AND provider <> 'demo'",
      )
      .run(suspendedAt, suspendedAt ? reason : null, userId);
    if (Number(result.changes) === 0) return false;
    if (suspendedAt) {
      this.db.prepare("DELETE FROM dashboard_sessions WHERE user_id = ?").run(userId);
    }
    return true;
  }

  listAgentIds(userId: string): string[] {
    return (
      this.db.prepare("SELECT id FROM agents WHERE user_id = ?").all(userId) as Array<{
        id: string;
      }>
    ).map((row) => row.id);
  }

  /** Permanently erase an account and everything it owns. Returns false if it does not exist. */
  deleteUser(userId: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const exists = this.db
        .prepare("SELECT 1 FROM users WHERE id = ? AND provider <> 'demo'")
        .get(userId);
      if (!exists) {
        this.db.exec("ROLLBACK");
        return false;
      }
      eraseUserRows(this.db, userId);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
