import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { AgentExecutor } from "../../src/remote/agent-executor.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { dashboardPolicyInput } from "../../src/remote/desktop-support.js";
import { hashSecret, nowIso, randomToken } from "../../src/remote/crypto.js";
import { parseSetupResumeRequest, SetupResumeStore } from "../../src/remote/setup-resume.js";
import { captureResponse, jsonRequest, testConfig } from "../helpers/web-dashboard-fixture.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-setup-resume-"));
  dirs.push(dir);
  return dir;
}

describe("account-bound setup resume, OAuth scope grouping, and desktop access separation", () => {
  test("setup resume is short-lived, single-use, and refuses mismatched accounts", () => {
    const store = new SetupResumeStore(60_000);
    const created = store.create("github:1", { task: "browser", initiator: "claude" }, 1_000);
    expect(created.resumeId).toMatch(/^res_/u);

    // Different account must fail closed without consuming the owner's resume
    expect(store.consume(created.resumeId, "github:2", 2_000)).toEqual({
      ok: false,
      reason: "account_mismatch",
    });

    // Rightful owner succeeds once
    expect(store.consume(created.resumeId, "github:1", 2_500)).toEqual({
      ok: true,
      payload: { task: "browser", initiator: "claude" },
    });

    // Replay rejected (single-use)
    expect(store.consume(created.resumeId, "github:1", 2_600)).toEqual({
      ok: false,
      reason: "not_found_or_used",
    });

    // Expired entry rejected
    const expiring = store.create(
      "github:1",
      { task: "device", initiator: "web", returnStep: "step_2" },
      1_000,
    );
    expect(store.consume(expiring.resumeId, "github:1", 61_001)).toEqual({
      ok: false,
      reason: "expired",
    });

    // Request parser validation
    expect(
      parseSetupResumeRequest({ task: "browser", initiator: "chatgpt", returnStep: "install" }),
    ).toEqual({
      task: "browser",
      initiator: "chatgpt",
      returnStep: "install",
    });
    expect(parseSetupResumeRequest({ task: "check" })).toEqual({
      task: "check",
      initiator: "web",
      returnStep: undefined,
    });
    expect(parseSetupResumeRequest({ task: "invalid" })).toBeNull();
    expect(parseSetupResumeRequest({ task: "browser", initiator: "unknown" })).toBeNull();
    expect(parseSetupResumeRequest({ task: "device", returnStep: "bad step!" })).toEqual({
      task: "device",
      initiator: "web",
      returnStep: undefined,
    });
  });

  test("dashboard setup-resume HTTP API enforces auth, single-use, and account isolation", async () => {
    const dir = makeDir();
    const config = testConfig(dir);
    const cp = new RemoteControlPlane(config);
    await cp.initialize();
    try {
      const now = nowIso();
      cp.store.upsertUser({ internalId: "github:1", id: "1", login: "owner", now });
      cp.store.upsertUser({ internalId: "github:2", id: "2", login: "other", now });
      const s1 = randomToken(32);
      const s2 = randomToken(32);
      cp.store.createDashboardSession(
        hashSecret(s1),
        "github:1",
        new Date(Date.now() + 60_000).toISOString(),
        now,
      );
      cp.store.createDashboardSession(
        hashSecret(s2),
        "github:2",
        new Date(Date.now() + 60_000).toISOString(),
        now,
      );
      const h = (session: string) => ({
        cookie: `ssh_mcp_web_session=${session}`,
        origin: config.publicBaseUrl,
        "x-ssh-mcp-dashboard": "1",
        "sec-fetch-site": "same-origin",
      });

      const createRes = captureResponse();
      await cp.handleHttp(
        jsonRequest(
          "POST",
          "/api/dashboard/setup-resume",
          { task: "browser", initiator: "chatgpt" },
          h(s1),
        ),
        createRes,
        "/api/dashboard/setup-resume",
      );
      expect(createRes.statusCode).toBe(201);
      const { resumeId } = JSON.parse(createRes.body) as { resumeId: string };

      const mismatchRes = captureResponse();
      await cp.handleHttp(
        jsonRequest("POST", "/api/dashboard/setup-resume/consume", { resumeId }, h(s2)),
        mismatchRes,
        "/api/dashboard/setup-resume/consume",
      );
      expect(mismatchRes.statusCode).toBe(409);

      const okRes = captureResponse();
      await cp.handleHttp(
        jsonRequest("POST", "/api/dashboard/setup-resume/consume", { resumeId }, h(s1)),
        okRes,
        "/api/dashboard/setup-resume/consume",
      );
      expect(okRes.statusCode).toBe(200);
      expect(JSON.parse(okRes.body)).toEqual({ task: "browser", initiator: "chatgpt" });

      const replayRes = captureResponse();
      await cp.handleHttp(
        jsonRequest("POST", "/api/dashboard/setup-resume/consume", { resumeId }, h(s1)),
        replayRes,
        "/api/dashboard/setup-resume/consume",
      );
      expect(replayRes.statusCode).toBe(410);
    } finally {
      cp.close();
    }
  });

  test("desktop view-only mode rejects all mouse and keyboard control tools in AgentExecutor", async () => {
    const keys = generateKeyPairSync("ed25519", {
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const baseAgent = {
      id: "agt_desk_1",
      userId: "github:1",
      alias: "workstation",
      status: "online" as const,
      profile: "read-only" as const,
      policy: createAgentPolicy("read-only"),
      policyVersion: 1,
      hostMetadata: {
        hostname: "ws",
        os: "Windows",
        arch: "x64",
        platform: "win32",
        agentVersion: "1.29.0",
      },
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    const viewInput = dashboardPolicyInput(baseAgent, { desktop: "view" });
    const viewPolicy = {
      ...baseAgent.policy,
      capabilities: { ...baseAgent.policy.capabilities, ...viewInput.capabilities },
    };
    expect(viewPolicy.capabilities["desktop.view"]).toBe(true);
    expect(viewPolicy.capabilities["desktop.control"]).toBeFalsy();

    const executor = new AgentExecutor(viewPolicy, keys.privateKey);
    const controlTools = [
      "desktop_click",
      "desktop_type_text",
      "desktop_press_keys",
      "desktop_move_mouse",
      "desktop_drag",
      "desktop_scroll",
      "desktop_focus_window",
    ] as const;

    for (const tool of controlTools) {
      const result = await executor.execute({
        type: "action.request",
        action_id: `act_${tool}`,
        agent_id: baseAgent.id,
        user_id: baseAgent.userId,
        tool,
        capability: "desktop.control",
        args: {},
        policy_version: 1,
        issued_at: nowIso(),
        deadline: new Date(Date.now() + 30_000).toISOString(),
        nonce: randomToken(16),
        signature: "unused-in-direct-exec",
      });
      expect(result.status).toBe("error");
      expect(result.error_code).toBe("CAPABILITY_DENIED");
    }
    executor.dispose();
  });
});
