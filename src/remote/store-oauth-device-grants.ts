import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

/**
 * Rows `c` (oauth_connections) and `a` (agents) of the same account: the device
 * is granted when the connection covers all devices or names it explicitly.
 * Revoked devices and connections are never granted.
 */
const GRANTED_DEVICE =
  "FROM oauth_connections c JOIN agents a ON a.user_id = c.user_id " +
  "WHERE c.user_id = ? AND c.id = ? AND c.status = 'active' AND a.status <> 'revoked' " +
  "AND (c.all_devices = 1 OR EXISTS (SELECT 1 FROM oauth_connection_devices d " +
  "WHERE d.connection_id = c.id AND d.agent_id = a.id))";

export function isOAuthDeviceGranted(
  db: DatabaseSync,
  userId: string,
  connectionId: string,
  agentId: string,
): boolean {
  return !!db
    .prepare("SELECT 1 " + GRANTED_DEVICE + " AND a.id = ?")
    .get(userId, connectionId, agentId);
}

export function listOAuthGrantedDevices(
  db: DatabaseSync,
  userId: string,
  connectionId: string,
): string[] {
  return (
    db
      .prepare("SELECT a.id AS id " + GRANTED_DEVICE + " ORDER BY a.id")
      .all(userId, connectionId) as Array<{ id: string }>
  ).map((row) => row.id);
}

/** Only return the generation for a live, account-owned connection-device grant. */
export function readOAuthDeviceGrantRevision(
  db: DatabaseSync,
  userId: string,
  connectionId: string,
  agentId: string,
): number | undefined {
  const row = db
    .prepare("SELECT c.device_grant_revision AS revision " + GRANTED_DEVICE + " AND a.id = ?")
    .get(userId, connectionId, agentId);
  const revision = row?.revision;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0
    ? revision
    : undefined;
}

export function isOAuthConnectionAllDevices(
  db: DatabaseSync,
  userId: string,
  connectionId: string,
): boolean {
  return !!db
    .prepare(
      "SELECT 1 FROM oauth_connections WHERE user_id = ? AND id = ? AND status = 'active' AND all_devices = 1",
    )
    .get(userId, connectionId);
}

/**
 * Finish a device grant change inside the caller's transaction: advance the
 * revision (invalidating earlier browser authority snapshots, even for an
 * unchanged selection) and end acceptance of unbound legacy credentials.
 */
export function completeOAuthDeviceGrantChange(
  db: DatabaseSync,
  userId: string,
  connectionId: string,
  now: string,
): void {
  const updated = db
    .prepare(
      "UPDATE oauth_connections SET device_grant_revision = device_grant_revision + 1 " +
        "WHERE id = ? AND user_id = ? AND status = 'active' AND device_grant_revision < 9007199254740991",
    )
    .run(connectionId, userId);
  if (Number(updated.changes) !== 1) throw new Error("Device grant revision could not advance");
  db.prepare(
    "INSERT OR IGNORE INTO oauth_visibility_users (user_id, enabled_at) VALUES (?, ?)",
  ).run(userId, now);
  // Once strict visibility is enabled, unbound legacy credentials must reauthorize.
  db.prepare(
    "UPDATE oauth_refresh_tokens SET revoked_at = ? " +
      "WHERE user_id = ? AND connection_id IS NULL AND revoked_at IS NULL",
  ).run(now, userId);
  db.prepare(
    "UPDATE oauth_authorization_codes SET used_at = ? " +
      "WHERE user_id = ? AND connection_id IS NULL AND used_at IS NULL",
  ).run(now, userId);
}

/** Create a connection and its current-device snapshot in one transaction. */
export function createOAuthDeviceConnection(
  db: DatabaseSync,
  userId: string,
  clientId: string,
  now: string,
  selection: boolean | "current",
): string {
  const connectionId = "con_" + randomUUID().replaceAll("-", "");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "INSERT INTO oauth_connections (id, user_id, client_id, status, created_at, all_devices) " +
        "VALUES (?, ?, ?, 'active', ?, ?)",
    ).run(connectionId, userId, clientId, now, selection === true ? 1 : 0);
    if (selection === "current") {
      // The signed-in owner's current inventory is captured atomically.
      // Future enrollments are not added to an explicit device grant.
      db.prepare(
        "INSERT INTO oauth_connection_devices (connection_id, agent_id) " +
          "SELECT ?, id FROM agents WHERE user_id = ? AND status <> 'revoked'",
      ).run(connectionId, userId);
    }
    db.exec("COMMIT");
    return connectionId;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
