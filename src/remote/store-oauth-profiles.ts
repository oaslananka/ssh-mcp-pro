import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  assertOwnedActiveDevices,
  completeOAuthDeviceGrantChange,
  enableStrictVisibilityAndRevokeLegacy,
  validateAgentIdList,
} from "./store-oauth-device-grants.js";

export interface OAuthClientProfileSummary {
  id: string;
  name: string;
  allDevices: boolean;
  deviceIds: string[];
  connectionIds: string[];
  createdAt: string;
  updatedAt: string;
}

const PROFILE_ID_PATTERN = /^prf_[a-f0-9]{32}$/u;
const MAX_PROFILES_PER_USER = 50;

export function normalizeProfileName(raw: unknown): string {
  if (typeof raw !== "string") throw new TypeError("Profile name is required");
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 80 || /[\p{Cc}\p{Cf}]/u.test(trimmed)) {
    throw new TypeError("Profile name must be 1 to 80 printable characters");
  }
  return trimmed;
}

/**
 * Owner-confirmed shared device profiles for grouping multiple AI connections
 * (for example web and desktop clients of the same assistant) without merging
 * OAuth client identities, refresh tokens, scopes or independent revocation.
 */
export class RemoteOAuthProfileStore {
  constructor(private readonly db: DatabaseSync) {}

  private listProfileDeviceIds(userId: string, profileId: string, allDevices: boolean): string[] {
    if (allDevices) {
      return (
        this.db
          .prepare("SELECT id FROM agents WHERE user_id = ? AND status <> 'revoked' ORDER BY id")
          .all(userId) as Array<{ id: string }>
      ).map((row) => row.id);
    }
    return (
      this.db
        .prepare(
          "SELECT pd.agent_id AS id FROM oauth_profile_devices pd " +
            "JOIN agents a ON a.id = pd.agent_id " +
            "WHERE pd.profile_id = ? AND a.user_id = ? AND a.status <> 'revoked' ORDER BY pd.agent_id",
        )
        .all(profileId, userId) as Array<{ id: string }>
    ).map((row) => row.id);
  }

  listProfiles(userId: string): OAuthClientProfileSummary[] {
    const rows = this.db
      .prepare(
        "SELECT id, name, all_devices AS allDevices, created_at AS createdAt, updated_at AS updatedAt " +
          "FROM oauth_client_profiles WHERE user_id = ? ORDER BY name ASC LIMIT 50",
      )
      .all(userId) as Array<{
      id: string;
      name: string;
      allDevices: number;
      createdAt: string;
      updatedAt: string;
    }>;
    return rows.map((row) => {
      const allDevices = row.allDevices === 1;
      const connectionIds = (
        this.db
          .prepare(
            "SELECT id FROM oauth_connections WHERE user_id = ? AND profile_id = ? AND status = 'active' ORDER BY created_at DESC",
          )
          .all(userId, row.id) as Array<{ id: string }>
      ).map((entry) => entry.id);
      return {
        id: row.id,
        name: row.name,
        allDevices,
        deviceIds: this.listProfileDeviceIds(userId, row.id, allDevices),
        connectionIds,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });
  }

  getProfile(userId: string, profileId: string): OAuthClientProfileSummary | undefined {
    if (!PROFILE_ID_PATTERN.test(profileId)) return undefined;
    return this.listProfiles(userId).find((profile) => profile.id === profileId);
  }

  createProfile(
    userId: string,
    rawName: string,
    selection: string[] | "all",
    now: string,
  ): OAuthClientProfileSummary {
    const name = normalizeProfileName(rawName);
    if (selection !== "all") validateAgentIdList(selection);
    const profileId = "prf_" + randomUUID().replaceAll("-", "");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const countRow = this.db
        .prepare("SELECT COUNT(*) AS count FROM oauth_client_profiles WHERE user_id = ?")
        .get(userId) as { count: number } | undefined;
      if (Number(countRow?.count ?? 0) >= MAX_PROFILES_PER_USER) {
        throw new Error("Profile limit reached");
      }
      if (selection !== "all") assertOwnedActiveDevices(this.db, userId, selection);
      this.db
        .prepare(
          "INSERT INTO oauth_client_profiles (id, user_id, name, all_devices, created_at, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(profileId, userId, name, selection === "all" ? 1 : 0, now, now);
      if (selection !== "all") {
        const insert = this.db.prepare(
          "INSERT INTO oauth_profile_devices (profile_id, agent_id) VALUES (?, ?)",
        );
        for (const agentId of selection) insert.run(profileId, agentId);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const created = this.getProfile(userId, profileId);
    if (!created) throw new Error("Profile could not be loaded");
    return created;
  }

  /** Atomically update profile devices and advance grant revision on every attached active connection. */
  setProfileDevices(
    userId: string,
    profileId: string,
    selection: string[] | "all",
    now: string,
  ): OAuthClientProfileSummary {
    if (!PROFILE_ID_PATTERN.test(profileId)) throw new TypeError("Invalid profile ID");
    if (selection !== "all") validateAgentIdList(selection);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT 1 FROM oauth_client_profiles WHERE id = ? AND user_id = ?")
        .get(profileId, userId);
      if (!existing) throw new Error("AI profile not found");
      if (selection !== "all") assertOwnedActiveDevices(this.db, userId, selection);
      this.db.prepare("DELETE FROM oauth_profile_devices WHERE profile_id = ?").run(profileId);
      if (selection !== "all") {
        const insert = this.db.prepare(
          "INSERT INTO oauth_profile_devices (profile_id, agent_id) VALUES (?, ?)",
        );
        for (const agentId of selection) insert.run(profileId, agentId);
      }
      this.db
        .prepare(
          "UPDATE oauth_client_profiles SET all_devices = ?, updated_at = ? WHERE id = ? AND user_id = ?",
        )
        .run(selection === "all" ? 1 : 0, now, profileId, userId);
      this.db
        .prepare(
          "UPDATE oauth_connections SET device_grant_revision = device_grant_revision + 1 " +
            "WHERE user_id = ? AND profile_id = ? AND status = 'active' AND device_grant_revision < 9007199254740991",
        )
        .run(userId, profileId);
      enableStrictVisibilityAndRevokeLegacy(this.db, userId, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const updated = this.getProfile(userId, profileId);
    if (!updated) throw new Error("AI profile not found");
    return updated;
  }

  /**
   * Explicitly attach a connection to an owner's profile or detach it back to
   * standalone management (snapshotting its current effective devices on detach).
   */
  assignConnectionProfile(
    userId: string,
    connectionId: string,
    profileId: string | null,
    now: string,
  ): void {
    if (profileId !== null && !PROFILE_ID_PATTERN.test(profileId)) {
      throw new TypeError("Invalid profile ID");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const conn = this.db
        .prepare(
          "SELECT id, status, profile_id AS profileId FROM oauth_connections WHERE id = ? AND user_id = ?",
        )
        .get(connectionId, userId) as
        { id: string; status: string; profileId: string | null } | undefined;
      if (conn?.status !== "active") throw new Error("AI connection is not available");
      if (profileId !== null) {
        const profile = this.db
          .prepare("SELECT 1 FROM oauth_client_profiles WHERE id = ? AND user_id = ?")
          .get(profileId, userId);
        if (!profile) throw new Error("AI profile not found");
        // A shared profile replaces standalone authorization, not just its
        // interpretation. Never leave an obsolete grant for an older reader.
        this.db
          .prepare("DELETE FROM oauth_connection_devices WHERE connection_id = ?")
          .run(connectionId);
        this.db
          .prepare(
            "UPDATE oauth_connections SET profile_id = ?, all_devices = 0 WHERE id = ? AND user_id = ?",
          )
          .run(profileId, connectionId, userId);
      } else if (conn.profileId !== null) {
        const oldProfile = this.db
          .prepare(
            "SELECT all_devices AS allDevices FROM oauth_client_profiles WHERE id = ? AND user_id = ?",
          )
          .get(conn.profileId, userId) as { allDevices: number } | undefined;
        const allDevices = oldProfile?.allDevices === 1 ? 1 : 0;
        const snapshotIds =
          allDevices === 1 ? [] : this.listProfileDeviceIds(userId, conn.profileId, false);
        this.db
          .prepare("DELETE FROM oauth_connection_devices WHERE connection_id = ?")
          .run(connectionId);
        const insert = this.db.prepare(
          "INSERT INTO oauth_connection_devices (connection_id, agent_id) VALUES (?, ?)",
        );
        for (const agentId of snapshotIds) insert.run(connectionId, agentId);
        this.db
          .prepare(
            "UPDATE oauth_connections SET profile_id = NULL, all_devices = ? WHERE id = ? AND user_id = ?",
          )
          .run(allDevices, connectionId, userId);
      }
      completeOAuthDeviceGrantChange(this.db, userId, connectionId, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  deleteProfile(userId: string, profileId: string): "removed" | "active" | "missing" {
    if (!PROFILE_ID_PATTERN.test(profileId)) return "missing";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const exists = this.db
        .prepare("SELECT 1 FROM oauth_client_profiles WHERE id = ? AND user_id = ?")
        .get(profileId, userId);
      if (!exists) {
        this.db.exec("COMMIT");
        return "missing";
      }
      const inUse = this.db
        .prepare(
          "SELECT 1 FROM oauth_connections WHERE user_id = ? AND profile_id = ? AND status = 'active' LIMIT 1",
        )
        .get(userId, profileId);
      if (inUse) {
        this.db.exec("COMMIT");
        return "active";
      }
      this.db
        .prepare("DELETE FROM oauth_client_profiles WHERE id = ? AND user_id = ?")
        .run(profileId, userId);
      this.db.exec("COMMIT");
      return "removed";
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
