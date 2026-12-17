import type { DatabaseSync } from "node:sqlite";
export type Link = { family: string; computerId: string | null };

export class BrowserProfiles {
  constructor(private readonly db: DatabaseSync) {}

  get(owner: string, id: string): Link {
    const row = this.db
      .prepare(
        `SELECT family, c.id AS computerId FROM browser_profiles p
      JOIN agents b ON b.id=p.browser_id LEFT JOIN agents c ON c.id=p.computer_id
      AND c.user_id=b.user_id AND c.status <> 'revoked'
      WHERE b.user_id=? AND b.id=?`,
      )
      .get(owner, id);
    return {
      family: String(row?.family ?? "Browser"),
      computerId: row?.computerId ? String(row.computerId) : null,
    };
  }

  save(id: string, link: Link) {
    this.db
      .prepare(
        `INSERT INTO browser_profiles(browser_id,family,computer_id) VALUES(?,?,?)
      ON CONFLICT(browser_id) DO UPDATE SET computer_id=excluded.computer_id, family=excluded.family`,
      )
      .run(id, link.family, link.computerId);
  }

  preferred(connection: string, computer: string, family: string) {
    return this.db
      .prepare(
        `SELECT browser_id FROM browser_preferences
      WHERE connection_id=? AND computer_id=? AND family=?`,
      )
      .get(connection, computer, family)?.browser_id;
  }

  prefer(connection: string, computer: string, family: string, browser: string) {
    this.db
      .prepare(
        `INSERT INTO browser_preferences(connection_id,computer_id,family,browser_id)
      VALUES(?,?,?,?) ON CONFLICT(connection_id,computer_id,family) DO UPDATE SET browser_id=excluded.browser_id`,
      )
      .run(connection, computer, family, browser);
  }
}
