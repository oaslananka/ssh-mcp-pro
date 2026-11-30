import { execFileSync, spawn, fork } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { WebSocketServer } from "ws";
import {
  generateEd25519PemKeyPair,
  nowIso,
  verifyEnvelope,
  randomToken,
  signEnvelope,
} from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { createAgentReadyProof } from "../../src/remote/agent-ready-proof.js";
import { IpcRuntimeProcess } from "../../src/remote/agent-supervised-process.js";
import { RuntimeSupervisor } from "../../src/remote/agent-update-supervisor.js";
import { RuntimeUpdateJournal } from "../../src/remote/agent-update-journal.js";
import { DatabaseSync } from "node:sqlite";
import type { AgentHelloEnvelope, ActionRequestEnvelope } from "../../src/remote/types.js";

test("builds a reproducible standalone agent with embedded version and dependency licenses", () => {
  const root = mkdtempSync(join(tmpdir(), "ssh-agent-runtime-fixture-"));
  const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
  const filename = "artifacts/ssh-mcp-pro-agent.mjs";
  const first = join(root, "first");
  const second = join(root, "second");
  try {
    for (const destination of [first, second]) {
      mkdirSync(destination);
      execFileSync(process.execPath, [resolve("scripts/build-agent-runtime.mjs")], {
        cwd: destination,
        timeout: 30_000,
        stdio: "pipe",
      });
    }
    const artifact = join(first, filename);
    const content = readFileSync(artifact);
    expect(content.equals(readFileSync(join(second, filename)))).toBe(true);
    expect(
      content
        .toString("utf8")
        .startsWith("#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: " + version + "\n"),
    ).toBe(true);
    expect(content.toString("utf8")).toContain("GNU AFFERO GENERAL PUBLIC LICENSE");
    expect(content.toString("utf8")).toContain("zod");
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "99.99.99" }));
    const env = { ...process.env, SSHAUTOMATOR_AGENT_CONFIG: join(root, "absent-agent.json") };
    expect(
      execFileSync(process.execPath, [artifact, "--version"], {
        cwd: root,
        env,
        timeout: 10_000,
        encoding: "utf8",
      }).trim(),
    ).toBe(version);
    expect(
      execFileSync(process.execPath, [artifact, "status"], {
        cwd: root,
        env,
        timeout: 10_000,
        encoding: "utf8",
      }),
    ).toContain("Agent is not enrolled.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 75_000);

test("the isolated bundle sends a signed hello using the existing fixture identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "ssh-agent-runtime-hello-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string })
      .version;
    const artifact = join(root, "artifacts/ssh-mcp-pro-agent.mjs");
    execFileSync(process.execPath, [resolve("scripts/build-agent-runtime.mjs")], {
      cwd: root,
      timeout: 30_000,
      stdio: "pipe",
    });
    const keys = generateEd25519PemKeyPair();
    const configPath = join(root, "agent.json");
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const config = JSON.stringify({
      server: origin,
      agentId: "agt_bundle_fixture",
      alias: "Bundle fixture",
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
      policy: createAgentPolicy("operations"),
      websocketUrl: origin.replace("http:", "ws:") + "/api/agents/connect",
      enrolledAt: nowIso(),
    });
    writeFileSync(configPath, config);
    const connected = once(server, "connection", { signal: AbortSignal.timeout(10_000) });
    child = spawn(process.execPath, [artifact, "run"], {
      cwd: root,
      env: { ...process.env, SSHAUTOMATOR_AGENT_CONFIG: configPath },
      stdio: "ignore",
      windowsHide: true,
    });
    const [socket] = await connected;
    const [message] = await once(socket, "message", { signal: AbortSignal.timeout(10_000) });
    const hello = JSON.parse(String(message)) as Record<string, unknown>;
    expect(hello).toMatchObject({
      type: "agent.hello",
      agent_id: "agt_bundle_fixture",
      agent_version: version,
    });
    expect(verifyEnvelope(hello, keys.publicKeyPem)).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe(config);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
      child.kill();
      await exited;
    }
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("rejects arbitrary output directory arguments without creating the directory", () => {
  const root = mkdtempSync(join(tmpdir(), "ssh-agent-runtime-path-"));
  try {
    const target = join(root, "untrusted");
    expect(() =>
      execFileSync(process.execPath, [resolve("scripts/build-agent-runtime.mjs"), target], {
        cwd: root,
        timeout: 10_000,
        stdio: "pipe",
      }),
    ).toThrow(/does not accept output path arguments/);
    expect(existsSync(target)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("supervised bundled runtime returns the signed proof over private IPC and drains before exit", async () => {
  const root = mkdtempSync(join(tmpdir(), "ssh-supervised-bundle-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let child: ReturnType<typeof fork> | undefined;
  const trialChildren: ReturnType<typeof fork>[] = [];
  try {
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    const artifact = join(root, "artifacts/ssh-mcp-pro-agent.mjs");
    execFileSync(process.execPath, [resolve("scripts/build-agent-runtime.mjs")], {
      cwd: root,
      timeout: 30_000,
      stdio: "pipe",
    });
    const keys = generateEd25519PemKeyPair();
    const controller = generateEd25519PemKeyPair();
    const configPath = join(root, "agent.json");
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const config = JSON.stringify({
      server: origin,
      agentId: "agt_supervised_fixture",
      alias: "Supervisor fixture",
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      controlPlanePublicKeyPem: controller.publicKeyPem,
      policy: createAgentPolicy("full-admin"),
      websocketUrl: origin.replace("http:", "ws:") + "/api/agents/connect",
      enrolledAt: nowIso(),
    });
    writeFileSync(configPath, config);
    const nonce = randomToken(32);
    const connected = once(server, "connection", { signal: AbortSignal.timeout(10_000) });
    child = fork(artifact, ["run"], {
      cwd: root,
      execArgv: [],
      env: {
        ...process.env,
        SSHAUTOMATOR_AGENT_CONFIG: configPath,
        SSHAUTOMATOR_SUPERVISOR_NONCE: nonce,
      },
      stdio: ["ignore", "pipe", "ignore", "ipc"],
      windowsHide: true,
    });
    let childOutput = "";
    child.stdout?.on("data", (data: Buffer) => {
      childOutput += data.toString("utf8");
    });
    const runtime = new IpcRuntimeProcess(child, 10_000);
    const [socket] = await connected;
    const [message] = await once(socket, "message", { signal: AbortSignal.timeout(10_000) });
    const hello = JSON.parse(String(message)) as AgentHelloEnvelope;
    expect(hello.nonce).toBe(nonce);
    expect(verifyEnvelope(hello as unknown as Record<string, unknown>, keys.publicKeyPem)).toBe(
      true,
    );
    const ready_proof = createAgentReadyProof(hello, controller.privateKeyPem);
    socket.send(JSON.stringify({ type: "agent.ready", agent_id: hello.agent_id, ready_proof }));
    expect(await runtime.ready()).toEqual(ready_proof);
    const action: ActionRequestEnvelope = {
      type: "action.request",
      action_id: "act_supervised_fixture",
      agent_id: hello.agent_id,
      user_id: "fixture",
      tool: "run_shell",
      capability: "shell.exec",
      args: { command: 'node -e "setTimeout(()=>{},3000)"', timeout_seconds: 10 },
      policy_version: 1,
      issued_at: nowIso(),
      deadline: new Date(Date.now() + 15_000).toISOString(),
      nonce: randomToken(16),
      signature: "",
    };
    action.signature = signEnvelope(
      action as unknown as Record<string, unknown>,
      controller.privateKeyPem,
    );
    const result = once(socket, "message", { signal: AbortSignal.timeout(10_000) });
    socket.send(JSON.stringify(action));
    // The action_started log is emitted before execution; do not rely on an arbitrary sleep.
    const activity = join(root, "logs", "agent-activity.jsonl");
    await expect
      .poll(
        () => existsSync(activity) && readFileSync(activity, "utf8").includes("action_started"),
        { timeout: 5_000 },
      )
      .toBe(true);
    expect(await runtime.drainAndStop()).toBe("busy");
    const orphanExit = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
    child.disconnect();
    await expect
      .poll(() => childOutput.includes("Supervisor disconnected; draining accepted work."), {
        timeout: 5_000,
      })
      .toBe(true);
    const second = {
      ...action,
      action_id: "act_rejected_after_parent_loss",
      nonce: randomToken(16),
      signature: "",
    };
    second.signature = signEnvelope(
      second as unknown as Record<string, unknown>,
      controller.privateKeyPem,
    );
    const laterReplies: string[] = [];
    socket.on("message", (raw) => laterReplies.push(String(raw)));
    socket.send(JSON.stringify(second));
    const [reply] = await result;
    expect(JSON.parse(String(reply))).toMatchObject({
      type: "action.result",
      action_id: action.action_id,
      status: "ok",
    });
    await orphanExit;
    expect(child.exitCode).toBe(0);
    expect(laterReplies).toHaveLength(1);
    expect(readFileSync(activity, "utf8")).not.toContain(second.action_id);
    // Exercise the actual coordinator and real IPC children. The deliberately
    // mismatched candidate is a fixture, not a verified release artifact.
    const db = new DatabaseSync(":memory:");
    try {
      const baseline = { kind: "legacy" as const, version: hello.agent_version };
      const candidate = {
        kind: "staged" as const,
        version: "999.0.0",
        sha256: "a".repeat(64),
        sourceSha: "b".repeat(40),
      };
      const journal = new RuntimeUpdateJournal(db, hello.agent_id, baseline);
      const observedVersions: string[] = [];
      server.on("connection", (peer) => {
        peer.once("message", (raw) => {
          const signedHello = JSON.parse(String(raw)) as AgentHelloEnvelope;
          if (
            !verifyEnvelope(signedHello as unknown as Record<string, unknown>, keys.publicKeyPem)
          ) {
            peer.terminate();
            return;
          }
          observedVersions.push(signedHello.agent_version);
          peer.send(
            JSON.stringify({
              type: "agent.ready",
              agent_id: signedHello.agent_id,
              ready_proof: createAgentReadyProof(signedHello, controller.privateKeyPem),
            }),
          );
        });
      });
      const supervisor = new RuntimeSupervisor(
        journal,
        {
          ensureExclusive: async () => {
            expect(trialChildren.every((process) => process.exitCode !== null)).toBe(true);
          },
          prepare: async (reference) => ({
            reference,
            launch: (challenge) => {
              expect(trialChildren.every((process) => process.exitCode !== null)).toBe(true);
              const launched = fork(artifact, ["run"], {
                cwd: root,
                execArgv: [],
                env: {
                  ...process.env,
                  SSHAUTOMATOR_AGENT_CONFIG: configPath,
                  SSHAUTOMATOR_SUPERVISOR_NONCE: challenge,
                },
                stdio: ["ignore", "ignore", "ignore", "ipc"],
                windowsHide: true,
              });
              trialChildren.push(launched);
              return new IpcRuntimeProcess(launched, 10_000);
            },
          }),
        },
        hello.agent_id,
        controller.publicKeyPem,
      );
      await supervisor.start();
      expect(await supervisor.update(candidate)).toBe("rolled_back");
      expect(trialChildren).toHaveLength(3);
      expect(trialChildren.slice(0, 2).every((process) => process.exitCode === 0)).toBe(true);
      expect(observedVersions).toEqual([baseline.version, baseline.version, baseline.version]);
      expect(journal.read()).toMatchObject({
        active: baseline,
        pending: null,
        failure: { candidate, reason: "failed" },
      });
      expect(await supervisor.stop()).toBe("stopped");
    } finally {
      db.close();
    }
    expect(readFileSync(configPath, "utf8")).toBe(config);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
      child.kill();
      await exited;
    }
    for (const process of trialChildren) {
      if (process.exitCode === null && process.signalCode === null) {
        const exited = once(process, "exit", { signal: AbortSignal.timeout(5_000) });
        process.kill();
        await exited;
      }
    }
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
