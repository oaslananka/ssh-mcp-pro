import type { DatabaseSync } from "node:sqlite";

/**
 * Delete action rows, audit events and setup totals from before this time. Also clear any
 * request arguments and results that an earlier version stored, whatever their age.
 */
export function pruneHistory(db: DatabaseSync, historyBefore: string): void {
  db.prepare("DELETE FROM actions WHERE issued_at < ?").run(historyBefore);
  db.prepare("DELETE FROM audit_events WHERE created_at < ?").run(historyBefore);
  db.prepare("DELETE FROM setup_counts WHERE day < ?").run(historyBefore.slice(0, 10));
  db.exec(
    `UPDATE actions SET args_json = '{}', result_json = NULL
     WHERE args_json <> '{}' OR result_json IS NOT NULL`,
  );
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
