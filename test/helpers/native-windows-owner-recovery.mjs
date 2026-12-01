// Hosted Windows owner crash recovery fixture; no real release-attestation claim.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import { authorizeWindowsRecoveryRequest } from "../../dist/remote/agent-supervisor-recovery-request.js";
import { readSupervisorEnrollment } from "../../dist/remote/agent-supervisor-enrollment.js";
import { buildWindowsTaskHost } from "../../dist/remote/agent-windows-supervisor.js";
import { prepareWindowsOwnerRecovery } from "../../dist/remote/agent-windows-owner-recovery.js";
import { verifyStagedReference } from "../../dist/remote/agent-supervisor-store.js";
import { readAgentUpdateStatus } from "../../dist/remote/agent-update-status.js";
import {
  assertHostedRunner,
  protectRoot,
  prepareFixtureNode,
  taskFixture,
} from "./native-windows-owner-task-fixture.mjs";

async function bundle(version) {
  const built = await build({
    configFile: false,
    logLevel: "warn",
    define: { __SSH_MCP_AGENT_BUNDLE_VERSION__: JSON.stringify(version) },
    ssr: { noExternal: true },
    build: {
      ssr: "test/helpers/native-windows-owner-recovery-entry.mjs",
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

async function run() {
  assertHostedRunner();
  assert.equal(process.argv.length, 2);
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ssh-native-windows-crash-"));
  let fixture;
  let cleaned = false;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  try {
    protectRoot(root);
    const node = prepareFixtureNode(root);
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
    writeFileSync(config, enrollment, { mode: 0o600, flag: "wx" });
    const version = "1.19.3";
    const bytes = await bundle(version);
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
    assert(process.env.SystemRoot);
    const action = buildWindowsTaskHost(
      node,
      staged.runtimePath,
      [deviceId, version, baseline.sha256, baseline.sourceSha],
      process.env.SystemRoot,
      config,
    );
    writeFileSync(join(root, "baseline.json"), JSON.stringify(baseline), {
      mode: 0o600,
      flag: "wx",
    });
    fixture = taskFixture(root, config, deviceId, baseline, action);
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
    console.log("PASS: initial native task signed readiness");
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
    console.log("PASS: crash retains lease; ordinary restart refused");
    const request = join(directory, "supervisor-recovery-request.json");
    const dependencies = {
      verify: (path, reference) => verifyStagedReference(path, reference, verify),
    };
    const status = readAgentUpdateStatus(config, version);
    assert.equal(status.recoveryLeaseId, previous.id);
    await assert.rejects(
      prepareWindowsOwnerRecovery(config, randomUUID(), dependencies),
      /confirmation/i,
    );
    assert(!existsSync(request));
    // Create already-expired fixture metadata exclusively, without rewriting a request.
    authorizeWindowsRecoveryRequest(
      directory,
      { deviceId, fingerprint },
      previous.id,
      fixture.definitionDigest(),
      Date.now() - 301_000,
    );
    assert(existsSync(request));
    assert.deepEqual(readFileSync(marker), original);
    fixture.start();
    await fixture.awaitRejected(/lease already exists/i);
    assert(!existsSync(request));
    assert.deepEqual(readFileSync(marker), original);
    assert.deepEqual(hellos, [version]);
    console.log("PASS: expired authorization consumed without recovery");
    const authorized = await prepareWindowsOwnerRecovery(config, previous.id, dependencies);
    assert.equal(authorized.connection, "not_verified");
    assert.equal(authorized.leaseId, previous.id);
    assert(existsSync(request));
    assert.deepEqual(readFileSync(marker), original);
    console.log("PASS: exact owner authorization created without modifying lease");
    fixture.start();
    await fixture.awaitReady();
    assert.deepEqual(hellos, [version, version]);
    assert(!existsSync(request));
    const recovered = JSON.parse(readFileSync(marker, "utf8"));
    assert.notEqual(recovered.id, previous.id);
    assert.deepEqual(recovered.binding.native.session, previous.binding.native.session);
    assert.notEqual(recovered.binding.native.jobName, previous.binding.native.jobName);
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
    await fixture.gracefulStop();
    assert(!existsSync(marker));
    assert.deepEqual(readFileSync(evidence), original);
    fixture.start();
    await fixture.awaitReady();
    assert.deepEqual(hellos, [version, version, version]);
    assert(!existsSync(request));
    await fixture.gracefulStop();
    assert(!existsSync(marker));
    assert.deepEqual(readFileSync(evidence), original);
    assert.equal(readFileSync(config, "utf8"), enrollment);
    console.log(
      "PASS: Windows owner authorization consumed once, verified recovery and subsequent normal restart (fixture provenance).",
    );
    console.log(
      "PASS: Windows native crash recovery, signed readiness, exact evidence retained, interrupted pending selection, unchanged enrollment, clean stop (fixture provenance).",
    );
  } finally {
    try {
      if (fixture) {
        await fixture.cleanup();
        cleaned = true;
      }
    } finally {
      for (const socket of server.clients) socket.terminate();
      await new Promise((done) => server.close(done));
      if (cleaned) rmSync(root, { recursive: true, force: true });
    }
  }
}

await run();
