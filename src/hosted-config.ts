import path from "node:path";
import { inspectHostedData } from "./hosted-data.js";

function requireSetting(value: string | undefined, name: string): string {
  if (!value?.trim() || value.trim() !== value) throw new Error(name + " is missing or invalid");
  return value;
}

function expectSetting(value: string | undefined, name: string, expected: string): void {
  if (requireSetting(value, name) !== expected) throw new Error(name + " is invalid");
}

function isEnabled(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").toLowerCase());
}

function hasList(value: string | undefined): boolean {
  return (value ?? "").split(/[,\n]/u).some((item) => item.trim().length > 0);
}

type ProviderSettings = {
  name: "GITHUB" | "GOOGLE";
  clientId: string | undefined;
  clientSecret: string | undefined;
  callback: string | undefined;
  allowed: boolean;
};

function hasProvider(provider: ProviderSettings, base: string): boolean {
  const { name, clientId, clientSecret, callback, allowed } = provider;
  if (!clientId && !clientSecret) return false;
  requireSetting(clientId, name + "_CLIENT_ID");
  requireSetting(clientSecret, name + "_CLIENT_SECRET");
  expectSetting(callback, name + "_CALLBACK_URL", base + "/oauth/callback/" + name.toLowerCase());
  if (!allowed) throw new Error(name + " requires an explicit account allowlist");
  return true;
}

function validateNetwork(env: NodeJS.ProcessEnv, container: boolean): string {
  expectSetting(env.NODE_ENV, "NODE_ENV", "production");
  expectSetting(
    env.SSH_MCP_REMOTE_AGENT_CONTROL_PLANE,
    "SSH_MCP_REMOTE_AGENT_CONTROL_PLANE",
    "true",
  );
  expectSetting(env.SSH_MCP_HTTP_HOST, "SSH_MCP_HTTP_HOST", container ? "0.0.0.0" : "127.0.0.1");
  const port = requireSetting(env.SSH_MCP_HTTP_PORT, "SSH_MCP_HTTP_PORT");
  if (!/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535 || (env.PORT && env.PORT !== port)) {
    throw new Error("SSH_MCP_HTTP_PORT is invalid or conflicts with PORT");
  }

  const base = requireSetting(env.PUBLIC_BASE_URL, "PUBLIC_BASE_URL");
  const parsed = URL.parse(base);
  if (parsed?.protocol !== "https:" || parsed.origin !== base) {
    throw new Error("PUBLIC_BASE_URL must be an HTTPS origin without a trailing slash");
  }
  expectSetting(env.MCP_RESOURCE_URL, "MCP_RESOURCE_URL", base + "/mcp");
  const origins = requireSetting(env.SSH_MCP_HTTP_ALLOWED_ORIGINS, "SSH_MCP_HTTP_ALLOWED_ORIGINS")
    .split(/[,\n]/u)
    .map((v) => v.trim());
  if (!origins.includes(base)) {
    throw new Error("SSH_MCP_HTTP_ALLOWED_ORIGINS must include the public origin");
  }
  if (
    isEnabled(env.SSH_MCP_ENABLE_LEGACY_SSE) ||
    isEnabled(env.SSH_MCP_REMOTE_AGENT_MCP_PASSTHROUGH)
  ) {
    throw new Error(
      "Hosted deployment requires the authenticated remote MCP endpoint without legacy SSE",
    );
  }
  return base;
}

function validateProviders(env: NodeJS.ProcessEnv, base: string): void {
  const accountPolicy = requireSetting(env.AUTH_ALLOW_ALL_USERS, "AUTH_ALLOW_ALL_USERS");
  if (accountPolicy !== "true" && accountPolicy !== "false") {
    throw new Error("AUTH_ALLOW_ALL_USERS must be true or false");
  }
  const publicRegistration = accountPolicy === "true";
  const github = hasProvider(
    {
      name: "GITHUB",
      clientId: env.GITHUB_CLIENT_ID,
      clientSecret: env.GITHUB_CLIENT_SECRET,
      callback: env.GITHUB_CALLBACK_URL,
      allowed:
        publicRegistration ||
        hasList(env.AUTH_ALLOWED_GITHUB_IDS) ||
        hasList(env.AUTH_ALLOWED_GITHUB_LOGINS),
    },
    base,
  );
  const google = hasProvider(
    {
      name: "GOOGLE",
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      callback: env.GOOGLE_CALLBACK_URL,
      allowed:
        publicRegistration ||
        hasList(env.AUTH_ALLOWED_GOOGLE_EMAILS) ||
        hasList(env.AUTH_ALLOWED_GOOGLE_SUB_IDS),
    },
    base,
  );
  if (!github && !google) throw new Error("Configure at least one OAuth identity provider");
}

function dataPaths(env: NodeJS.ProcessEnv, container: boolean) {
  const url = requireSetting(env.DATABASE_URL, "DATABASE_URL");
  if (!url.startsWith("file:"))
    throw new Error("DATABASE_URL must reference a persistent SQLite file");
  const database = path.resolve(url.slice(5));
  const directory = path.dirname(database);
  const controlKey = path.resolve(
    requireSetting(env.CONTROL_PLANE_SIGNING_KEY_PATH, "CONTROL_PLANE_SIGNING_KEY_PATH"),
  );
  const jwtKey = path.resolve(requireSetting(env.JWT_SIGNING_KEY_PATH, "JWT_SIGNING_KEY_PATH"));
  if (
    database !== path.join(directory, "sshautomator.db") ||
    controlKey !== path.join(directory, "control-plane-ed25519.json") ||
    jwtKey !== path.join(directory, "jwt-ed25519.json")
  ) {
    throw new Error(
      "Hosted database and signing keys must use the canonical names in one directory",
    );
  }
  if (container && directory !== "/app/data")
    throw new Error("Container data must be under /app/data");
  return { directory, database, controlKey, jwtKey };
}

function validateData(env: NodeJS.ProcessEnv, container: boolean): void {
  const state = inspectHostedData(dataPaths(env, container));
  if (state.present === 3) return;
  if (state.present !== 0)
    throw new Error("Incomplete hosted data; restore the database and both signing keys together");
  if (!state.empty) throw new Error("Fresh initialization requires an empty data directory");
  if (env.SSH_MCP_HOSTED_INITIALIZE_DATA !== "true") {
    throw new Error(
      "Hosted data is missing; restore verified data or explicitly authorize fresh initialization",
    );
  }
}

/** Validate the explicit hosted deployment profile without changing any data. */
export function validateHostedConfig(env: NodeJS.ProcessEnv, container: boolean): void {
  const base = validateNetwork(env, container);
  validateProviders(env, base);
  validateData(env, container);
}
