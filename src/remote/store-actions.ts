import type { DatabaseSync } from "node:sqlite";
import type { ActionRecord } from "./types.js";

export function insertAction(db: DatabaseSync, action: ActionRecord): void {
  db.prepare(
    `INSERT INTO actions
         (id, user_id, agent_id, tool, capability, args_json, status, issued_at, deadline, completed_at, result_json, error_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    action.id,
    action.userId,
    action.agentId,
    action.tool,
    action.capability,
    JSON.stringify(action.args),
    action.status,
    action.issuedAt,
    action.deadline,
    action.completedAt ?? null,
    action.result ? JSON.stringify(action.result) : null,
    action.errorCode ?? null,
  );
}

export function updateAction(db: DatabaseSync, action: ActionRecord): void {
  db.prepare(
    `UPDATE actions
         SET status = ?, completed_at = ?, result_json = ?, error_code = ?
         WHERE id = ?`,
  ).run(
    action.status,
    action.completedAt ?? null,
    action.result ? JSON.stringify(action.result) : null,
    action.errorCode ?? null,
    action.id,
  );
}
