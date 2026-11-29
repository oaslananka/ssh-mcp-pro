import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { WebSocketServer } from "ws";
import { generateEd25519PemKeyPair, nowIso, verifyEnvelope } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { createAgentReadyProof } from "../../src/remote/agent-ready-proof.js";
import { openLocalRuntimeDriver } from "../../src/remote/agent-local-runtime-driver.js";
import { retainVerifiedRuntime } from "../../src/remote/agent-update-stage.js";
import { RuntimeSupervisor } from "../../src/remote/agent-update-supervisor.js";
import type { AgentHelloEnvelope } from "../../src/remote/types.js";

test("concrete driver, durable journal and real bundled agents restore the confirmed runtime after version mismatch", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-supervisor-e2e-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let supervisor: RuntimeSupervisor | undefined;
  let driver: Awaited<ReturnType<typeof openLocalRuntimeDriver>> | undefined;
  try {
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string })
      .version;
    const candidateVersion = "999.0.0";
    execFileSync(process.execPath, [resolve("scripts/build-agent-runtime.mjs")], {
      cwd: root,
      timeout: 30_000,
      stdio: "pipe",
    });
    const bytes = readFileSync(join(root, "artifacts/ssh-mcp-pro-agent.mjs"));
    // Deliberately mislabel a fixture bundle, retaining its actual compiled version.
    // No real release or provenance is claimed by this test.
    const candidateBytes = Buffer.from(
      bytes
        .toString("utf8")
        .replace(
          "// ssh-mcp-pro-agent-runtime-version: " + version + "\n",
          "// ssh-mcp-pro-agent-runtime-version: " + candidateVersion + "\n",
        ),
    );
    expect(candidateBytes.equals(bytes)).toBe(false);
    const agent = generateEd25519PemKeyPair();
    const controller = generateEd25519PemKeyPair();
    const deviceId = "agt_concrete_supervisor";
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const configPath = join(root, "agent.json");
    const config = JSON.stringify({
      agentId: deviceId,
      alias: "Local fixture",
      server: origin,
      websocketUrl: origin.replace("http:", "ws:") + "/api/agents/connect",
      ...agent,
      controlPlanePublicKeyPem: controller.publicKeyPem,
      enrolledAt: nowIso(),
      policy: createAgentPolicy("operations"),
    });
    writeFileSync(configPath, config, { mode: 0o600 });
    const verify = vi.fn(async () => {});
    async function stage(offeredVersion: string, contents: Buffer, sourceSha: string) {
      const sha256 = createHash("sha256").update(contents).digest("hex");
      await retainVerifiedRuntime(
        configPath,
        { offeredVersion, sha256, sourceSha, size: contents.length },
        contents,
        verify,
      );
      return { kind: "staged" as const, version: offeredVersion, sha256, sourceSha };
    }
    const baseline = await stage(version, bytes, "a".repeat(40));
    const candidate = await stage(candidateVersion, candidateBytes, "b".repeat(40));
    const observed: string[] = [];
    server.on("connection", (peer) => {
      peer.once("message", (raw) => {
        const hello = JSON.parse(String(raw)) as AgentHelloEnvelope;
        if (
          hello.agent_id !== deviceId ||
          !verifyEnvelope(hello as unknown as Record<string, unknown>, agent.publicKeyPem)
        ) {
          peer.terminate();
          return;
        }
        observed.push(hello.agent_version);
        peer.send(
          JSON.stringify({
            type: "agent.ready",
            agent_id: deviceId,
            ready_proof: createAgentReadyProof(hello, controller.privateKeyPem),
          }),
        );
      });
    });
    driver = await openLocalRuntimeDriver(configPath, deviceId, baseline, verify);
    supervisor = new RuntimeSupervisor(driver.journal, driver, deviceId, controller.publicKeyPem);
    await supervisor.start();
    expect(await supervisor.update(candidate)).toBe("rolled_back");
    expect(observed).toEqual([version, version, version]);
    expect(driver.journal.read()).toMatchObject({
      active: baseline,
      pending: null,
      failure: { candidate, reason: "failed" },
    });
    expect(await supervisor.stop()).toBe("stopped");
    supervisor = undefined;
    driver.close();
    driver = undefined;
    driver = await openLocalRuntimeDriver(configPath, deviceId, baseline, verify);
    expect(driver.journal.read()).toMatchObject({
      active: baseline,
      pending: null,
      failure: { reason: "failed" },
    });
    expect(readFileSync(configPath, "utf8")).toBe(config);
  } finally {
    // Fixture only; terminate local sockets so a failed assertion does not leave a child running.
    for (const peer of server.clients) peer.terminate();
    if (supervisor) await supervisor.stop().catch(() => undefined);
    if (driver) driver.close();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
