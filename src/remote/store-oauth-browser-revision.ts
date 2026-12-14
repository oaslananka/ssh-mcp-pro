import type { DatabaseSync } from "node:sqlite";

/** Only return the generation for a live, account-owned connection-device grant. */
export function readOAuthDeviceGrantRevision(
  db: DatabaseSync,
  userId: string,
  connectionId: string,
  agentId: string,
): number | undefined {
  const row = db
    .prepare(
      "SELECT c.device_grant_revision AS revision FROM oauth_connection_devices d " +
        "JOIN oauth_connections c ON c.id = d.connection_id " +
        "JOIN agents a ON a.id = d.agent_id " +
        "WHERE c.user_id = ? AND c.id = ? AND c.status = 'active' " +
        "AND d.agent_id = ? AND a.user_id = ? AND a.status <> 'revoked'",
    )
    .get(userId, connectionId, agentId, userId);
  const revision = row?.revision;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0
    ? revision
    : undefined;
}
