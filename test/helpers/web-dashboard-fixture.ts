import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { loadRemoteConfig } from "../../src/remote/config.js";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { hashSecret, randomToken } from "../../src/remote/crypto.js";
import type { RemoteConfig } from "../../src/remote/types.js";

const DASHBOARD_MUTATION = { origin: "http://127.0.0.1:3000", "x-ssh-mcp-dashboard": "1" };
const OWNER_ENV_KEYS = [
  "SSHAUTOMATOR_TEST_GOOGLE_ID",
  "SSHAUTOMATOR_TEST_GOOGLE_EMAIL",
  "SSHAUTOMATOR_TEST_GOOGLE_NAME",
  "SSH_MCP_DASHBOARD_OWNER_GOOGLE_EMAILS",
] as const;

export interface DashboardCallResult {
  status: number;
  json: Record<string, unknown>;
  cookie: string | string[] | undefined;
}

export interface DashboardTestContext {
  cp: RemoteControlPlane;
  ownerCookie: string;
  call: (
    method: string,
    url: string,
    cookie?: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => Promise<DashboardCallResult>;
  addTenant: (id: string, email: string) => string;
}

export function testConfig(dir: string): RemoteConfig {
  const base = loadRemoteConfig();
  return {
    ...base,
    enabled: true,
    publicBaseUrl: "http://127.0.0.1:3000",
    mcpResourceUrl: "http://127.0.0.1:3000/mcp",
    databaseUrl: `file:${path.join(dir, "test.db")}`,
    controlPlaneSigningKeyPath: path.join(dir, "cp-key.json"),
    jwtSigningKeyPath: path.join(dir, "jwt-key.json"),
    allowAllUsers: true,
    githubClientId: "test-gh-client",
    githubClientSecret: "test-gh-secret",
    googleClientId: "test-google-client",
    googleClientSecret: "test-google-secret",
  };
}

export function request(
  method: string,
  url: string,
  headers: Record<string, string> = {},
): IncomingMessage {
  return {
    method,
    url,
    headers: { host: "127.0.0.1:3000", ...headers },
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
}

export function jsonRequest(
  method: string,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): IncomingMessage {
  const payload = JSON.stringify(body);
  // Readable provides async iteration without assigning symbol-keyed properties.
  return Object.assign(
    Readable.from([Buffer.from(payload)]),
    request(method, url, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
      ...headers,
    }),
  ) as IncomingMessage;
}

export function captureResponse() {
  const headers = new Map<string, string | string[]>();
  let body = "";
  return {
    statusCode: 200,
    headers,
    once() {
      // Request observers subscribe to close; this stub never emits it.
    },
    setHeader(name: string, value: string | string[]) {
      headers.set(name.toLowerCase(), value);
    },
    writeHead(statusCode: number, customHeaders: Record<string, string> = {}) {
      this.statusCode = statusCode;
      for (const [k, v] of Object.entries(customHeaders)) {
        headers.set(k.toLowerCase(), v);
      }
    },
    end(chunk?: string) {
      if (chunk) {
        body += chunk;
      }
    },
    get body() {
      return body;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
  };
}

/** Start an isolated dashboard control plane with optional service-owner login. */
export async function withDashboardControlPlane(
  run: (ctx: DashboardTestContext) => Promise<void>,
  options: { prefix?: string; asOwner?: boolean } = {},
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), options.prefix ?? "dashboard-test-"));
  const saved = options.asOwner
    ? Object.fromEntries(OWNER_ENV_KEYS.map((key) => [key, process.env[key]]))
    : undefined;
  if (options.asOwner) {
    process.env.SSHAUTOMATOR_TEST_GOOGLE_ID = "owner-google";
    process.env.SSHAUTOMATOR_TEST_GOOGLE_EMAIL = "owner@example.test";
    process.env.SSHAUTOMATOR_TEST_GOOGLE_NAME = "Owner";
    process.env.SSH_MCP_DASHBOARD_OWNER_GOOGLE_EMAILS = "owner@example.test";
  }
  const cp = new RemoteControlPlane(testConfig(dir));
  await cp.initialize();
  try {
    const call = async (
      method: string,
      url: string,
      cookie?: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ): Promise<DashboardCallResult> => {
      const res = captureResponse();
      const requestHeaders = {
        ...(cookie ? { cookie } : {}),
        ...(method === "GET" ? {} : DASHBOARD_MUTATION),
        ...headers,
      };
      const req =
        body === undefined
          ? request(method, url, requestHeaders)
          : jsonRequest(method, url, body, requestHeaders);
      await cp.handleHttp(req, res as unknown as ServerResponse, url.split("?")[0]!);
      return {
        status: res.statusCode,
        json: res.body ? JSON.parse(res.body) : {},
        cookie: res.headers.get("set-cookie"),
      };
    };
    let ownerCookie = "";
    if (options.asOwner) {
      const login = captureResponse();
      await cp.handleHttp(
        request("GET", "/auth/login/google"),
        login as unknown as ServerResponse,
        "/auth/login/google",
      );
      ownerCookie = String(login.getHeader("set-cookie")).split(";")[0]!;
    }
    const addTenant = (id: string, email: string): string => {
      const now = new Date().toISOString();
      cp.store.upsertGoogleUser({ id, email, name: email, internalId: `google:${id}`, now });
      const token = randomToken(32);
      cp.store.createDashboardSession(
        hashSecret(token),
        `google:${id}`,
        new Date(Date.now() + 60_000).toISOString(),
        now,
      );
      return `ssh_mcp_web_session=${token}`;
    };
    await run({ cp, ownerCookie, call, addTenant });
  } finally {
    if (saved) {
      for (const key of OWNER_ENV_KEYS) {
        const old = saved[key];
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      }
    }
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
