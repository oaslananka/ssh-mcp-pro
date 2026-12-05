import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { validateHostedConfig } from "../../src/hosted-config.js";

describe("portable hosted configuration", () => {
  let directory: string;
  let env: NodeJS.ProcessEnv;
  const names = ["sshautomator.db", "control-plane-ed25519.json", "jwt-ed25519.json"];

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-hosted-test-"));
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
      GITHUB_CLIENT_SECRET: "fixture-secret",
      GITHUB_CALLBACK_URL: "https://hosted.example.invalid/oauth/callback/github",
      AUTH_ALLOWED_GITHUB_LOGINS: "fixture-user",
      DATABASE_URL: "file:" + path.join(directory, names[0]!),
      CONTROL_PLANE_SIGNING_KEY_PATH: path.join(directory, names[1]!),
      JWT_SIGNING_KEY_PATH: path.join(directory, names[2]!),
      SSH_MCP_HOSTED_INITIALIZE_DATA: "false",
    };
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("requires explicit fresh initialization and does not create data during validation", () => {
    expect(() => validateHostedConfig(env, false)).toThrow("Hosted data is missing");
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    expect(() => validateHostedConfig(env, false)).not.toThrow();
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  test("accepts an existing complete data set without initialization", () => {
    for (const name of names) fs.writeFileSync(path.join(directory, name), "synthetic");
    expect(() => validateHostedConfig(env, false)).not.toThrow();
  });

  test("rejects partial or nonempty unexpected data even when initialization is enabled", () => {
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    fs.writeFileSync(path.join(directory, "ssh-mcp-pro.db"), "synthetic");
    expect(() => validateHostedConfig(env, false)).toThrow("empty data directory");
    fs.writeFileSync(path.join(directory, names[0]!), "synthetic");
    expect(() => validateHostedConfig(env, false)).toThrow("Incomplete hosted data");
  });

  test("rejects incompatible data paths and non-regular files", () => {
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    const original = env.DATABASE_URL;
    env.DATABASE_URL = "file:" + path.join(directory, "wrong.db");
    expect(() => validateHostedConfig(env, false)).toThrow("canonical names");
    env.DATABASE_URL = ":memory:";
    expect(() => validateHostedConfig(env, false)).toThrow("persistent SQLite");
    env.DATABASE_URL = original;
    fs.mkdirSync(path.join(directory, names[0]!));
    expect(() => validateHostedConfig(env, false)).toThrow("inaccessible or invalid");
  });

  test.each([
    ["NODE_ENV", "development"],
    ["SSH_MCP_REMOTE_AGENT_CONTROL_PLANE", "false"],
    ["AUTH_ALLOW_ALL_USERS", "true"],
    ["SSH_MCP_HTTP_HOST", "0.0.0.0"],
    ["SSH_MCP_HTTP_PORT", "65536"],
    ["PORT", "3001"],
    ["PUBLIC_BASE_URL", "http://hosted.example.invalid"],
    ["PUBLIC_BASE_URL", "https://hosted.example.invalid/path"],
    ["MCP_RESOURCE_URL", "https://different.example.invalid/mcp"],
    ["SSH_MCP_HTTP_ALLOWED_ORIGINS", "https://different.example.invalid"],
    ["SSH_MCP_ENABLE_LEGACY_SSE", "yes"],
    ["SSH_MCP_REMOTE_AGENT_MCP_PASSTHROUGH", "true"],
    ["GITHUB_CLIENT_SECRET", ""],
    ["GITHUB_CALLBACK_URL", "https://different.example.invalid/oauth/callback/github"],
    ["AUTH_ALLOWED_GITHUB_LOGINS", ""],
  ])("rejects invalid %s", (key, value) => {
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    env[key] = value;
    expect(() => validateHostedConfig(env, false)).toThrow();
  });

  test("rejects missing providers and accepts an explicitly configured Google provider", () => {
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    delete env.GITHUB_CLIENT_ID;
    delete env.GITHUB_CLIENT_SECRET;
    expect(() => validateHostedConfig(env, false)).toThrow("at least one OAuth");
    env.GOOGLE_CLIENT_ID = "fixture-google-client";
    env.GOOGLE_CLIENT_SECRET = "fixture-google-secret";
    env.GOOGLE_CALLBACK_URL = env.PUBLIC_BASE_URL + "/oauth/callback/google";
    expect(() => validateHostedConfig(env, false)).toThrow("explicit account allowlist");
    env.AUTH_ALLOWED_GOOGLE_SUB_IDS = "fixture-sub";
    expect(() => validateHostedConfig(env, false)).not.toThrow();
  });

  test("container configuration must use its designated bind address and volume", () => {
    env.SSH_MCP_HOSTED_INITIALIZE_DATA = "true";
    expect(() => validateHostedConfig(env, true)).toThrow("SSH_MCP_HTTP_HOST");
    env.SSH_MCP_HTTP_HOST = "0.0.0.0";
    expect(() => validateHostedConfig(env, true)).toThrow("Container data must be under /app/data");
  });
});
