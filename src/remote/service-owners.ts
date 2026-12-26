export interface ServiceIdentity {
  provider?: string | undefined;
  githubLogin?: string | undefined;
  email?: string | undefined;
}

function allowlist(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** True when an account matches the configured service-owner allowlists. */
export function isServiceOwner(identity: ServiceIdentity | undefined): boolean {
  if (identity?.provider === "github" && identity.githubLogin) {
    return allowlist(process.env.SSH_MCP_DASHBOARD_OWNER_GITHUB_LOGINS).has(
      identity.githubLogin.toLowerCase(),
    );
  }
  if (identity?.provider === "google" && identity.email) {
    return allowlist(process.env.SSH_MCP_DASHBOARD_OWNER_GOOGLE_EMAILS).has(
      identity.email.toLowerCase(),
    );
  }
  return false;
}
