// A destructive crash is confined to a newly created transient fixture service.
// Do not run on a workstation or production server. No release-attestation claim.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { build } from "vite";
import { WebSocketServer } from "ws";
import { generateEd25519PemKeyPair, nowIso, verifyEnvelope } from "../../dist/remote/crypto.js";
import { createAgentPolicy } from "../../dist/remote/policy.js";
import { createAgentReadyProof } from "../../dist/remote/agent-ready-proof.js";
import { retainVerifiedRuntime } from "../../dist/remote/agent-update-stage.js";
import {
  RuntimeUpdateJournal,
  readRuntimeUpdateJournal,
} from "../../dist/remote/agent-update-journal.js";
import { authorizeSystemdRecoveryRequest } from "../../dist/remote/agent-supervisor-recovery-request.js";
import { readSupervisorEnrollment } from "../../dist/remote/agent-supervisor-enrollment.js";
import { buildSystemdTrialDefinition } from "../../dist/remote/agent-systemd-migration.js";
import { prepareSystemdOwnerRecovery } from "../../dist/remote/agent-systemd-owner-recovery.js";
import { verifyStagedReference } from "../../dist/remote/agent-supervisor-store.js";
import { readAgentUpdateStatus } from "../../dist/remote/agent-update-status.js";
import { assertNoKnownAgents } from "../../dist/remote/agent-systemd-process-scan.js";

function assertHostedRunner() {
  assert.equal(process.platform, "linux");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  assert(process.getuid() > 0, "The fixture must run unprivileged");
  assertNoKnownAgents(process.getuid());
}

function systemctl(...args) {
  return execFileSync("/usr/bin/systemctl", ["--user", ...args], {
    encoding: "utf8",
    timeout: 20000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

// The control-plane WebSocket peer lives in this process. A synchronous
// systemctl stop would block its close handshake until systemd kills the child.
async function stopUnit(unit) {
  await promisify(execFile)("/usr/bin/systemctl", ["--user", "stop", unit], {
    timeout: 20000,
    encoding: "utf8",
  });
}

// systemd can remove the cgroup between a separate existence check and read.
function isCgroupEmpty(procs) {
  try {
    return !readFileSync(procs, "utf8").trim();
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
}

async function waitFor(check, message, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(100);
  }
  throw new Error(message);
}

async function bundle(version, owner = false) {
  const built = await build({
    configFile: false,
    logLevel: "warn",
    define: { __SSH_MCP_AGENT_BUNDLE_VERSION__: JSON.stringify(version) },
    ssr: { noExternal: true },
    build: {
      ssr: owner ? "test/helpers/native-systemd-recovery-entry.mjs" : "src/agent-bin.ts",
      write: false,
      target: "node22",
      minify: false,
      rolldownOptions: { output: { codeSplitting: false } },
    },
  });
  const chunks = (Array.isArray(built) ? built : [built])
    .flatMap((result) => ("output" in result ? result.output : []))
    .filter((chunk) => chunk.type === "chunk");
  assert.equal(chunks.length, 1);
  return Buffer.from(
    "#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: " +
      version +
      "\n" +
      chunks[0].code.replace(/^#![^\n]*\n/u, ""),
  );
}

function nativeFixture(root) {
  const unit = "ssh-mcp-crash-fixture-" + randomUUID() + ".service";
  const ready = join(root, "worker-ready");
  const error = join(root, "worker-error");
  const stopped = join(root, "worker-stopped");
  const show = () =>
    systemctl("show", unit, "--property=MainPID,ActiveState,InvocationID,ControlGroup,LoadState");
  const unloaded = () =>
    waitFor(() => show().includes("LoadState=not-found"), "Fixture unit did not unload");
  let started = false;
  function start(expectedId) {
    assert(show().includes("LoadState=not-found"), "Fixture unit already exists");
    assertNoKnownAgents(process.getuid());
    for (const path of [ready, error, stopped]) if (existsSync(path)) rmSync(path);
    execFileSync(
      "/usr/bin/systemd-run",
      [
        "--user",
        "--collect",
        "--unit=" + unit,
        "--property=Type=exec",
        "--property=KillMode=mixed",
        "--property=Delegate=no",
        "--property=Restart=no",
        "--property=ExitType=main",
        "--property=SendSIGKILL=yes",
        "--property=KillSignal=SIGTERM",
        "--property=TimeoutStopSec=15",
        "--property=RuntimeMaxSec=120",
        "--property=UMask=0077",
        "--working-directory=" + process.cwd(),
        process.execPath,
        join(import.meta.dirname, "native-systemd-recovery-worker.mjs"),
        root,
        unit,
        ...(expectedId ? [expectedId] : []),
      ],
      { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] },
    );
    started = true;
  }
  async function awaitReady() {
    await waitFor(() => existsSync(ready) || existsSync(error), "Fixture readiness timeout");
    if (existsSync(error)) throw new Error(readFileSync(error, "utf8"));
  }
  async function awaitRejected(pattern) {
    await waitFor(() => existsSync(error) || existsSync(ready), "Fixture rejection timeout");
    assert(existsSync(error), "Fixture unexpectedly reached readiness");
    assert.match(readFileSync(error, "utf8"), pattern);
    await unloaded();
  }
  async function crash() {
    const state = show();
    const group = state.match(/^ControlGroup=(.*)$/m)?.[1];
    const mainPid = Number(state.match(/^MainPID=(\d+)$/m)?.[1]);
    assert(group?.endsWith("/" + unit) && mainPid > 1);
    const procs = join("/sys/fs/cgroup", group, "cgroup.procs");
    const members = readFileSync(procs, "utf8").trim().split(/\s+/).map(Number);
    assert(members.includes(mainPid) && members.length >= 2);
    assert(started);
    systemctl("kill", "--kill-whom=main", "--signal=SIGKILL", unit);
    await unloaded();
    await waitFor(() => isCgroupEmpty(procs), "Fixture cgroup not empty");
  }
  async function stop() {
    if (started && !show().includes("LoadState=not-found")) {
      await stopUnit(unit);
      await unloaded();
    }
  }
  function awaitStopped() {
    if (existsSync(error)) throw new Error(readFileSync(error, "utf8"));
    assert(existsSync(stopped), "Fixture did not report a graceful stop");
  }
  return { start, awaitReady, awaitRejected, crash, stop, awaitStopped };
}

function ownerFixture(root, definition) {
  const unit = "ssh-mcp-pro-agent.service";
  const directory = join(homedir(), ".config", "systemd", "user");
  const fragment = join(directory, unit);
  const show = () =>
    systemctl("show", unit, "--property=MainPID,ActiveState,ControlGroup,LoadState,FragmentPath");
  assert(show().includes("LoadState=not-found"), "Existing user service; refusing fixture");
  const system = execFileSync(
    "/usr/bin/systemctl",
    ["--system", "show", unit, "--property=LoadState,ActiveState"],
    { encoding: "utf8", timeout: 5000 },
  );
  assert(system.includes("LoadState=not-found") && system.includes("ActiveState=inactive"));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(fragment, definition, { flag: "wx", mode: 0o600 });
  function assertOwned() {
    assert.deepEqual(readFileSync(fragment), definition);
    assert(show().includes("FragmentPath=" + fragment), "Fixture unit definition changed");
  }
  const ready = join(root, "worker-ready"),
    error = join(root, "worker-error"),
    stopped = join(root, "worker-stopped");
  async function waitStopped() {
    await waitFor(() => {
      const state = show();
      return (
        state.includes("MainPID=0") &&
        (state.includes("ActiveState=inactive") || state.includes("ActiveState=failed"))
      );
    }, "Owner fixture did not stop");
  }
  async function stop() {
    assertOwned();
    await stopUnit(unit);
    await waitStopped();
  }
  async function cleanup() {
    assertOwned();
    await stop();
    assertOwned();
    rmSync(fragment);
    systemctl("daemon-reload");
    assert(show().includes("LoadState=not-found"));
  }
  try {
    systemctl("daemon-reload");
    assertOwned();
  } catch (error) {
    // Remove only the exact definition just created by this fixture.
    if (readFileSync(fragment).equals(definition)) rmSync(fragment);
    systemctl("daemon-reload");
    throw error;
  }
  return {
    start() {
      assertOwned();
      assertNoKnownAgents(process.getuid());
      for (const p of [ready, error, stopped]) if (existsSync(p)) rmSync(p);
      systemctl("start", unit);
    },
    async awaitReady() {
      await waitFor(
        () => existsSync(ready) || existsSync(error),
        "Owner fixture readiness timeout",
      );
      if (existsSync(error)) throw Error(readFileSync(error, "utf8"));
    },
    async awaitRejected(pattern) {
      await waitFor(
        () => existsSync(error) || existsSync(ready),
        "Owner fixture rejection timeout",
      );
      assert(existsSync(error));
      assert.match(readFileSync(error, "utf8"), pattern);
      await waitStopped();
    },
    async crash() {
      assertOwned();
      const state = show();
      const group = state.match(/^ControlGroup=(.*)$/m)?.[1];
      const pid = Number(state.match(/^MainPID=(\d+)$/m)?.[1]);
      assert(group?.endsWith("/" + unit) && pid > 1);
      const procs = join("/sys/fs/cgroup", group, "cgroup.procs");
      const members = readFileSync(procs, "utf8").trim().split(/\s+/u).map(Number);
      assert(members.includes(pid) && members.length >= 2);
      systemctl("kill", "--kill-whom=main", "--signal=SIGKILL", unit);
      await waitStopped();
      await waitFor(() => isCgroupEmpty(procs), "Owner fixture cgroup not empty");
    },
    stop,
    awaitStopped() {
      if (existsSync(error)) throw Error(readFileSync(error, "utf8"));
      assert(existsSync(stopped), "Owner fixture did not report graceful stop");
    },
    cleanup,
  };
}

async function run(owner = false) {
  assertHostedRunner();
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-native-crash-"));
  let fixture;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening", { signal: AbortSignal.timeout(5000) });
    const keys = generateEd25519PemKeyPair();
    const control = generateEd25519PemKeyPair();
    const deviceId = "agt_crash_fixture_" + randomUUID().replaceAll("-", "");
    const origin = "http://127.0.0.1:" + server.address().port;
    const config = join(root, "agent.json");
    const enrollment = JSON.stringify({
      server: origin,
      agentId: deviceId,
      alias: "Native crash fixture",
      ...keys,
      controlPlanePublicKeyPem: control.publicKeyPem,
      policy: createAgentPolicy("operations"),
      websocketUrl: origin.replace("http:", "ws:") + "/api/agents/connect",
      enrolledAt: nowIso(),
    });
    writeFileSync(config, enrollment, { mode: 0o600 });
    const version = "1.19.3";
    const bytes = await bundle(version, owner);
    const baseline = {
      kind: "staged",
      version,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sourceSha: "a".repeat(40),
    };
    const verify = async (filename, sha256, sourceSha) => {
      assert.equal(sha256, baseline.sha256);
      assert.equal(sourceSha, baseline.sourceSha);
      assert.equal(createHash("sha256").update(readFileSync(filename)).digest("hex"), sha256);
    };
    const staged = await retainVerifiedRuntime(
      config,
      { ...baseline, offeredVersion: version, size: bytes.length },
      bytes,
      verify,
      true,
    );
    fixture = owner
      ? ownerFixture(
          root,
          buildSystemdTrialDefinition(
            config,
            realpathSync(process.execPath),
            staged.runtimePath,
            deviceId,
            baseline,
          ),
        )
      : nativeFixture(root);
    writeFileSync(join(root, "baseline.json"), JSON.stringify(baseline), { mode: 0o600 });
    const hellos = [];
    server.on("connection", (socket) =>
      socket.once("message", (raw) => {
        const hello = JSON.parse(String(raw));
        if (hello.agent_id !== deviceId || !verifyEnvelope(hello, keys.publicKeyPem)) {
          socket.terminate();
          return;
        }
        hellos.push(hello.agent_version);
        socket.send(
          JSON.stringify({
            type: "agent.ready",
            agent_id: deviceId,
            ready_proof: createAgentReadyProof(hello, control.privateKeyPem),
          }),
        );
      }),
    );
    const directory = join(root, "updates", "supervisor");
    const marker = join(directory, "supervisor.lock");
    const dbPath = join(directory, "runtime.db");
    fixture.start();
    await fixture.awaitReady();
    assert.deepEqual(hellos, [version]);
    const original = readFileSync(marker);
    const previous = JSON.parse(original.toString());
    const { fingerprint } = readSupervisorEnrollment(config, deviceId);
    // Simulate an interrupted pending transaction; no production data is used.
    const db = new DatabaseSync(dbPath);
    try {
      new RuntimeUpdateJournal(db, deviceId, baseline, fingerprint, true).begin({
        ...baseline,
        version: "1.20.0",
      });
    } finally {
      db.close();
    }
    await fixture.crash();
    assert.deepEqual(readFileSync(marker), original);
    fixture.start();
    await fixture.awaitRejected(/lease already exists/i);
    assert.deepEqual(readFileSync(marker), original);
    const request = join(directory, "supervisor-recovery-request.json");
    if (owner) {
      const dependencies = {
        verify: (path, reference) => verifyStagedReference(path, reference, verify),
      };
      const status = readAgentUpdateStatus(config, version);
      assert.equal(status.recoveryLeaseId, previous.id);
      await assert.rejects(
        prepareSystemdOwnerRecovery(config, randomUUID(), dependencies),
        /confirmation/i,
      );
      assert(!existsSync(request));
      // Create already-expired fixture metadata exclusively, without rewriting a request.
      authorizeSystemdRecoveryRequest(
        directory,
        { deviceId, fingerprint },
        previous.id,
        Date.now() - 301_000,
      );
      assert(existsSync(request));
      assert.deepEqual(readFileSync(marker), original);
      fixture.start();
      await fixture.awaitRejected(/lease already exists/i);
      assert(!existsSync(request));
      assert.deepEqual(readFileSync(marker), original);
      assert.deepEqual(hellos, [version]);
      const authorized = await prepareSystemdOwnerRecovery(config, previous.id, dependencies);
      assert.equal(authorized.connection, "not_verified");
      assert.equal(authorized.leaseId, previous.id);
      assert(existsSync(request));
      assert.deepEqual(readFileSync(marker), original);
      fixture.start();
    } else {
      fixture.start(randomUUID());
      await fixture.awaitRejected(/confirmation does not match/i);
      assert.deepEqual(readFileSync(marker), original);
      fixture.start(previous.id);
    }
    await fixture.awaitReady();
    assert.deepEqual(hellos, [version, version]);
    if (owner) assert(!existsSync(request));
    const recovered = JSON.parse(readFileSync(marker, "utf8"));
    assert.notEqual(recovered.id, previous.id);
    assert.equal(recovered.binding.native.group, previous.binding.native.group);
    assert.notEqual(recovered.binding.native.invocation, previous.binding.native.invocation);
    const evidence = join(directory, "supervisor-recovered-" + previous.id + ".lock");
    assert.deepEqual(readFileSync(evidence), original);
    const inspection = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const journal = readRuntimeUpdateJournal(inspection, deviceId, fingerprint);
      assert.equal(journal.pending, null);
      assert.deepEqual(journal.active, baseline);
      assert.equal(journal.failure?.reason, "interrupted");
      assert.equal(journal.failure?.candidate.version, "1.20.0");
    } finally {
      inspection.close();
    }
    assert.equal(readFileSync(config, "utf8"), enrollment);
    await fixture.stop();
    fixture.awaitStopped();
    assert(!existsSync(marker));
    assert.deepEqual(readFileSync(evidence), original);
    if (owner) {
      fixture.start();
      await fixture.awaitReady();
      assert.deepEqual(hellos, [version, version, version]);
      assert(!existsSync(request));
      await fixture.stop();
      fixture.awaitStopped();
      assert(!existsSync(marker));
      assert.deepEqual(readFileSync(evidence), original);
      assert.equal(readFileSync(config, "utf8"), enrollment);
      console.log(
        "PASS: owner authorization consumed once, verified recovery and subsequent normal restart (fixture provenance).",
      );
    }
    console.log(
      "PASS: native crash recovery, signed readiness, exact evidence retained, interrupted pending selection, unchanged enrollment, clean stop (fixture provenance).",
    );
  } finally {
    try {
      if (owner) await fixture?.cleanup();
      else await fixture?.stop();
    } finally {
      for (const socket of server.clients) socket.terminate();
      await new Promise((done) => server.close(done));
      rmSync(root, { recursive: true, force: true });
    }
  }
}

await run();
await run(true);
