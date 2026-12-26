import type { DatabaseSync } from "node:sqlite";
import type { ActionRecord } from "./types.js";

/** The content columns predate the current schema and always stay empty. */
export function insertAction(db: DatabaseSync, action: ActionRecord): void {
  db.prepare(
    `INSERT INTO actions
         (id, user_id, agent_id, tool, capability, args_json, status, issued_at, deadline, completed_at, error_code)
         VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?)`,
  ).run(
    action.id,
    action.userId,
    action.agentId,
    action.tool,
    action.capability,
    action.status,
    action.issuedAt,
    action.deadline,
    action.completedAt ?? null,
    action.errorCode ?? null,
  );
}

export function updateAction(db: DatabaseSync, action: ActionRecord): void {
  db.prepare(
    `UPDATE actions
         SET status = ?, completed_at = ?, error_code = ?
         WHERE id = ?`,
  ).run(action.status, action.completedAt ?? null, action.errorCode ?? null, action.id);
}
