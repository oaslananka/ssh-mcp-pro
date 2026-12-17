import type { DatabaseSync } from "node:sqlite";
import type { AuditEvent } from "./types.js";
import { parseJson, rowString, optionalRowString } from "./store-row-values.js";

export function insertAudit(db: DatabaseSync, event: AuditEvent): void {
  db.prepare(
    `INSERT INTO audit_events
         (id, user_id, agent_id, action_id, event_type, severity, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.id,
    event.userId ?? null,
    event.agentId ?? null,
    event.actionId ?? null,
    event.eventType,
    event.severity,
    JSON.stringify(event.metadata),
    event.createdAt,
  );
}

export function listAudit(
  db: DatabaseSync,
  userId: string,
  agentId: string | undefined,
  limit: number,
): AuditEvent[] {
  const safeLimit = Math.min(Math.max(limit, 1), 200);
  const rows = agentId
    ? (db
        .prepare(
          "SELECT * FROM audit_events WHERE user_id = ? AND agent_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .all(userId, agentId, safeLimit) as Record<string, unknown>[])
    : (db
        .prepare("SELECT * FROM audit_events WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(userId, safeLimit) as Record<string, unknown>[]);
  return rows.map((row) => ({
    id: rowString(row, "id"),
    userId: optionalRowString(row, "user_id"),
    agentId: optionalRowString(row, "agent_id"),
    actionId: optionalRowString(row, "action_id"),
    eventType: rowString(row, "event_type"),
    severity: rowString(row, "severity") as AuditEvent["severity"],
    metadata: parseJson(rowString(row, "metadata_json")),
    createdAt: rowString(row, "created_at"),
  }));
}
