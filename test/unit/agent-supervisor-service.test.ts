import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { retainVerifiedRuntime } from "../../src/remote/agent-update-stage.js";
import { ReleaseSourceUnavailableError } from "../../src/remote/agent-update-http.js";
import { RuntimePreparationError } from "../../src/remote/agent-update-supervisor.js";
import {
  runLocalSupervisor,
  runSupervisorService,
  type SupervisorService,
} from "../../src/remote/agent-supervisor-service.js";
import { RuntimeTransportExitError } from "../../src/remote/agent-runtime-exit.js";

function fixture() {
  const controller = new AbortController();
  const service: SupervisorService = {
    start: vi.fn(async () => {}),
    waitForExit: vi.fn(async () => ({ code: 75, signal: null })),
    stop: vi.fn(async () => "stopped"),
  };
  const states: string[] = [];
  const delays: number[] = [];
  const pause = vi.fn(async (ms: number) => {
    delays.push(ms);
    if (delays.length === 3) controller.abort();
  });
  return {
    service,
    controller,
    states,
    delays,
    pause,
    run: () =>
      runSupervisorService(service, controller.signal, (state) => states.push(state), pause),
  };
}

test("retries a confirmed runtime only after observed retryable transport exit, with bounded backoff", async () => {
  const f = fixture();
  await f.run();
  expect(f.service.start).toHaveBeenCalledTimes(3);
  expect(f.service.waitForExit).toHaveBeenCalledTimes(3);
  expect(f.delays).toEqual([1000, 2000, 4000]);
  expect(f.states).toEqual([
    "connecting",
    "ready",
    "retrying",
    "connecting",
    "ready",
    "retrying",
    "connecting",
    "ready",
    "retrying",
    "stopped",
  ]);
});

test("startup transport failure retries without reporting readiness", async () => {
  const f = fixture();
  vi.mocked(f.service.start).mockRejectedValue(new RuntimeTransportExitError());
  await f.run();
  expect(f.service.start).toHaveBeenCalledTimes(3);
  expect(f.service.waitForExit).not.toHaveBeenCalled();
  expect(f.states).not.toContain("ready");
});

test("policy or integrity failure is terminal and never retried", async () => {
  const f = fixture();
  vi.mocked(f.service.start).mockRejectedValue(
    new Error("Runtime readiness proof did not authenticate"),
  );
  await expect(f.run()).rejects.toThrow(/authenticate/i);
  expect(f.service.start).toHaveBeenCalledTimes(1);
  expect(f.pause).not.toHaveBeenCalled();
  expect(f.service.stop).toHaveBeenCalledTimes(1);
});

test("unknown process exit is not a retryable transport failure", async () => {
  const f = fixture();
  vi.mocked(f.service.waitForExit).mockResolvedValue({ code: 1, signal: null });
  await expect(f.run()).rejects.toThrow(/runtime exited/i);
  expect(f.service.start).toHaveBeenCalledTimes(1);
  expect(f.pause).not.toHaveBeenCalled();
});

test("shutdown drains busy work before reporting stopped", async () => {
  const f = fixture();
  vi.mocked(f.service.waitForExit).mockImplementation(async () => {
    f.controller.abort();
    return null;
  });
  vi.mocked(f.service.stop).mockResolvedValueOnce("busy").mockResolvedValueOnce("stopped");
  await f.run();
  expect(f.service.stop).toHaveBeenCalledTimes(2);
  expect(f.states).toContain("draining");
  expect(f.states.at(-1)).toBe("stopped");
  expect(f.service.start).toHaveBeenCalledTimes(1);
});

test("uncertain shutdown fails closed without a stopped report", async () => {
  const f = fixture();
  vi.mocked(f.service.waitForExit).mockImplementation(async () => {
    f.controller.abort();
    return null;
  });
  vi.mocked(f.service.stop).mockRejectedValue(new Error("exit uncertain"));
  await expect(f.run()).rejects.toThrow(/uncertain/i);
  expect(f.states).not.toContain("stopped");
});

test("backoff reaches its ceiling and never grows beyond thirty seconds", async () => {
  const f = fixture();
  f.pause.mockImplementation(async (ms) => {
    f.delays.push(ms);
    if (f.delays.length === 8) f.controller.abort();
  });
  await f.run();
  expect(f.delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  expect(f.service.start).toHaveBeenCalledTimes(8);
});

function unreachable() {
  return new ReleaseSourceUnavailableError("Release source unavailable: fetch failed");
}

test("an unreachable release source while preparing is retried, never launched", async () => {
  const f = fixture();
  vi.mocked(f.service.start).mockRejectedValue(
    new RuntimePreparationError("fetch failed", { cause: unreachable() }),
  );
  await f.run();
  expect(f.service.start).toHaveBeenCalledTimes(3);
  expect(f.service.waitForExit).not.toHaveBeenCalled();
  expect(f.states).not.toContain("ready");
  expect(f.states.at(-1)).toBe("stopped");
});

test("a rejected preparation stays terminal", async () => {
  const f = fixture();
  vi.mocked(f.service.start).mockRejectedValue(
    new RuntimePreparationError("Staged runtime identity does not match", {
      cause: new Error("Staged runtime identity does not match"),
    }),
  );
  await expect(f.run()).rejects.toThrow(/identity/i);
  expect(f.pause).not.toHaveBeenCalled();
});

test("the store open at service start waits for the release source and releases its lease", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-supervisor-open-"));
  try {
    const configPath = join(root, "agent.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        agentId: "agt_fixture",
        alias: "Fixture",
        server: "https://example.invalid",
        websocketUrl: "wss://example.invalid/api/agents/connect",
        ...generateEd25519PemKeyPair(),
        controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
        enrolledAt: nowIso(),
        policy: createAgentPolicy("operations"),
      }),
      { mode: 0o600 },
    );
    const bytes = Buffer.from(
      "#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: 1.19.3\nfixture runtime",
    );
    const baseline = {
      kind: "staged" as const,
      version: "1.19.3",
      sourceSha: "a".repeat(40),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    await retainVerifiedRuntime(
      configPath,
      { ...baseline, offeredVersion: baseline.version, size: bytes.length },
      bytes,
      async () => {},
    );
    const controller = new AbortController();
    const states: string[] = [];
    const verify = vi.fn(async () => {
      throw unreachable();
    });
    await runLocalSupervisor({
      configPath,
      deviceId: "agt_fixture",
      baseline,
      verification: verify,
      signal: controller.signal,
      report: (state) => states.push(state),
      pause: async () => {
        if (verify.mock.calls.length === 2) controller.abort();
      },
    });
    // A second attempt proves the first one did not keep the lease.
    expect(verify).toHaveBeenCalledTimes(2);
    expect(states).toEqual(["retrying", "retrying", "stopped"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
