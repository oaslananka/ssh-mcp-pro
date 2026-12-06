import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { validateHostedConfig } from "../../src/hosted-config.js";
import { ensurePemKeyPair } from "../../src/remote/crypto.js";
import { RemoteStore } from "../../src/remote/store.js";
import { privateLeaseFixture } from "../helpers/private-supervisor-fixture.js";

describe("portable hosted configuration", () => {
  let directory: string;
  let database: string;
  let controlKey: string;
  let jwtKey: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    directory = path.resolve("data", "hosted-test-unused");
    env = {
      NODE_ENV: "production",
      SSH_MCP_REMOTE_AGENT_CONTROL_PLANE: "true",
      AUTH_ALLOW_ALL_USERS: "false",
      SSH_MCP_HTTP_HOST: "127.0.0.1",
      SSH_MCP_HTTP_PORT: "3000",
      PUBLIC_BASE_URL: "https://hosted.example.invalid",
      MCP_RESOURCE_URL: "https://hosted.example.invalid/mcp",
      SSH_MCP_HTTP_ALLOWED_ORIGINS: "https://hosted.example.invalid,https://chatgpt.com",
      GITHUB_CLIENT_ID: "fixture-client",
      GITHUB_CLIENT_SECRET: randomUUID(),
      GITHUB_CALLBACK_URL: "https://hosted.example.invalid/oauth/callback/github",
      AUTH_ALLOWED_GITHUB_LOGINS: "fixture-user",
      SSH_MCP_HOSTED_INITIALIZE_DATA: "false",
    };
    setPaths(directory);
  });

  function setPaths(root: string): void {
    database = path.join(root, "sshautomator.db");
    controlKey = path.join(root, "control-plane-ed25519.json");
    jwtKey = path.join(root, "jwt-ed25519.json");
    env.DATABASE_URL = "file:" + database;
    env.CONTROL_PLANE_SIGNING_KEY_PATH = controlKey;
    env.JWT_SIGNING_KEY_PATH = jwtKey;
  }

  function provision(): void {
    directory = privateLeaseFixture("ssh-hosted-test-");
    setPaths(directory);
  }

  afterEach(() => {
    if (path.basename(directory).startsWith("ssh-hosted-test-")) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("requires explicit fresh initialization without creating data during validation", () => {
    provision();
    expect(() => validateHostedConfig(env, false)).toThrow("Hosted data is missing");
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    expect(() => validateHostedConfig(env, false)).not.toThrow();
    expect(existsSync(database)).toBe(false);
    expect(existsSync(controlKey)).toBe(false);
    expect(existsSync(jwtKey)).toBe(false);
  }, 30_000);

  test("accepts an existing complete data set without initialization", () => {
    provision();
    new RemoteStore(database).close();
    ensurePemKeyPair(controlKey);
    ensurePemKeyPair(jwtKey);
    expect(() => validateHostedConfig(env, false)).not.toThrow();
  }, 30_000);

  test("rejects partial or nonempty unexpected data even when initialization is enabled", () => {
    provision();
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    const legacyDatabase = path.join(directory, "ssh-mcp-pro.db");
    new RemoteStore(legacyDatabase).close();
    expect(() => validateHostedConfig(env, false)).toThrow("empty data directory");
    new RemoteStore(database).close();
    expect(() => validateHostedConfig(env, false)).toThrow("Incomplete hosted data");
  }, 30_000);

  test("rejects incompatible data paths", () => {
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    env.DATABASE_URL = "file:" + path.join(directory, "wrong.db");
    expect(() => validateHostedConfig(env, false)).toThrow("canonical names");
    env.DATABASE_URL = ":memory:";
    expect(() => validateHostedConfig(env, false)).toThrow("persistent SQLite");
  });

  test("rejects a directory in place of the required database", () => {
    provision();
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    ensurePemKeyPair(path.join(database, "fixture.json"));
    expect(() => validateHostedConfig(env, false)).toThrow("inaccessible or invalid");
  }, 30_000);

  test("requires a provisioned private data directory", () => {
    provision();
    setPaths(path.join(directory, "missing"));
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    expect(() => validateHostedConfig(env, false)).toThrow("provision private storage first");
  }, 30_000);

  test.each([
    ["production mode", { NODE_ENV: "development" }, "NODE_ENV"],
    [
      "control plane",
      { SSH_MCP_REMOTE_AGENT_CONTROL_PLANE: "false" },
      "SSH_MCP_REMOTE_AGENT_CONTROL_PLANE",
    ],
    ["account policy", { AUTH_ALLOW_ALL_USERS: "yes" }, "AUTH_ALLOW_ALL_USERS"],
    ["missing account policy", { AUTH_ALLOW_ALL_USERS: "" }, "AUTH_ALLOW_ALL_USERS"],
    ["bind address", { SSH_MCP_HTTP_HOST: "0.0.0.0" }, "SSH_MCP_HTTP_HOST"],
    ["port", { SSH_MCP_HTTP_PORT: "65536" }, "SSH_MCP_HTTP_PORT"],
    ["port conflict", { PORT: "3001" }, "SSH_MCP_HTTP_PORT"],
    ["HTTPS", { PUBLIC_BASE_URL: "http://hosted.example.invalid" }, "PUBLIC_BASE_URL"],
    ["origin path", { PUBLIC_BASE_URL: "https://hosted.example.invalid/path" }, "PUBLIC_BASE_URL"],
    [
      "MCP resource",
      { MCP_RESOURCE_URL: "https://different.example.invalid/mcp" },
      "MCP_RESOURCE_URL",
    ],
    [
      "allowed origins",
      { SSH_MCP_HTTP_ALLOWED_ORIGINS: "https://different.example.invalid" },
      "SSH_MCP_HTTP_ALLOWED_ORIGINS",
    ],
    ["legacy SSE", { SSH_MCP_ENABLE_LEGACY_SSE: "yes" }, "without legacy SSE"],
    ["MCP passthrough", { SSH_MCP_REMOTE_AGENT_MCP_PASSTHROUGH: "true" }, "without legacy SSE"],
    ["provider secret", { GITHUB_CLIENT_SECRET: "" }, "GITHUB_CLIENT_SECRET"],
    [
      "provider callback",
      { GITHUB_CALLBACK_URL: "https://different.example.invalid/oauth/callback/github" },
      "GITHUB_CALLBACK_URL",
    ],
    ["provider allowlist", { AUTH_ALLOWED_GITHUB_LOGINS: "" }, "explicit account allowlist"],
  ] as const)("rejects invalid %s", (_label, override, message) => {
    expect(() => validateHostedConfig({ ...env, ...override }, false)).toThrow(message);
  });

  test("rejects missing providers and accepts an explicitly configured Google provider", () => {
    provision();
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    delete env.GITHUB_CLIENT_ID;
    delete env.GITHUB_CLIENT_SECRET;
    expect(() => validateHostedConfig(env, false)).toThrow("at least one OAuth");
    env.GOOGLE_CLIENT_ID = "fixture-google-client";
    env.GOOGLE_CLIENT_SECRET = randomUUID();
    env.GOOGLE_CALLBACK_URL = env.PUBLIC_BASE_URL + "/oauth/callback/google";
    expect(() => validateHostedConfig(env, false)).toThrow("explicit account allowlist");
    env.AUTH_ALLOWED_GOOGLE_SUB_IDS = "fixture-sub";
    expect(() => validateHostedConfig(env, false)).not.toThrow();
  }, 30_000);

  test("allows explicit public registration with both fully configured OAuth providers", () => {
    provision();
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    env.AUTH_ALLOW_ALL_USERS = "true";
    delete env.AUTH_ALLOWED_GITHUB_LOGINS;
    env.GOOGLE_CLIENT_ID = "fixture-google-client";
    env.GOOGLE_CLIENT_SECRET = randomUUID();
    env.GOOGLE_CALLBACK_URL = env.PUBLIC_BASE_URL + "/oauth/callback/google";
    expect(() => validateHostedConfig(env, false)).not.toThrow();
    env.GOOGLE_CLIENT_SECRET = "";
    expect(() => validateHostedConfig(env, false)).toThrow("GOOGLE_CLIENT_SECRET");
    delete env.GOOGLE_CLIENT_ID;
    expect(() => validateHostedConfig(env, false)).not.toThrow();
    delete env.GITHUB_CLIENT_ID;
    delete env.GITHUB_CLIENT_SECRET;
    expect(() => validateHostedConfig(env, false)).toThrow("at least one OAuth");
  }, 30_000);

  test("container configuration must use its designated bind address and volume", () => {
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    expect(() => validateHostedConfig(env, true)).toThrow("SSH_MCP_HTTP_HOST");
    env.SSH_MCP_HTTP_HOST = "0.0.0.0";
    expect(() => validateHostedConfig(env, true)).toThrow("Container data must be under /app/data");
  });
});
