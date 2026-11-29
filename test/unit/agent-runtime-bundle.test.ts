import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { WebSocketServer } from "ws";
import { generateEd25519PemKeyPair, nowIso, verifyEnvelope } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";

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
