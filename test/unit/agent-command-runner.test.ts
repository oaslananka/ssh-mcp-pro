import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { runCommand } from "../../src/remote/agent-command-runner.js";

const options = { timeoutSeconds: 10, maxOutputBytes: 64 };

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runLocal(script: string, overrides: Partial<Parameters<typeof runCommand>[2]> = {}) {
  return process.platform === "win32"
    ? runCommand(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        { ...options, ...overrides },
      )
    : runCommand("/bin/sh", ["-lc", script], { ...options, ...overrides });
}

describe("bounded agent command runner", () => {
  test("preserves exit status and captures stdout and stderr separately", async () => {
    const result = await runLocal(
      process.platform === "win32"
        ? "[Console]::Out.Write('out'); [Console]::Error.Write('err'); exit 7"
        : "printf out; printf err >&2; exit 7",
    );
    expect(result).toEqual({ exitCode: 7, stdout: "out", stderr: "err", truncated: false });
  });

  test("noninteractive commands receive EOF rather than waiting for unavailable input", async () => {
    const result = await runLocal(
      process.platform === "win32"
        ? "[Console]::In.ReadToEnd() | Out-Null; [Console]::Out.Write('eof')"
        : "cat >/dev/null; printf eof",
      { timeoutSeconds: 2 },
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: "eof" });
  });

  test("bounds both streams and reports truncation", async () => {
    const result = await runLocal(
      process.platform === "win32"
        ? "[Console]::Out.Write('x' * 200); [Console]::Error.Write('y' * 200)"
        : "printf '%0200d' 0; printf '%0200d' 0 >&2",
    );
    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(64);
    expect(result.stdout).toContain("truncated");
    expect(result.stderr).toContain("truncated");
  });

  // The shell's child inherits the output pipes, so a timeout that ends only the
  // shell leaves the call unresolved for as long as that child lives.
  test("ends the whole command tree at the timeout", async () => {
    let pid = 0;
    let output = "";
    const pending = runLocal(
      "node -e \"console.log('PID:'+process.pid);setInterval(()=>{},200)\"",
      {
        timeoutSeconds: 8,
        onChunk: (_stream, chunk) => {
          output += chunk.toString("utf8");
          pid = Number(/PID:([0-9]+)/u.exec(output)?.[1] ?? 0);
        },
      },
    );
    try {
      const result = await Promise.race([pending, delay(20_000, "unresolved", { ref: false })]);
      expect(result).toMatchObject({ exitCode: 124, timedOut: true });
      expect(pid).toBeGreaterThan(0);
      await expect.poll(() => isAlive(pid), { timeout: 5_000 }).toBe(false);
    } finally {
      if (pid > 0 && isAlive(pid)) process.kill(pid);
    }
  }, 40_000);

  // taskkill walks the tree from the shell, so it cannot reach a process whose
  // parent already exited. That process must not hold the call open.
  test.runIf(process.platform === "win32")(
    "resolves at the timeout when a process outside the tree holds the output pipes",
    async () => {
      let pid = 0;
      let output = "";
      const pending = runLocal(
        "node -e \"const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},200)'],{detached:true,stdio:'inherit'});c.unref();console.log('PID:'+c.pid)\"",
        {
          timeoutSeconds: 8,
          onChunk: (_stream, chunk) => {
            output += chunk.toString("utf8");
            pid = Number(/PID:([0-9]+)/u.exec(output)?.[1] ?? 0);
          },
        },
      );
      try {
        const result = await Promise.race([pending, delay(20_000, "unresolved", { ref: false })]);
        expect(result).toMatchObject({ exitCode: 124, timedOut: true });
        expect(pid).toBeGreaterThan(0);
      } finally {
        if (pid > 0 && isAlive(pid)) process.kill(pid);
      }
    },
    40_000,
  );

  test("reports an unavailable working directory without starting a process", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "agent-command-runner-"));
    try {
      const result = await runLocal("exit 0", { cwd: path.join(dir, "missing") });
      expect(result).toMatchObject({ exitCode: 127, stdout: "", truncated: false });
      expect(result.stderr).not.toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("retains the executable allowlist at runtime", () => {
    expect(() => runCommand("unlisted" as Parameters<typeof runCommand>[0], [], options)).toThrow(
      expect.objectContaining({ code: "POLICY_DENIED" }),
    );
  });
});
