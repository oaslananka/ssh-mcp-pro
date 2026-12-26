import type { DatabaseSync } from "node:sqlite";

export interface HistoryCutoffs {
  /** Clear request arguments and results of actions issued before this time. */
  contentBefore: string;
  /** Delete action rows and audit events recorded before this time. */
  historyBefore: string;
}

/** Enforce the published retention periods for commands, results and activity. */
export function pruneHistory(db: DatabaseSync, cutoffs: HistoryCutoffs): void {
  db.prepare("DELETE FROM actions WHERE issued_at < ?").run(cutoffs.historyBefore);
  db.prepare("DELETE FROM audit_events WHERE created_at < ?").run(cutoffs.historyBefore);
  db.prepare(
    `UPDATE actions SET args_json = '{}', result_json = NULL
     WHERE issued_at < ? AND (args_json <> '{}' OR result_json IS NOT NULL)`,
  ).run(cutoffs.contentBefore);
}

/**
 * Delete OAuth client registrations nobody ever signed in with. Registration is
 * unauthenticated, so abandoned rows would otherwise fill the client limit and
 * block new AI apps. Clients with a connection, token or code are always kept.
 */
export function pruneUnusedOAuthClients(
  db: DatabaseSync,
  createdBefore: string,
  signingIn: ReadonlySet<string>,
): void {
  const unused = db
    .prepare(
      `SELECT client_id AS clientId FROM oauth_clients AS c
       WHERE c.created_at < ?
         AND NOT EXISTS (SELECT 1 FROM oauth_connections AS n WHERE n.client_id = c.client_id)
         AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens AS t WHERE t.client_id = c.client_id)
         AND NOT EXISTS (SELECT 1 FROM oauth_authorization_codes AS a WHERE a.client_id = c.client_id)`,
    )
    .all(createdBefore) as Array<{ clientId: string }>;
  const remove = db.prepare("DELETE FROM oauth_clients WHERE client_id = ?");
  for (const { clientId } of unused) {
    if (!signingIn.has(clientId)) remove.run(clientId);
  }
}
