import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { REVIEWER_DEMO_USER_ID, type OAuthDeviceConnectionSelection } from "./types.js";

export type { OAuthDeviceConnectionSelection } from "./types.js";

/**
 * Rows `c` (oauth_connections) and `a` (agents) of the same account: the device
 * is granted either through an owner-confirmed shared profile or through the
 * connection's own grant. Revoked devices and connections are never granted.
 */
const GRANTED_DEVICE =
  "FROM oauth_connections c JOIN agents a ON a.user_id = c.user_id " +
  "LEFT JOIN oauth_client_profiles p ON p.id = c.profile_id AND p.user_id = c.user_id " +
  "WHERE c.user_id = ? AND c.id = ? AND c.status = 'active' AND a.status <> 'revoked' " +
  "AND (" +
  "(c.profile_id IS NOT NULL AND p.id IS NOT NULL AND (p.all_devices = 1 OR EXISTS (" +
  "SELECT 1 FROM oauth_profile_devices pd WHERE pd.profile_id = p.id AND pd.agent_id = a.id))) " +
  "OR (c.profile_id IS NULL AND (c.all_devices = 1 OR EXISTS (" +
  "SELECT 1 FROM oauth_connection_devices d WHERE d.connection_id = c.id AND d.agent_id = a.id)))" +
  ")";

export function validateAgentIdList(agentIds: readonly string[]): void {
  if (
    agentIds.length > 100 ||
    new Set(agentIds).size !== agentIds.length ||
    agentIds.some(
      (deviceId) => typeof deviceId !== "string" || !/^agt_[A-Za-z0-9_-]{1,100}$/u.test(deviceId),
    )
  ) {
    throw new TypeError("Invalid device selection");
  }
}

export function assertOwnedActiveDevices(
  db: DatabaseSync,
  userId: string,
  agentIds: readonly string[],
): void {
  const check = db.prepare(
    "SELECT 1 FROM agents WHERE id = ? AND user_id = ? AND status <> 'revoked'",
  );
  for (const agentId of agentIds) {
    if (!check.get(agentId, userId)) {
      throw new Error("Device does not belong to this account");
    }
  }
}

export function enableStrictVisibilityAndRevokeLegacy(
  db: DatabaseSync,
  userId: string,
  now: string,
): void {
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
      "SELECT 1 FROM oauth_connections c " +
        "LEFT JOIN oauth_client_profiles p ON p.id = c.profile_id AND p.user_id = c.user_id " +
        "WHERE c.user_id = ? AND c.id = ? AND c.status = 'active' " +
        "AND ((c.profile_id IS NOT NULL AND p.all_devices = 1) OR (c.profile_id IS NULL AND c.all_devices = 1))",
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
  enableStrictVisibilityAndRevokeLegacy(db, userId, now);
}

/** Legacy auto-restored registrations were labelled "Restored ChatGPT Connector". */
export function displayOAuthClientName(name: string | null | undefined, fallback: string): string {
  const trimmed = name?.trim() ?? "";
  if (!trimmed) return fallback;
  return trimmed.toLowerCase() === "restored chatgpt connector" ? "ChatGPT" : trimmed;
}

/** The distinct hosts in a stored redirect URI list; malformed historical entries are ignored. */
export function redirectHostnames(redirectUris: string): string[] {
  try {
    const parsed: unknown = JSON.parse(redirectUris);
    if (!Array.isArray(parsed)) return [];
    return [
      ...new Set(
        parsed
          .map(String)
          .filter((uri) => URL.canParse(uri))
          .map((uri) => new URL(uri).hostname),
      ),
    ];
  } catch {
    return [];
  }
}

/**
 * Hosts that identify a hosted AI app (chatgpt.com, claude.ai, ...). Loopback
 * clients are local tools that can run on several machines at once, so they are
 * never merged by name.
 */
function redirectHostSignature(redirectUris: string): string {
  const hosts = redirectHostnames(redirectUris);
  if (hosts.some((host) => ["localhost", "127.0.0.1", "[::1]"].includes(host))) return "";
  hosts.sort((a, b) => a.localeCompare(b));
  return hosts.join(",");
}

/**
 * Whether a connection was authorized for this endpoint, read from its
 * credentials. Credentials are bound to one endpoint, so a connection to another
 * one is never a duplicate. An unknown endpoint on either side counts as the same.
 */
export function isOAuthConnectionForResource(
  db: DatabaseSync,
  userId: string,
  connectionId: string,
  resource: string | undefined,
): boolean {
  const row = db
    .prepare(
      "SELECT resource FROM oauth_refresh_tokens WHERE user_id = ? AND connection_id = ? " +
        "UNION ALL SELECT resource FROM oauth_authorization_codes WHERE user_id = ? AND connection_id = ? LIMIT 1",
    )
    .get(userId, connectionId, userId, connectionId) as { resource: string } | undefined;
  return row === undefined || resource === undefined || row.resource === resource;
}

/**
 * A fresh login replaces earlier active connections of the same AI client to
 * the same endpoint for the same account, instead of stacking a duplicate entry
 * per login. Two registrations are the same client when they share a client id,
 * or share a display name and redirect hosts (AI clients re-register dynamically).
 * An app can use several endpoints at once, often with one client id shared by
 * all its users, so connections to different endpoints live side by side.
 * The shared reviewer sandbox never replaces by client: a review scan signs in
 * several times in parallel with one registration, and each sign-in must keep
 * the others' credentials working. It only trims the oldest connections past a
 * fixed limit so they cannot pile up. Superseded credentials are revoked and their connection rows removed;
 * shared client registrations and audit records are untouched.
 */
const REVIEWER_CONNECTION_LIMIT = 25;

function supersedeEquivalentConnections(
  db: DatabaseSync,
  userId: string,
  clientId: string,
  now: string,
  resource: string | undefined,
): void {
  const current = db
    .prepare(
      "SELECT client_name AS name, redirect_uris AS uris FROM oauth_clients WHERE client_id = ?",
    )
    .get(clientId) as { name: string | null; uris: string } | undefined;
  if (!current) return;
  const currentName = displayOAuthClientName(current.name, "").toLowerCase();
  const currentHosts = redirectHostSignature(current.uris);
  const rows = db
    .prepare(
      "SELECT c.id AS id, c.client_id AS clientId, o.client_name AS name, o.redirect_uris AS uris " +
        "FROM oauth_connections c JOIN oauth_clients o ON o.client_id = c.client_id " +
        "WHERE c.user_id = ? AND c.status = 'active' ORDER BY c.created_at DESC, c.rowid DESC",
    )
    .all(userId) as Array<{ id: string; clientId: string; name: string | null; uris: string }>;
  const superseded =
    userId === REVIEWER_DEMO_USER_ID
      ? rows.slice(REVIEWER_CONNECTION_LIMIT - 1)
      : rows.filter(
          (row) =>
            (row.clientId === clientId ||
              (currentName !== "" &&
                currentHosts !== "" &&
                displayOAuthClientName(row.name, "").toLowerCase() === currentName &&
                redirectHostSignature(row.uris) === currentHosts)) &&
            isOAuthConnectionForResource(db, userId, row.id, resource),
        );
  for (const row of superseded) {
    db.prepare(
      "UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE user_id = ? AND connection_id = ? AND revoked_at IS NULL",
    ).run(now, userId, row.id);
    db.prepare(
      "UPDATE oauth_authorization_codes SET used_at = ? WHERE user_id = ? AND connection_id = ? AND used_at IS NULL",
    ).run(now, userId, row.id);
    db.prepare("DELETE FROM oauth_connections WHERE id = ? AND user_id = ?").run(row.id, userId);
  }
  // Re-registrations under a different client id leave only revoked history behind.
  for (const staleClientId of new Set(superseded.map((row) => row.clientId))) {
    if (staleClientId === clientId) continue;
    const live = db
      .prepare(
        "SELECT 1 FROM oauth_connections WHERE user_id = ? AND client_id = ? AND status = 'active' " +
          "UNION ALL SELECT 1 FROM oauth_refresh_tokens WHERE user_id = ? AND client_id = ? " +
          "AND revoked_at IS NULL AND used_at IS NULL LIMIT 1",
      )
      .get(userId, staleClientId, userId, staleClientId);
    if (live) continue;
    db.prepare("DELETE FROM oauth_refresh_tokens WHERE user_id = ? AND client_id = ?").run(
      userId,
      staleClientId,
    );
    db.prepare("DELETE FROM oauth_authorization_codes WHERE user_id = ? AND client_id = ?").run(
      userId,
      staleClientId,
    );
  }
}

/** Create a connection and its initial device or profile grant in one transaction. */
export function createOAuthDeviceConnection(
  db: DatabaseSync,
  userId: string,
  clientId: string,
  now: string,
  selection: OAuthDeviceConnectionSelection,
): string {
  const connectionId = "con_" + randomUUID().replaceAll("-", "");
  db.exec("BEGIN IMMEDIATE");
  try {
    insertOAuthDeviceConnection(db, connectionId, userId, clientId, now, selection);
    db.exec("COMMIT");
    return connectionId;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Insert a connection within an existing write transaction. */
export function insertOAuthDeviceConnection(
  db: DatabaseSync,
  connectionId: string,
  userId: string,
  clientId: string,
  now: string,
  selection: OAuthDeviceConnectionSelection,
  resource?: string,
): void {
  if (typeof selection === "object" && "deviceIds" in selection) {
    validateAgentIdList(selection.deviceIds);
  }
  let profileId: string | null = null;
  if (typeof selection === "object" && "profileId" in selection) {
    if (
      typeof selection.profileId !== "string" ||
      !/^prf_[a-f0-9]{32}$/u.test(selection.profileId) ||
      !db
        .prepare("SELECT 1 FROM oauth_client_profiles WHERE id = ? AND user_id = ?")
        .get(selection.profileId, userId)
    ) {
      throw new Error("AI profile does not belong to this account");
    }
    profileId = selection.profileId;
  }
  supersedeEquivalentConnections(db, userId, clientId, now, resource);
  db.prepare(
    "INSERT INTO oauth_connections (id, user_id, client_id, status, created_at, all_devices, profile_id) " +
      "VALUES (?, ?, ?, 'active', ?, ?, ?)",
  ).run(connectionId, userId, clientId, now, selection === true ? 1 : 0, profileId);
  if (selection === "current") {
    db.prepare(
      "INSERT INTO oauth_connection_devices (connection_id, agent_id) " +
        "SELECT ?, id FROM agents WHERE user_id = ? AND status <> 'revoked'",
    ).run(connectionId, userId);
  } else if (typeof selection === "object" && "deviceIds" in selection) {
    assertOwnedActiveDevices(db, userId, selection.deviceIds);
    const insert = db.prepare(
      "INSERT INTO oauth_connection_devices (connection_id, agent_id) VALUES (?, ?)",
    );
    for (const agentId of selection.deviceIds) insert.run(connectionId, agentId);
  }
}
