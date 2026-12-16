import type { RemoteAgentRecord } from "./types.js";
import { parseJson, rowString, optionalRowString } from "./store-row-values.js";

export function agentFromRow(row: Record<string, unknown>): RemoteAgentRecord {
  return {
    id: rowString(row, "id"),
    userId: rowString(row, "user_id"),
    alias: rowString(row, "alias"),
    status: rowString(row, "status") as RemoteAgentRecord["status"],
    publicKey: optionalRowString(row, "public_key"),
    profile: rowString(row, "profile") as RemoteAgentRecord["profile"],
    policy: parseJson(rowString(row, "policy_json")),
    policyVersion: Number(row["policy_version"] ?? 1),
    hostMetadata: optionalRowString(row, "host_metadata_json")
      ? parseJson(optionalRowString(row, "host_metadata_json") ?? "{}")
      : undefined,
    lastSeenAt: optionalRowString(row, "last_seen_at"),
    createdAt: rowString(row, "created_at"),
    updatedAt: rowString(row, "updated_at"),
  };
}
