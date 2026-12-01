import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { build } from "vite";
import { expect, test } from "vitest";
import { WebSocketServer } from "ws";
import { generateEd25519PemKeyPair, nowIso, verifyEnvelope } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { createAgentReadyProof } from "../../src/remote/agent-ready-proof.js";
import { retainVerifiedRuntime } from "../../src/remote/agent-update-stage.js";
import { runLocalSupervisor } from "../../src/remote/agent-supervisor-service.js";
import { setAutomaticUpdate } from "../../src/remote/agent-auto-update-preference.js";
import type { AgentHelloEnvelope } from "../../src/remote/types.js";

async function bundle(version: string): Promise<Buffer> {
  const built = await build({
    configFile: false,
    logLevel: "warn",
    define: { __SSH_MCP_AGENT_BUNDLE_VERSION__: JSON.stringify(version) },
    ssr: { noExternal: true },
    build: {
      ssr: "src/agent-bin.ts",
      write: false,
      target: "node22",
      minify: false,
      rolldownOptions: { output: { codeSplitting: false } },
    },
  });
  const chunks = (Array.isArray(built) ? built : [built])
    .flatMap((result) => ("output" in result ? result.output : []))
    .filter((chunk) => chunk.type === "chunk");
  if (chunks.length !== 1) throw Error("Expected one fixture runtime");
  return Buffer.from(
    "#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: " +
      version +
      "\n" +
      chunks[0]!.code.replace(/^#![^\n]*\n/u, ""),
  );
}
test("an opted-in connected agent automatically installs a newer runtime with signed readiness", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-auto-update-pilot-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const controller = new AbortController();
  try {
    await once(server, "listening", { signal: AbortSignal.timeout(5000) });
    const keys = generateEd25519PemKeyPair(),
      control = generateEd25519PemKeyPair();
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const configPath = join(root, "agent.json");
    const deviceId = "agt_auto_update_fixture";
    const config = JSON.stringify({
      server: origin,
      agentId: deviceId,
      alias: "Auto fixture",
      ...keys,
      controlPlanePublicKeyPem: control.publicKeyPem,
      policy: createAgentPolicy("operations"),
      websocketUrl: origin.replace("http:", "ws:") + "/api/agents/connect",
      enrolledAt: nowIso(),
    });
    writeFileSync(configPath, config, { mode: 0o600 });
    const oldVersion = "1.19.3",
      newVersion = "1.20.0";
    const oldBytes = await bundle(oldVersion),
      newBytes = await bundle(newVersion);
    const oldSha = createHash("sha256").update(oldBytes).digest("hex"),
      newSha = createHash("sha256").update(newBytes).digest("hex"),
      sourceSha = "a".repeat(40);
    const baseline = { kind: "staged" as const, version: oldVersion, sha256: oldSha, sourceSha };
    const verify = async () => {}; // Fixture provenance only; real release verification has separate tests.
    await retainVerifiedRuntime(
      configPath,
      { offeredVersion: oldVersion, sha256: oldSha, sourceSha, size: oldBytes.length },
      oldBytes,
      verify,
      true,
    );
    setAutomaticUpdate(configPath, true);
    const versions: string[] = [];
    server.on("connection", (socket) =>
      socket.once("message", (raw) => {
        const hello = JSON.parse(String(raw)) as AgentHelloEnvelope;
        if (
          hello.agent_id !== deviceId ||
          !verifyEnvelope(hello as unknown as Record<string, unknown>, keys.publicKeyPem)
        ) {
          socket.terminate();
          return;
        }
        versions.push(hello.agent_version);
        socket.send(
          JSON.stringify({
            type: "agent.ready",
            agent_id: deviceId,
            ready_proof: createAgentReadyProof(hello, control.privateKeyPem),
          }),
        );
      }),
    );
    const tag = "ssh-mcp-pro-v" + newVersion,
      filename = "ssh-mcp-pro-agent-" + newVersion + ".mjs";
    const api = "https://api.github.com/repos/oaslananka/ssh-mcp-pro";
    const asset =
      "https://github.com/oaslananka/ssh-mcp-pro/releases/download/" + tag + "/" + filename;
    const redirect = "https://release-assets.githubusercontent.com/fixture";
    const fetcher: typeof fetch = async (input) => {
      const address = String(input);
      if (address === api + "/releases/latest")
        return Response.json({
          tag_name: tag,
          draft: false,
          prerelease: false,
          published_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
          assets: [{ name: filename, size: newBytes.length, digest: "sha256:" + newSha }],
        });
      if (address === api + "/git/ref/tags/" + tag)
        return Response.json({
          ref: "refs/tags/" + tag,
          object: { type: "commit", sha: sourceSha },
        });
      if (address === asset) return Response.redirect(redirect);
      if (address === redirect) return new Response(new Uint8Array(newBytes));
      throw Error("Unexpected fixture release URL");
    };
    const reports: string[] = [];
    const stop = setTimeout(() => controller.abort(), 90_000);
    try {
      await runLocalSupervisor({
        configPath,
        deviceId,
        baseline,
        verification: verify,
        containment: { assertIdle() {}, assertRelease() {} },
        signal: controller.signal,
        report: (state) => reports.push(state),
        updateIntervalMs: 25,
        updateFetcher: fetcher,
        updateReport: (message) => {
          reports.push(message);
          if (message === "Update updated " + newVersion) controller.abort();
        },
      });
    } finally {
      clearTimeout(stop);
    }
    expect(versions).toEqual([oldVersion, newVersion]);
    expect(reports).toContain("Update updated " + newVersion);
    expect(reports.at(-1)).toBe("stopped");
    expect(readFileSync(configPath, "utf8")).toBe(config);
  } finally {
    controller.abort();
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
