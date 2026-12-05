import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";

function requireSetting(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value || value.trim() !== value) throw new Error(name + " is missing or invalid");
  return value;
}

function expectSetting(env: NodeJS.ProcessEnv, name: string, expected: string): void {
  if (requireSetting(env, name) !== expected) throw new Error(name + " is invalid");
}

function isEnabled(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").toLowerCase());
}

function hasList(value: string | undefined): boolean {
  return (value ?? "").split(/[,\n]/u).some((item) => item.trim().length > 0);
}

function hasProvider(env: NodeJS.ProcessEnv, provider: "GITHUB" | "GOOGLE", base: string): boolean {
  const clientId = env[provider + "_CLIENT_ID"];
  const secret = env[provider + "_CLIENT_SECRET"];
  if (!clientId && !secret) return false;
  requireSetting(env, provider + "_CLIENT_ID");
  requireSetting(env, provider + "_CLIENT_SECRET");
  expectSetting(
    env,
    provider + "_CALLBACK_URL",
    base + "/oauth/callback/" + provider.toLowerCase(),
  );
  const allowed =
    provider === "GITHUB"
      ? hasList(env.AUTH_ALLOWED_GITHUB_IDS) || hasList(env.AUTH_ALLOWED_GITHUB_LOGINS)
      : hasList(env.AUTH_ALLOWED_GOOGLE_EMAILS) || hasList(env.AUTH_ALLOWED_GOOGLE_SUB_IDS);
  if (!allowed) throw new Error(provider + " requires an explicit account allowlist");
  return true;
}

function regularFileExists(file: string): boolean {
  try {
    if (!lstatSync(file).isFile()) throw new Error("Hosted data requires regular files");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    // Never include filesystem paths or environment values in diagnostics.
    throw new Error("Hosted data file is inaccessible or invalid");
  }
}

/** Validate the explicit hosted deployment profile without changing any data. */
export function validateHostedConfig(env: NodeJS.ProcessEnv, container: boolean): void {
  expectSetting(env, "NODE_ENV", "production");
  expectSetting(env, "SSH_MCP_REMOTE_AGENT_CONTROL_PLANE", "true");
  expectSetting(env, "AUTH_ALLOW_ALL_USERS", "false");
  expectSetting(env, "SSH_MCP_HTTP_HOST", container ? "0.0.0.0" : "127.0.0.1");
  const port = requireSetting(env, "SSH_MCP_HTTP_PORT");
  if (!/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535 || (env.PORT && env.PORT !== port)) {
    throw new Error("SSH_MCP_HTTP_PORT is invalid or conflicts with PORT");
  }

  const base = requireSetting(env, "PUBLIC_BASE_URL");
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== "https:" || parsed.origin !== base) throw new Error();
  } catch {
    throw new Error("PUBLIC_BASE_URL must be an HTTPS origin without a trailing slash");
  }
  expectSetting(env, "MCP_RESOURCE_URL", base + "/mcp");
  const origins = requireSetting(env, "SSH_MCP_HTTP_ALLOWED_ORIGINS")
    .split(/[,\n]/u)
    .map((v) => v.trim());
  if (!origins.includes(base))
    throw new Error("SSH_MCP_HTTP_ALLOWED_ORIGINS must include the public origin");
  if (
    isEnabled(env.SSH_MCP_ENABLE_LEGACY_SSE) ||
    isEnabled(env.SSH_MCP_REMOTE_AGENT_MCP_PASSTHROUGH)
  ) {
    throw new Error(
      "Hosted deployment requires the authenticated remote MCP endpoint without legacy SSE",
    );
  }
  const github = hasProvider(env, "GITHUB", base);
  const google = hasProvider(env, "GOOGLE", base);
  if (!github && !google) throw new Error("Configure at least one OAuth identity provider");

  const database = requireSetting(env, "DATABASE_URL");
  if (!database.startsWith("file:"))
    throw new Error("DATABASE_URL must reference a persistent SQLite file");
  const files = [
    path.resolve(database.slice(5)),
    path.resolve(requireSetting(env, "CONTROL_PLANE_SIGNING_KEY_PATH")),
    path.resolve(requireSetting(env, "JWT_SIGNING_KEY_PATH")),
  ];
  const directory = path.dirname(files[0]!);
  const names = ["sshautomator.db", "control-plane-ed25519.json", "jwt-ed25519.json"];
  if (
    files.some((file, i) => path.dirname(file) !== directory || path.basename(file) !== names[i])
  ) {
    throw new Error(
      "Hosted database and signing keys must use the canonical names in one directory",
    );
  }
  if (container && directory !== "/app/data")
    throw new Error("Container data must be under /app/data");

  let contents: string[] = [];
  try {
    if (!lstatSync(directory).isDirectory()) throw new Error();
    contents = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("Hosted data directory is inaccessible or invalid");
    }
  }

  const present = files.map(regularFileExists);
  if (present.every(Boolean)) return;
  if (present.some(Boolean))
    throw new Error("Incomplete hosted data; restore the database and both signing keys together");
  if (contents.length > 0) throw new Error("Fresh initialization requires an empty data directory");
  if (env.SSH_MCP_HOSTED_INITIALIZE_DATA !== "true") {
    throw new Error(
      "Hosted data is missing; restore verified data or explicitly authorize fresh initialization",
    );
  }
}
