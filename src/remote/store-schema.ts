import type { DatabaseSync } from "node:sqlite";

/** Initialize remote storage with the existing, backward-compatible schema. */
export function migrateRemoteStoreSchema(db: DatabaseSync): void {
  const userColumns = (db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>).map(
    (c) => c.name,
  );

  if (userColumns.length > 0 && !userColumns.includes("google_id")) {
    db.exec(`
        CREATE TABLE users_migrated (
          id TEXT PRIMARY KEY,
          github_id TEXT,
          github_login TEXT,
          google_id TEXT,
          email TEXT,
          display_name TEXT NOT NULL DEFAULT '',
          provider TEXT NOT NULL DEFAULT 'github',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO users_migrated (id, github_id, github_login, display_name, provider, created_at, updated_at)
          SELECT id, github_id, github_login, github_login, 'github', created_at, updated_at FROM users;
        DROP TABLE users;
        ALTER TABLE users_migrated RENAME TO users;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_github_id ON users(github_id) WHERE github_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id) WHERE google_id IS NOT NULL;
      `);
  } else if (userColumns.length === 0) {
    db.exec(`
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          github_id TEXT,
          github_login TEXT,
          google_id TEXT,
          email TEXT,
          display_name TEXT NOT NULL DEFAULT '',
          provider TEXT NOT NULL DEFAULT 'github',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_github_id ON users(github_id) WHERE github_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id) WHERE google_id IS NOT NULL;
      `);
  }

  db.exec(`
      CREATE TABLE IF NOT EXISTS dashboard_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_dashboard_sessions_expiry ON dashboard_sessions(expires_at);

      CREATE TABLE IF NOT EXISTS oauth_clients (
        id TEXT PRIMARY KEY,
        client_id TEXT UNIQUE NOT NULL,
        client_name TEXT,
        redirect_uris TEXT NOT NULL,
        grant_types TEXT NOT NULL,
        response_types TEXT NOT NULL,
        token_endpoint_auth_method TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
        id TEXT PRIMARY KEY,
        code_hash TEXT UNIQUE NOT NULL,
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        family_id TEXT NOT NULL,
        client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_oauth_refresh_expiry ON oauth_refresh_tokens(expires_at);
      CREATE INDEX IF NOT EXISTS idx_oauth_refresh_family ON oauth_refresh_tokens(family_id);

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        alias TEXT NOT NULL,
        status TEXT NOT NULL,
        public_key TEXT,
        profile TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        policy_version INTEGER NOT NULL DEFAULT 1,
        host_metadata_json TEXT,
        last_seen_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(user_id, alias)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_enrollment_tokens (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      -- Daily totals only: no account, device or address.
      CREATE TABLE IF NOT EXISTS setup_counts (
        day TEXT NOT NULL,
        step TEXT NOT NULL,
        total INTEGER NOT NULL,
        PRIMARY KEY(day, step)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS actions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        capability TEXT NOT NULL,
        args_json TEXT NOT NULL,
        status TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        deadline TEXT NOT NULL,
        completed_at TEXT,
        result_json TEXT,
        error_code TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS oauth_connections (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_oauth_connections_owner ON oauth_connections(user_id, client_id);

      CREATE TABLE IF NOT EXISTS browser_profiles (
        browser_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
        family TEXT NOT NULL,
        computer_id TEXT REFERENCES agents(id) ON DELETE SET NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS browser_preferences (
        connection_id TEXT NOT NULL REFERENCES oauth_connections(id) ON DELETE CASCADE,
        computer_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        family TEXT NOT NULL,
        browser_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        PRIMARY KEY(connection_id,computer_id,family)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS oauth_connection_devices (
        connection_id TEXT NOT NULL REFERENCES oauth_connections(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        PRIMARY KEY(connection_id, agent_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_oauth_connection_devices_agent ON oauth_connection_devices(agent_id);

      CREATE TABLE IF NOT EXISTS oauth_visibility_users (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        enabled_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS oauth_client_profiles (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        all_devices INTEGER NOT NULL DEFAULT 0 CHECK(all_devices IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(user_id, name)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_oauth_client_profiles_user ON oauth_client_profiles(user_id);

      CREATE TABLE IF NOT EXISTS oauth_profile_devices (
        profile_id TEXT NOT NULL REFERENCES oauth_client_profiles(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        PRIMARY KEY(profile_id, agent_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        agent_id TEXT,
        action_id TEXT,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
    `);
  for (const table of ["oauth_authorization_codes", "oauth_refresh_tokens"]) {
    const columns = new Set(
      (db.prepare("PRAGMA table_info(" + table + ")").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!columns.has("connection_id")) {
      db.exec("ALTER TABLE " + table + " ADD COLUMN connection_id TEXT");
    }
  }
  const codeColumns = new Set(
    (
      db.prepare("PRAGMA table_info(oauth_authorization_codes)").all() as Array<{ name: string }>
    ).map((column) => column.name),
  );
  if (!codeColumns.has("connection_intent")) {
    db.exec("ALTER TABLE oauth_authorization_codes ADD COLUMN connection_intent TEXT");
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_oauth_codes_connection ON oauth_authorization_codes(connection_id, user_id)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_oauth_refresh_connection ON oauth_refresh_tokens(connection_id, user_id)",
  );
  // The owner's account list runs several per-user subqueries over these tables.
  // Without these indexes every row of a page scans the whole table.
  db.exec("CREATE INDEX IF NOT EXISTS idx_actions_user_issued ON actions(user_id, issued_at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_actions_issued ON actions(issued_at)");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_audit_events_user_type ON audit_events(user_id, event_type, created_at)",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at)");
  const connectionColumns = new Set(
    (db.prepare("PRAGMA table_info(oauth_connections)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
  if (!connectionColumns.has("device_grant_revision")) {
    db.exec(
      "ALTER TABLE oauth_connections ADD COLUMN device_grant_revision INTEGER NOT NULL DEFAULT 0 CHECK(device_grant_revision >= 0)",
    );
  }
  // 1 = every current and future device of the account, instead of explicit rows.
  if (!connectionColumns.has("all_devices")) {
    db.exec(
      "ALTER TABLE oauth_connections ADD COLUMN all_devices INTEGER NOT NULL DEFAULT 0 CHECK(all_devices IN (0, 1))",
    );
  }
  // Optional owner-confirmed shared device profile; credentials and revocation remain independent.
  if (!connectionColumns.has("profile_id")) {
    db.exec(
      "ALTER TABLE oauth_connections ADD COLUMN profile_id TEXT REFERENCES oauth_client_profiles(id) ON DELETE SET NULL",
    );
  }
  // Reversible account block set by a service owner; NULL means active.
  const accountColumns = new Set(
    (db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
  if (!accountColumns.has("suspended_at")) {
    db.exec("ALTER TABLE users ADD COLUMN suspended_at TEXT");
  }
  if (!accountColumns.has("suspended_reason")) {
    db.exec("ALTER TABLE users ADD COLUMN suspended_reason TEXT");
  }
  migrateShellToolSetting(db);
  removeShadowedStandaloneGrants(db);
}

/** Remove obsolete fallback grants without changing current effective authorization. */
function removeShadowedStandaloneGrants(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      "DELETE FROM oauth_connection_devices WHERE connection_id IN " +
        "(SELECT id FROM oauth_connections WHERE profile_id IS NOT NULL OR all_devices = 1)",
    );
    db.exec(
      "UPDATE oauth_connections SET all_devices = 0 WHERE profile_id IS NOT NULL AND all_devices = 1",
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Shell tools are opt-in per account. Accounts that already hold a shell or
 * sudo grant when the setting is introduced keep them, so existing AI
 * connections continue to work unchanged.
 */
function migrateShellToolSetting(db: DatabaseSync): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'shell_tool_users'")
    .get();
  if (exists) return;
  db.exec(`
    CREATE TABLE shell_tool_users (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      enabled_at TEXT NOT NULL
    ) STRICT;
  `);
  db.prepare(
    "INSERT OR IGNORE INTO shell_tool_users (user_id, enabled_at) " +
      "SELECT DISTINCT user_id, ? FROM oauth_refresh_tokens WHERE revoked_at IS NULL " +
      "AND (' ' || scope || ' ' LIKE '% shell:exec %' OR ' ' || scope || ' ' LIKE '% sudo:exec %')",
  ).run(new Date().toISOString());
}
