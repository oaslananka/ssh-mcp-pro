import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { open } from "node:fs/promises";
import { vi } from "vitest";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { AgentExecutor } from "../../src/remote/agent-executor.js";
import { generateEd25519PemKeyPair, verifyEnvelope } from "../../src/remote/crypto.js";
import { createAgentPolicy, mergeCustomPolicy } from "../../src/remote/policy.js";
import { REMOTE_TOOLS, TOOL_CAPABILITY_MAP } from "../../src/remote/types.js";
import type { ActionRequestEnvelope, RemoteToolName } from "../../src/remote/types.js";

function action(
  tool: RemoteToolName,
  capability: ActionRequestEnvelope["capability"],
  args: Record<string, unknown>,
): ActionRequestEnvelope {
  return {
    type: "action.request",
    action_id: `act_${tool}`,
    agent_id: "agt_test",
    user_id: "github:169144131",
    tool,
    capability,
    args,
    policy_version: 1,
    issued_at: new Date().toISOString(),
    deadline: new Date(Date.now() + 30_000).toISOString(),
    nonce: "nonce",
    signature: "",
  };
}

describe("remote agent executor", () => {
  test("preserves missing target behavior for null scalar arguments", async () => {
    const keyPair = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(createAgentPolicy("read-only"), keyPair.privateKeyPem);
    const result = await executor.execute(action("tail_logs", "logs.read", { unit_or_file: null }));
    expect(result).toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: "unit_or_file is required",
    });
  });

  test.each([
    ["run_shell", "shell.exec", { command: { unexpected: "shell code" } }],
    ["file_write", "files.write", { path: { unexpected: "file path" }, content: "payload" }],
    ["restart_service", "service.manage", { service: ["ssh"] }],
    ["tail_logs", "logs.read", { unit_or_file: { unexpected: "log target" } }],
  ] as const)("denies non-scalar action arguments for %s", async (tool, capability, args) => {
    const keyPair = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(createAgentPolicy("full-admin"), keyPair.privateKeyPem);
    const result = await executor.execute(action(tool, capability, args));
    expect(result).toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: "Action arguments must be scalar values",
    });
    expect(verifyEnvelope(result as unknown as Record<string, unknown>, keyPair.publicKeyPem)).toBe(
      true,
    );
  });

  test("agent-side policy denies shell execution in read-only profile", async () => {
    const keyPair = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(createAgentPolicy("read-only"), keyPair.privateKeyPem);

    const result = await executor.execute(
      action("run_shell", "shell.exec", { command: "node -e \"process.stdout.write('denied')\"" }),
    );

    expect(result.status).toBe("error");
    expect(result.error_code).toBe("CAPABILITY_DENIED");
    expect(verifyEnvelope(result as unknown as Record<string, unknown>, keyPair.publicKeyPem)).toBe(
      true,
    );
  });

  const harmlessArgsByTool: Partial<Record<RemoteToolName, Record<string, unknown>>> = {
    get_system_status: { timeout_seconds: 1 },
    tail_logs: { unit_or_file: "", timeout_seconds: 1 },
    restart_service: { service: "invalid;service", timeout_seconds: 1 },
    docker_ps: { timeout_seconds: 1 },
    docker_logs: { container: "invalid;container", timeout_seconds: 1 },
    docker_restart: { container: "invalid;container", timeout_seconds: 1 },
    file_read: { path: "/etc/passwd" },
    file_write: { path: "/etc/ssh-mcp-pro-never-write", content: "unexpected" },
    run_shell: {
      command: "node -e \"process.stdout.write('unexpected')\"",
      timeout_seconds: 1,
    },
    run_shell_as_root: { command: "true", timeout_seconds: 1 },
  };
  const enabledAlternateCapabilities = [
    "hosts.read",
    "system.read",
    "logs.read",
    "audit.read",
  ] as const;
  const mismatchedToolCapabilities = REMOTE_TOOLS.map((tool) => {
    const capability = enabledAlternateCapabilities.find(
      (candidate) => candidate !== TOOL_CAPABILITY_MAP[tool],
    );
    if (!capability) {
      throw new Error(`No alternate capability configured for ${tool}`);
    }
    return [tool, capability, harmlessArgsByTool[tool] ?? {}] as const;
  });

  test.each(mismatchedToolCapabilities)(
    "rejects a mismatched declared capability for %s before dispatch",
    async (tool, capability, args) => {
      const keyPair = generateEd25519PemKeyPair();
      const executor = new AgentExecutor(createAgentPolicy("full-admin"), keyPair.privateKeyPem);

      const result = await executor.execute(action(tool, capability, args));

      expect(result).toMatchObject({
        status: "error",
        error_code: "CAPABILITY_DENIED",
        message: `Tool ${tool} requires ${TOOL_CAPABILITY_MAP[tool]}, received ${capability}`,
      });
      expect(
        verifyEnvelope(result as unknown as Record<string, unknown>, keyPair.publicKeyPem),
      ).toBe(true);
    },
  );

  test("full-admin policy allows bounded shell execution", async () => {
    const keyPair = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(createAgentPolicy("full-admin"), keyPair.privateKeyPem);

    const result = await executor.execute(
      action("run_shell", "shell.exec", {
        command: "node -e \"process.stdout.write('ok')\"",
        timeout_seconds: 10,
      }),
    );

    expect(result.status).toBe("ok");
    expect(result.exit_code).toBe(0);
    expect(result.stdout).toBe("ok");
  });

  test("policy updates take effect before executing commands in a requested cwd", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-agent-"));
    const keyPair = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(createAgentPolicy("read-only"), keyPair.privateKeyPem);
    executor.updatePolicy(createAgentPolicy("full-admin"));

    const result = await executor.execute(
      action("run_shell", "shell.exec", {
        command: 'node -e "process.stdout.write(process.cwd())"',
        cwd: tempDir,
        timeout_seconds: 10,
      }),
    );

    expect(result.status).toBe("ok");
    expect(result.stdout).toBe(realpathSync.native(tempDir));
  });

  test("reports basic system status and tails allowed log files", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-agent-"));
    const target = path.join(tempDir, "service.log");
    writeFileSync(target, ["one", "two", "three"].join("\n"));
    const keyPair = generateEd25519PemKeyPair();
    const policy = mergeCustomPolicy({
      profile: "read-only",
      capabilities: createAgentPolicy("read-only").capabilities,
      allowPaths: [tempDir.replace(/\\/gu, "/")],
      denyPaths: ["/"],
    });
    const executor = new AgentExecutor(policy, keyPair.privateKeyPem);

    const status = await executor.execute(
      action("get_system_status", "system.read", { timeout_seconds: 10 }),
    );
    const logs = await executor.execute(
      action("tail_logs", "logs.read", { unit_or_file: target, timeout_seconds: 10 }),
    );

    expect(status.status).toBe("ok");
    if (process.platform === "win32") {
      expect(status.stdout).toContain("CsName");
    } else if (process.platform === "darwin") {
      expect(status.stdout).toContain("Darwin");
    } else {
      expect(status.stdout).toContain("Linux");
    }
    expect(logs.status).toBe("ok");
    expect(logs.stdout).toContain("three");
  }, 15_000);

  test.skipIf(process.platform !== "linux")(
    "reports status when a minimal Linux environment has no uptime binary",
    async () => {
      const toolsDir = mkdtempSync(path.join(os.tmpdir(), "agent-status-minimal-"));
      const originalPath = process.env.PATH;
      try {
        symlinkSync("/usr/bin/uname", path.join(toolsDir, "uname"));
        symlinkSync("/usr/bin/df", path.join(toolsDir, "df"));
        process.env.PATH = toolsDir;
        const keyPair = generateEd25519PemKeyPair();
        const executor = new AgentExecutor(createAgentPolicy("read-only"), keyPair.privateKeyPem);
        const status = await executor.execute(
          action("get_system_status", "system.read", { timeout_seconds: 10 }),
        );
        expect(status).toMatchObject({ status: "ok", exit_code: 0 });
        expect(status.stdout).toMatch(/Uptime: [0-9.]+ seconds/u);
        expect(status.stdout).toContain("Filesystem");
      } finally {
        if (originalPath === undefined) {
          delete process.env.PATH;
        } else {
          process.env.PATH = originalPath;
        }
        rmSync(toolsDir, { recursive: true, force: true });
      }
    },
    15_000,
  );
  test("file writes are path scoped and use local policy", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-agent-"));
    const target = path.join(tempDir, "state.txt");
    const keyPair = generateEd25519PemKeyPair();
    const policy = mergeCustomPolicy({
      capabilities: { "files.read": true, "files.write": true },
      allowPaths: [tempDir.replace(/\\/gu, "/")],
      denyPaths: ["/"],
    });
    const executor = new AgentExecutor(policy, keyPair.privateKeyPem);

    const result = await executor.execute(
      action("file_write", "files.write", { path: target, content: "agent-local" }),
    );
    const overwrite = await executor.execute(
      action("file_write", "files.write", { path: target, content: "updated-local" }),
    );

    expect(result.status).toBe("ok");
    expect(overwrite.status).toBe("ok");
    expect(readFileSync(target, "utf8")).toBe("updated-local");
  });

  test("failed staged file replacement preserves the previous contents", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "file-atomic-"));
    const target = path.join(dir, "original.txt");
    writeFileSync(target, "important previous content");
    // Obtain FileHandle's prototype from a separate probe file; the target must
    // not be checked and reopened while asserting atomic replacement behavior.
    const probe = await open(path.join(dir, "prototype-probe.txt"), "wx");
    const prototype = Object.getPrototypeOf(probe) as { writeFile: typeof probe.writeFile };
    await probe.close();
    const failingWrite = vi
      .spyOn(prototype, "writeFile")
      .mockRejectedValueOnce(new Error("simulated write interruption"));
    try {
      const policy = mergeCustomPolicy({
        capabilities: { "files.write": true },
        allowPaths: [dir],
        denyPaths: [],
      });
      const key = generateEd25519PemKeyPair();
      const result = await new AgentExecutor(policy, key.privateKeyPem).execute(
        action("file_write", "files.write", { path: target, content: "replacement" }),
      );
      expect(result.status).toBe("error");
      expect(readFileSync(target, "utf8")).toBe("important previous content");
    } finally {
      failingWrite.mockRestore();
    }
  });

  test("file log tailing preserves the last 100 lines and bounded output metadata", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-tail-"));
    const target = path.join(tempDir, "service.log");
    const lines = Array.from(
      { length: 120 },
      (_, index) => `line-${String(index + 1).padStart(3, "0")}`,
    );
    writeFileSync(target, `${lines.join("\n")}\n`);
    const keyPair = generateEd25519PemKeyPair();
    const basePolicy = mergeCustomPolicy({
      capabilities: { "logs.read": true },
      allowPaths: [tempDir.replace(/\\/gu, "/")],
      denyPaths: [],
      maxOutputBytes: 10_000,
    });
    const executor = new AgentExecutor(basePolicy, keyPair.privateKeyPem);

    const result = await executor.execute(
      action("tail_logs", "logs.read", { unit_or_file: target, timeout_seconds: 10 }),
    );

    expect(result.status).toBe("ok");
    expect(result.truncated).toBe(false);
    expect(result.stdout).toBe(`${lines.slice(-100).join("\n")}\n`);

    const boundedExecutor = new AgentExecutor(
      mergeCustomPolicy({ ...basePolicy, maxOutputBytes: 32 }),
      keyPair.privateKeyPem,
    );
    const bounded = await boundedExecutor.execute(
      action("tail_logs", "logs.read", { unit_or_file: target, timeout_seconds: 10 }),
    );
    expect(bounded.status).toBe("ok");
    expect(bounded.truncated).toBe(true);
    expect(Buffer.byteLength(bounded.stdout ?? "", "utf8")).toBeLessThanOrEqual(32);
    expect(bounded.stdout).toContain("truncated");

    const longLineTarget = path.join(tempDir, "single-long-line.log");
    writeFileSync(longLineTarget, "x".repeat(70 * 1024));
    const boundedScan = await boundedExecutor.execute(
      action("tail_logs", "logs.read", {
        unit_or_file: longLineTarget,
        timeout_seconds: 10,
      }),
    );
    expect(boundedScan.status).toBe("ok");
    expect(boundedScan.truncated).toBe(true);
    expect(Buffer.byteLength(boundedScan.stdout ?? "", "utf8")).toBeLessThanOrEqual(32);
    expect(boundedScan.stdout).toContain("truncated");
  });

  test("rejects directory-shaped write targets without creating a different path", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-write-shape-"));
    const target = path.join(tempDir, "unexpected-file");
    const keyPair = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(
      mergeCustomPolicy({
        capabilities: { "files.write": true },
        allowPaths: [tempDir.replace(/\\/gu, "/")],
        denyPaths: [],
      }),
      keyPair.privateKeyPem,
    );

    const result = await executor.execute(
      action("file_write", "files.write", { path: `${target}${path.sep}`, content: "no" }),
    );

    expect(result).toMatchObject({ status: "error", error_code: "POLICY_DENIED" });
    expect(() => readFileSync(target, "utf8")).toThrow();
  });

  test.skipIf(process.platform === "win32")(
    "rejects direct, nested, and chained symlink escapes for reads and log tailing",
    async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "sshautomator-path-boundary-"));
      const allowedDir = path.join(root, "allowed");
      const deniedDir = path.join(root, "denied");
      mkdirSync(allowedDir);
      mkdirSync(deniedDir);
      const secretPath = path.join(deniedDir, "secret.log");
      writeFileSync(secretPath, "sensitive-host-content\nlatest-secret");

      const directLink = path.join(allowedDir, "direct.log");
      const nestedLink = path.join(allowedDir, "nested");
      const chainOne = path.join(allowedDir, "chain-one.log");
      const chainTwo = path.join(allowedDir, "chain-two.log");
      symlinkSync(secretPath, directLink);
      symlinkSync(deniedDir, nestedLink, "dir");
      symlinkSync("chain-two.log", chainOne);
      symlinkSync(secretPath, chainTwo);

      const keyPair = generateEd25519PemKeyPair();
      const policy = mergeCustomPolicy({
        capabilities: { "files.read": true, "logs.read": true },
        allowPaths: [allowedDir],
        denyPaths: [deniedDir],
      });
      const executor = new AgentExecutor(policy, keyPair.privateKeyPem);
      const attempts = [
        action("file_read", "files.read", { path: directLink }),
        action("file_read", "files.read", { path: path.join(nestedLink, "secret.log") }),
        action("tail_logs", "logs.read", { unit_or_file: chainOne, timeout_seconds: 10 }),
      ];

      for (const request of attempts) {
        const result = await executor.execute(request);
        expect(result).toMatchObject({
          status: "error",
          error_code: "POLICY_DENIED",
        });
        expect(result.message).not.toContain(secretPath);
        expect(result.message).not.toContain(deniedDir);
        expect(result.message).not.toContain("sensitive-host-content");
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "rejects writes through final and parent symlinks without modifying denied targets",
    async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "sshautomator-write-boundary-"));
      const allowedDir = path.join(root, "allowed");
      const deniedDir = path.join(root, "denied");
      mkdirSync(allowedDir);
      mkdirSync(deniedDir);
      const deniedFile = path.join(deniedDir, "state.txt");
      writeFileSync(deniedFile, "original");
      const finalLink = path.join(allowedDir, "state-link.txt");
      const parentLink = path.join(allowedDir, "denied-parent");
      symlinkSync(deniedFile, finalLink);
      symlinkSync(deniedDir, parentLink, "dir");

      const keyPair = generateEd25519PemKeyPair();
      const policy = mergeCustomPolicy({
        capabilities: { "files.write": true },
        allowPaths: [allowedDir],
        denyPaths: [deniedDir],
      });
      const executor = new AgentExecutor(policy, keyPair.privateKeyPem);

      const finalResult = await executor.execute(
        action("file_write", "files.write", { path: finalLink, content: "overwritten" }),
      );
      const parentResult = await executor.execute(
        action("file_write", "files.write", {
          path: path.join(parentLink, "created.txt"),
          content: "created-outside-policy",
        }),
      );

      for (const result of [finalResult, parentResult]) {
        expect(result).toMatchObject({ status: "error", error_code: "POLICY_DENIED" });
        expect(result.message).not.toContain(deniedDir);
      }
      expect(readFileSync(deniedFile, "utf8")).toBe("original");
      expect(() => readFileSync(path.join(deniedDir, "created.txt"), "utf8")).toThrow();
    },
  );

  test.skipIf(process.platform === "win32")(
    "permits in-policy symlinks after canonical authorization",
    async () => {
      const allowedDir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-allowed-link-"));
      const realDir = path.join(allowedDir, "real");
      mkdirSync(realDir);
      const realFile = path.join(realDir, "state.log");
      const linkFile = path.join(allowedDir, "state-link.log");
      writeFileSync(realFile, "one\ntwo\nthree");
      symlinkSync(realFile, linkFile);

      const keyPair = generateEd25519PemKeyPair();
      const policy = mergeCustomPolicy({
        capabilities: { "files.read": true, "files.write": true, "logs.read": true },
        allowPaths: [allowedDir],
        denyPaths: [],
      });
      const executor = new AgentExecutor(policy, keyPair.privateKeyPem);

      const readResult = await executor.execute(
        action("file_read", "files.read", { path: linkFile }),
      );
      const logResult = await executor.execute(
        action("tail_logs", "logs.read", { unit_or_file: linkFile, timeout_seconds: 10 }),
      );
      const writeResult = await executor.execute(
        action("file_write", "files.write", { path: linkFile, content: "updated" }),
      );

      expect(readResult).toMatchObject({ status: "ok", stdout: "one\ntwo\nthree" });
      expect(logResult.status).toBe("ok");
      expect(logResult.stdout).toContain("three");
      expect(writeResult.status).toBe("ok");
      expect(readFileSync(realFile, "utf8")).toBe("updated");
    },
  );

  test("truncates large command output with metadata", async () => {
    const keyPair = generateEd25519PemKeyPair();
    const policy = mergeCustomPolicy({
      profile: "full-admin",
      capabilities: createAgentPolicy("full-admin").capabilities,
      maxOutputBytes: 64,
    });
    const executor = new AgentExecutor(policy, keyPair.privateKeyPem);

    const result = await executor.execute(
      action("run_shell", "shell.exec", {
        command: "node -e \"process.stdout.write('x'.repeat(200))\"",
        timeout_seconds: 10,
      }),
    );

    expect(result.status).toBe("ok");
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout ?? "", "utf8")).toBeLessThanOrEqual(64);
    expect((result.stdout ?? "").startsWith("x".repeat(20))).toBe(true);
    expect(result.stdout).toContain("truncated");
  });

  test("marks output truncated when the local policy allows zero output bytes", async () => {
    const keyPair = generateEd25519PemKeyPair();
    const policy = mergeCustomPolicy({
      profile: "full-admin",
      capabilities: createAgentPolicy("full-admin").capabilities,
      maxOutputBytes: 0,
    });
    const executor = new AgentExecutor(policy, keyPair.privateKeyPem);

    const result = await executor.execute(
      action("run_shell", "shell.exec", {
        command: "node -e \"process.stdout.write('hidden')\"",
        timeout_seconds: 10,
      }),
    );

    expect(result.status).toBe("ok");
    expect(result.truncated).toBe(true);
    expect(result.stdout).toBe("");
  });

  test("returns exit code 124 when bounded command execution times out", async () => {
    const keyPair = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(createAgentPolicy("full-admin"), keyPair.privateKeyPem);

    const result = await executor.execute(
      action("run_shell", "shell.exec", {
        command: 'node -e "setTimeout(() => undefined, 5000)"',
        timeout_seconds: 0,
      }),
    );

    expect(result.status).toBe("ok");
    expect(result.exit_code).toBe(124);
  });

  test("reads large authorized text files in bounded pages with resumable byte offsets", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-paged-"));
    const target = path.join(dir, "long.txt");
    writeFileSync(target, "abcdefghijklmnopqrstuvwxyz");
    const key = generateEd25519PemKeyPair();
    const policy = mergeCustomPolicy({
      capabilities: { "files.read": true },
      allowPaths: [dir.replace(/\\/gu, "/")],
      denyPaths: ["/"],
      maxOutputBytes: 8,
    });
    const executor = new AgentExecutor(policy, key.privateKeyPem);
    const first = await executor.execute(
      action("file_read", "files.read", {
        path: target,
        offset_bytes: 0,
        max_bytes: 5,
      }),
    );
    expect(first).toMatchObject({
      status: "ok",
      stdout: "abcde",
      truncated: true,
      next_offset_bytes: 5,
    });
    const second = await executor.execute(
      action("file_read", "files.read", {
        path: target,
        offset_bytes: first.next_offset_bytes,
        max_bytes: 20,
      }),
    );
    expect(second).toMatchObject({
      status: "ok",
      stdout: "fghijklm",
      truncated: true,
      next_offset_bytes: 13,
    });
    expect(verifyEnvelope(second as unknown as Record<string, unknown>, key.publicKeyPem)).toBe(
      true,
    );
    const last = await executor.execute(
      action("file_read", "files.read", {
        path: target,
        offset_bytes: 24,
        max_bytes: 8,
      }),
    );
    expect(last).toMatchObject({ status: "ok", stdout: "yz", truncated: false });
    expect(last.next_offset_bytes).toBeUndefined();
  });

  test("keeps UTF-8 characters intact and refuses pages too small to make progress", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-utf8-page-"));
    const target = path.join(dir, "utf8.txt");
    writeFileSync(target, "ab🙂cd");
    const key = generateEd25519PemKeyPair();
    const policy = mergeCustomPolicy({
      capabilities: { "files.read": true },
      allowPaths: [dir.replace(/\\/gu, "/")],
      denyPaths: ["/"],
      maxOutputBytes: 16,
    });
    const executor = new AgentExecutor(policy, key.privateKeyPem);
    const first = await executor.execute(
      action("file_read", "files.read", {
        path: target,
        offset_bytes: 0,
        max_bytes: 5,
      }),
    );
    expect(first).toMatchObject({
      status: "ok",
      stdout: "ab",
      truncated: true,
      next_offset_bytes: 2,
    });
    const second = await executor.execute(
      action("file_read", "files.read", {
        path: target,
        offset_bytes: 2,
        max_bytes: 5,
      }),
    );
    expect(second).toMatchObject({
      status: "ok",
      stdout: "🙂c",
      truncated: true,
      next_offset_bytes: 7,
    });
    const tooSmall = await executor.execute(
      action("file_read", "files.read", {
        path: target,
        offset_bytes: 2,
        max_bytes: 3,
      }),
    );
    expect(tooSmall).toMatchObject({ status: "error", error_code: "POLICY_DENIED" });
  });

  test("rejects invalid page arguments and preserves path authorization", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-paged-errors-"));
    const target = path.join(dir, "safe.txt");
    writeFileSync(target, "safe");
    const key = generateEd25519PemKeyPair();
    const policy = mergeCustomPolicy({
      capabilities: { "files.read": true },
      allowPaths: [dir.replace(/\\/gu, "/")],
      denyPaths: ["/"],
      maxOutputBytes: 64,
    });
    const executor = new AgentExecutor(policy, key.privateKeyPem);
    for (const args of [
      { offset_bytes: -1 },
      { max_bytes: 0 },
      { max_bytes: "64" },
      { offset_bytes: 1.5 },
    ]) {
      const result = await executor.execute(
        action("file_read", "files.read", { path: target, ...args }),
      );
      expect(result.status).toBe("error");
      expect(result.error_code).toBe("POLICY_DENIED");
    }
    const denied = await executor.execute(
      action("file_read", "files.read", {
        path: path.join(os.tmpdir(), "outside-allowed.txt"),
        offset_bytes: 0,
        max_bytes: 8,
      }),
    );
    expect(denied).toMatchObject({ status: "error", error_code: "POLICY_DENIED" });
  });

  test("discovers allowed files through a signed, bounded remote action", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-remote-search-"));
    writeFileSync(path.join(dir, "service.config"), "safe");
    const key = generateEd25519PemKeyPair();
    const policy = mergeCustomPolicy({
      capabilities: { "files.read": true },
      allowPaths: [dir.replace(/\\/gu, "/")],
      denyPaths: ["/"],
    });
    const executor = new AgentExecutor(policy, key.privateKeyPem);
    const result = await executor.execute(
      action("file_search", "files.read", { name_pattern: "*.config" }),
    );
    expect(result).toMatchObject({ status: "ok", exit_code: 0, truncated: false });
    expect(JSON.parse(result.stdout ?? "")).toMatchObject({
      matches: [expect.objectContaining({ name: "service.config" })],
      truncated: false,
    });
    expect(verifyEnvelope(result as unknown as Record<string, unknown>, key.publicKeyPem)).toBe(
      true,
    );

    const denied = await executor.execute(
      action("file_search", "files.read", { name_pattern: "*", root_path: path.dirname(dir) }),
    );
    expect(denied).toMatchObject({ status: "error", error_code: "POLICY_DENIED" });
  });

  test("streams file reads up to the configured output limit", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-agent-"));
    const target = path.join(tempDir, "large.txt");
    writeFileSync(target, "x".repeat(512));
    const keyPair = generateEd25519PemKeyPair();
    const policy = mergeCustomPolicy({
      capabilities: { "files.read": true },
      allowPaths: [tempDir.replace(/\\/gu, "/")],
      denyPaths: ["/"],
      maxOutputBytes: 48,
    });
    const executor = new AgentExecutor(policy, keyPair.privateKeyPem);

    const result = await executor.execute(action("file_read", "files.read", { path: target }));

    expect(result.status).toBe("ok");
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout ?? "", "utf8")).toBeLessThanOrEqual(48);
    expect((result.stdout ?? "").startsWith("x".repeat(16))).toBe(true);
    expect(result.stdout).toContain("truncated");
  });

  test("returns signed policy errors for denied paths and missing log targets", async () => {
    const keyPair = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(createAgentPolicy("read-only"), keyPair.privateKeyPem);
    const fileExecutor = new AgentExecutor(createAgentPolicy("operations"), keyPair.privateKeyPem);
    // Full Admin now follows OS filesystem rights; custom denied paths still block writes.
    const writeExecutor = new AgentExecutor(
      mergeCustomPolicy({ profile: "full-admin", allowPaths: ["*"], denyPaths: ["/etc"] }),
      keyPair.privateKeyPem,
    );

    await expect(
      executor.execute(action("tail_logs", "logs.read", { unit_or_file: "", timeout_seconds: 10 })),
    ).resolves.toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: "unit_or_file is required",
    });

    await expect(
      fileExecutor.execute(action("file_read", "files.read", { path: "/etc/passwd" })),
    ).resolves.toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: "Path is not allowed by local policy",
    });
    await expect(
      fileExecutor.execute(
        action("tail_logs", "logs.read", { unit_or_file: "/etc/syslog", timeout_seconds: 10 }),
      ),
    ).resolves.toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: "Log path is not allowed by local policy",
    });
    await expect(
      writeExecutor.execute(action("file_write", "files.write", { path: "/etc/ssh-mcp-pro" })),
    ).resolves.toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: "Path is not allowed by local policy",
    });
    await expect(
      fileExecutor.execute(
        action("restart_service", "service.manage", {
          service: "sshd",
          timeout_seconds: 10,
        }),
      ),
    ).resolves.toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: "Service is not allowed by local policy",
    });
    await expect(
      fileExecutor.execute(
        action("docker_logs", "docker.manage", {
          container: "app",
          timeout_seconds: 10,
        }),
      ),
    ).resolves.toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: "Container is not allowed by local policy",
    });
    await expect(
      fileExecutor.execute(
        action("docker_restart", "docker.manage", {
          container: "app",
          timeout_seconds: 10,
        }),
      ),
    ).resolves.toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: "Container is not allowed by local policy",
    });
    const unsupported = {
      ...action("get_system_status", "system.read", { timeout_seconds: 10 }),
      tool: "unsupported_tool" as RemoteToolName,
    } satisfies ActionRequestEnvelope;
    await expect(fileExecutor.execute(unsupported)).resolves.toMatchObject({
      status: "error",
      error_code: "UNSUPPORTED_PLATFORM",
      message: "Unsupported action unsupported_tool",
    });
  });

  test("dispatches docker and privileged shell tools through bounded command execution", async () => {
    const keyPair = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(createAgentPolicy("full-admin"), keyPair.privateKeyPem);

    await expect(
      executor.execute(action("docker_ps", "docker.manage", { timeout_seconds: 1 })),
    ).resolves.toMatchObject({
      status: "ok",
      truncated: false,
    });
    await expect(
      executor.execute(
        action("docker_logs", "docker.manage", {
          container: "missing-container",
          lines: 999,
          timeout_seconds: 1,
        }),
      ),
    ).resolves.toMatchObject({
      status: "ok",
      truncated: false,
    });
    await expect(
      executor.execute(
        action("docker_restart", "docker.manage", {
          container: "missing-container",
          timeout_seconds: 1,
        }),
      ),
    ).resolves.toMatchObject({
      status: "ok",
      truncated: false,
    });
    if (process.platform === "win32") {
      await expect(
        executor.execute(
          action("run_shell_as_root", "sudo.exec", {
            command: "true",
            timeout_seconds: 1,
          }),
        ),
      ).resolves.toMatchObject({
        status: "error",
        error_code: "UNSUPPORTED_PLATFORM_OR_PRIVILEGE",
      });
    } else {
      await expect(
        executor.execute(
          action("run_shell_as_root", "sudo.exec", {
            command: "true",
            timeout_seconds: 1,
          }),
        ),
      ).resolves.toMatchObject({
        status: "ok",
        truncated: false,
      });
    }
  });

  test("rejects unsafe service, container, and log identifiers before spawning commands", async () => {
    const keyPair = generateEd25519PemKeyPair();
    const executor = new AgentExecutor(createAgentPolicy("full-admin"), keyPair.privateKeyPem);

    await expect(
      executor.execute(
        action("restart_service", "service.manage", {
          service: "sshd;id",
          timeout_seconds: 10,
        }),
      ),
    ).resolves.toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: expect.stringContaining("Service name contains unsupported characters"),
    });

    await expect(
      executor.execute(
        action("docker_logs", "docker.manage", {
          container: "app$(id)",
          lines: 10,
          timeout_seconds: 10,
        }),
      ),
    ).resolves.toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: expect.stringContaining("Container name contains unsupported characters"),
    });

    await expect(
      executor.execute(
        action("tail_logs", "logs.read", {
          unit_or_file: "sshd;id",
          timeout_seconds: 10,
        }),
      ),
    ).resolves.toMatchObject({
      status: "error",
      error_code: "POLICY_DENIED",
      message: expect.stringContaining("unsupported characters"),
    });
  });
});
