import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  AgentActivityLog,
  agentActivityLogPath,
  readAgentActivity,
} from "../../src/remote/agent-activity-log.js";
import { runCommand } from "../../src/remote/agent-command-runner.js";
import { LiveTerminalRenderer } from "../../src/remote/agent-live-terminal.js";
import {
  StreamingSecretRedactor,
  maskTerminalSecrets,
  stripUntrustedTerminalSequences,
} from "../../src/remote/agent-terminal-sanitize.js";
import { BROWSER_TOOLS } from "../../src/remote/types.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeConfigPath(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-mcp-live-term-"));
  tempDirs.push(dir);
  return path.join(dir, "agent.json");
}

describe("live terminal streaming, sanitization, layout and privacy", () => {
  test("streams delayed process lines before process exits with ordered timestamps", async () => {
    const config = makeConfigPath();
    const events: Array<{ at: number; text: string }> = [];
    const activity = new AgentActivityLog(config, {
      live: true,
      version: "1.29.0",
      terminal: {
        isTTY: true,
        noColor: true,
        columns: 100,
        write: (text) => events.push({ at: Date.now(), text }),
      },
    });
    activity.banner("demo-pc", "operations", 3);
    const action = {
      action_id: "act_0042aaaa",
      tool: "run_shell",
      args: { command: "synthetic-3-line-stream" },
    };
    activity.actionStarted(action);

    const script =
      process.platform === "win32"
        ? "Write-Output 'line-one'; Start-Sleep -Milliseconds 180; Write-Output 'line-two'; Start-Sleep -Milliseconds 180; Write-Output 'line-three'"
        : "printf 'line-one\\n'; sleep 0.18; printf 'line-two\\n'; sleep 0.18; printf 'line-three\\n'";
    const shell =
      process.platform === "win32"
        ? {
            cmd: "powershell.exe" as const,
            args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
          }
        : { cmd: "/bin/sh" as const, args: ["-c", script] };

    const result = await runCommand(shell.cmd, shell.args, {
      timeoutSeconds: 10,
      maxOutputBytes: 64 * 1024,
      onChunk: (stream, chunk) => activity.actionOutputChunk(action, stream, chunk),
    });
    const exitedAt = Date.now();
    activity.actionFinished(
      action,
      {
        status: "ok",
        exit_code: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: result.truncated,
      },
      120,
    );

    const first = events.find((e) => e.text.includes("line-one"));
    const second = events.find((e) => e.text.includes("line-two"));
    const third = events.find((e) => e.text.includes("line-three"));
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(third).toBeDefined();
    expect(first!.at).toBeLessThan(second!.at);
    expect(second!.at).toBeLessThanOrEqual(exitedAt);
    expect(first!.at).toBeLessThan(exitedAt - 100);
    // Persistent JSONL must not contain raw streamed output lines.
    const persisted = readFileSync(agentActivityLogPath(config), "utf8");
    expect(persisted).not.toContain("line-one");
    expect(persisted).not.toContain("line-two");
    expect(persisted).not.toContain("synthetic-3-line-stream");
  });

  test("distinguishes stderr with exit 0 (DONE), nonzero exit (ERROR), timeout, cancel, and no fabricated exit code", () => {
    const out: string[] = [];
    const renderer = new LiveTerminalRenderer({
      isTTY: false,
      noColor: true,
      columns: 100,
      write: (t) => out.push(t),
    });
    renderer.renderHeader("demo-pc", "operations", 2, "Connected");

    // stderr + exit 0 => DONE
    renderer.startJob("act_job00001", "run_shell", "node warn.js");
    renderer.pushOutputChunk("act_job00001", "stderr", Buffer.from("DeprecationWarning: sample\n"));
    renderer.finishJob("act_job00001", { status: "ok", exit_code: 0 }, 42);

    // nonzero exit => ERROR
    renderer.startJob("act_job00002", "run_shell", "node fail.js");
    renderer.pushOutputChunk("act_job00002", "stderr", Buffer.from("missing config\n"));
    renderer.finishJob("act_job00002", { status: "ok", exit_code: 2 }, 150);

    // timeout => TIMEOUT
    renderer.startJob("act_job00003", "run_shell", "sleep 99");
    renderer.finishJob(
      "act_job00003",
      { status: "error", error_code: "COMMAND_TIMEOUT", exit_code: 124 },
      5000,
    );

    // canceled with undefined exit code => CANCELED without fabricating exit=0
    renderer.startJob("act_job00004", "run_shell", "long-task");
    renderer.finishJob("act_job00004", { status: "error", error_code: "ACTION_CANCELED" }, 80);

    const rendered = out.join("");
    expect(rendered).toContain("DONE     #job00001  ·  42 ms  ·  exit 0");
    expect(rendered).toContain("ERROR    #job00002  ·  150 ms  ·  exit 2");
    expect(rendered).toContain("TIMEOUT  #job00003  ·  5.00 s  ·  exit 124  ·  COMMAND_TIMEOUT");
    expect(rendered).toContain("CANCELED #job00004  ·  80 ms  ·  ACTION_CANCELED");
    expect(rendered).not.toMatch(/#job00004[^\n]*exit /u);
  });

  test("handles concurrent jobs, split UTF-8 Turkish chars, missing trailing newline, CRLF and backpressure drop notice", () => {
    const out: string[] = [];
    const renderer = new LiveTerminalRenderer({
      isTTY: false,
      noColor: true,
      columns: 80,
      maxLiveBytesPerJob: 256,
      write: (t) => out.push(t),
    });
    renderer.renderHeader("demo-pc", "operations", 1, "Connected");

    renderer.startJob("act_aaaa1111", "run_shell", "job-a");
    renderer.startJob("act_bbbb2222", "run_shell", "job-b");

    // Split multi-byte Turkish UTF-8 characters across chunk boundary
    const turkishBytes = Buffer.from("İşlem başarılı: ğüşöçıİ\r\n", "utf8");
    renderer.pushOutputChunk("act_aaaa1111", "stdout", turkishBytes.subarray(0, 7));
    renderer.pushOutputChunk(
      "act_bbbb2222",
      "stdout",
      Buffer.from("progress 10%\rprogress 100%\n"),
    );
    renderer.pushOutputChunk("act_aaaa1111", "stdout", turkishBytes.subarray(7));
    // Partial line without trailing newline
    renderer.pushOutputChunk("act_aaaa1111", "stdout", Buffer.from("partial-end-without-nl"));
    // Trigger backpressure cap on job B
    renderer.pushOutputChunk("act_bbbb2222", "stdout", Buffer.from("x".repeat(400) + "\n"));

    renderer.finishJob("act_aaaa1111", { status: "ok", exit_code: 0 }, 90);
    renderer.finishJob("act_bbbb2222", { status: "ok", exit_code: 0 }, 110);

    const rendered = out.join("");
    expect(rendered).toContain("[#aaaa1111] İşlem başarılı: ğüşöçıİ");
    expect(rendered).toContain("[#bbbb2222] progress 100%");
    expect(rendered).not.toContain("progress 10%");
    expect(rendered).toContain("[#aaaa1111] partial-end-without-nl");
    expect(rendered).toContain("live output notice:");
    expect(rendered).toContain("bytes omitted");
  });

  test("masks secrets split across chunk boundaries and strips untrusted ANSI/OSC control sequences", () => {
    const redactor = new StreamingSecretRedactor();
    const lines: string[] = [];
    // Secret split mid-value across 3 chunks + untrusted OSC title/clipboard + CSI clear screen
    lines.push(
      ...redactor.write(
        Buffer.from(
          "\u001b[2J\u001b]0;pwned-title\u0007\u001b]52;c;YmFk\u0007server=demo.example.org tok",
        ),
      ),
    );
    lines.push(...redactor.write(Buffer.from("en=super_sec")));
    lines.push(...redactor.write(Buffer.from("ret_value_999 ok=true\n")));
    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "sig1234567890"].join(".");
    lines.push(...redactor.write(Buffer.from(`Authorization: Bearer ${fakeJwt}\n`)));
    lines.push(...redactor.write(Buffer.from("Cookie: session=abc123def456\n")));
    lines.push(
      ...redactor.write(Buffer.from("https://alice:hunter2@db.example.org/?api_key=key987654\n")),
    );
    const pemStart = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const pemEnd = ["-----END ", "PRIVATE KEY-----"].join("");
    lines.push(...redactor.write(Buffer.from(`${pemStart}\n`)));
    lines.push(...redactor.write(Buffer.from("synthetic-body-line-not-a-real-key\n")));
    lines.push(...redactor.write(Buffer.from(`${pemEnd}\n`)));
    lines.push(
      ...redactor.write(
        Buffer.from("curl --token \"quoted secret value\" --api-key='single_key' ok\n"),
      ),
    );
    lines.push(...redactor.write(Buffer.from('password="unclosed quote\n')));
    lines.push(...redactor.write(Buffer.from("token=\n")));
    lines.push(...redactor.write(Buffer.from('secret="unterminated_eof')));
    lines.push(...redactor.write(Buffer.from("\nnormal result line stays visible\n")));
    lines.push(...redactor.flush());

    const joined = lines.join("\n");
    expect(joined).toContain("server=demo.example.org");
    expect(joined).toContain("token=[REDACTED]");
    expect(joined).toContain("--token [REDACTED]");
    expect(joined).toContain("--api-key=[REDACTED]");
    expect(joined).toContain("ok=true");
    expect(joined).toContain("normal result line stays visible");
    expect(joined).toContain("[REDACTED PRIVATE KEY]");
    for (const secret of [
      "super_secret_value_999",
      "sig1234567890",
      "abc123def456",
      "hunter2",
      "quoted secret value",
      "single_key",
      "key987654",
      "synthetic-body-line-not-a-real-key",
      "pwned-title",
      "\u001b",
    ]) {
      expect(joined).not.toContain(secret);
    }
    expect(stripUntrustedTerminalSequences("\u001b[31mred\u001b[0m")).toBe("red");
    expect(
      stripUntrustedTerminalSequences("\u001bPignored\u001b\\\u001b7ok\u0000\u007f\u0085\u001b"),
    ).toBe("ok");
    expect(maskTerminalSecrets('password="unclosed\nnext')).toContain('password="unclosed');
    expect(maskTerminalSecrets('password="unclosed\rnext')).toContain('password="unclosed');
    expect(maskTerminalSecrets("token=")).toBe("token=");
    // Single-line PEM block + ultra-long newline-less stream flush
    const singlePem = `${pemStart} inline-body ${pemEnd}`;
    const longRedactor = new StreamingSecretRedactor();
    expect(longRedactor.write("")).toEqual([]);
    expect(longRedactor.write("step1\rstep2\r\r\n")).toEqual(["step2"]);
    expect(longRedactor.write(`${singlePem}\n`)).toEqual(["[REDACTED PRIVATE KEY]"]);
    const huge = longRedactor.write("a".repeat(4200));
    expect(huge.length).toBeGreaterThan(0);
    expect(longRedactor.flush().length).toBeGreaterThan(0);
  });

  test("preserves single header across 3 reconnects, deduplicates transient warnings, and never suppresses security errors", () => {
    const out: string[] = [];
    const renderer = new LiveTerminalRenderer({
      isTTY: false,
      noColor: true,
      columns: 90,
      version: "1.29.0",
      write: (t) => out.push(t),
    });
    renderer.renderHeader("demo-pc", "operations", 3, "Connecting");
    renderer.emitStatusEvent("ok", "agent_ready", "Signed readiness confirmed.");
    renderer.startJob("act_0001aaaa", "run_shell", "node --version");
    renderer.pushOutputChunk("act_0001aaaa", "stdout", Buffer.from("v26.15.0\n"));
    renderer.finishJob("act_0001aaaa", { status: "ok", exit_code: 0 }, 25);

    for (let i = 0; i < 3; i++) {
      renderer.emitStatusEvent(
        "warn",
        "disconnected",
        "Connection closed. Reconnecting automatically.",
      );
      renderer.renderHeader("demo-pc", "operations", 3, "Connecting");
    }
    renderer.emitStatusEvent("warn", "signature_rejected", "Invalid control-plane signature.");
    renderer.emitStatusEvent("warn", "signature_rejected", "Invalid control-plane signature.");
    renderer.emitStatusEvent("ok", "agent_ready", "Connection restored. Ready for requests.");

    const rendered = out.join("");
    expect(rendered.match(/SSH MCP Pro 1\.29\.0/gu)).toHaveLength(1);
    expect(rendered).toContain("v26.15.0");
    expect(rendered).toContain("repeat ×2");
    expect(rendered).toContain("repeat ×3");
    // Security errors must appear verbatim each time without repeat suppression.
    expect(rendered.match(/Invalid control-plane signature\./gu)).toHaveLength(2);
    expect(rendered).toContain("Connection restored. Ready for requests.");
  });

  test("renders cleanly at 60, 80 and 120 columns in both color and NO_COLOR modes without clipping", () => {
    const longPath =
      "C:\\Users\\demo\\workspace\\very-long-nested-project-directory\\packages\\ssh-mcp-pro\\src\\remote\\agent-live-terminal.ts";
    for (const columns of [60, 80, 120]) {
      for (const noColor of [true, false]) {
        const out: string[] = [];
        const renderer = new LiveTerminalRenderer({
          isTTY: true,
          noColor,
          columns,
          version: "1.29.0",
          write: (t) => out.push(t),
        });
        renderer.renderHeader("demo-pc", "operations", 3, "Connected");
        renderer.startJob("act_wrap1234", "run_shell", `ls ${longPath}`);
        renderer.pushOutputChunk("act_wrap1234", "stdout", Buffer.from(longPath + "\n"));
        renderer.finishJob("act_wrap1234", { status: "ok", exit_code: 0 }, 12);
        const text = out.join("");
        if (noColor) {
          expect(text).not.toContain("\u001b[");
        } else {
          expect(text).toContain("\u001b[");
        }
        // Rejoin wrapped lines and verify no path character was clipped.
        const stripped = stripUntrustedTerminalSequences(text).replaceAll(/\n\s+/gu, "");
        expect(stripped).toContain("agent-live-terminal.ts");
      }
    }
  });

  test("blocks browser/file content streaming and respects hideCommands policy", () => {
    const config = makeConfigPath();
    const out: string[] = [];
    const activity = new AgentActivityLog(config, {
      live: true,
      hideCommands: true,
      terminal: {
        isTTY: false,
        noColor: true,
        columns: 90,
        write: (t) => out.push(t),
      },
    });
    const shellAction = {
      action_id: "act_hide1111",
      tool: "run_shell",
      args: { command: "python secret_script.py --arg value" },
    };
    activity.actionStarted(shellAction);
    const fileAction = {
      action_id: "act_file2222",
      tool: "file_read",
      args: { path: "/etc/hosts" },
    };
    activity.actionStarted(fileAction);
    activity.actionOutputChunk(fileAction, "stdout", Buffer.from("private-file-body\n"));

    for (const tool of BROWSER_TOOLS) {
      const browserAction = { action_id: "act_brow3333", tool, args: {} };
      activity.actionOutputChunk(browserAction, "stdout", Buffer.from("private-page-dom\n"));
    }

    const rendered = out.join("");
    expect(rendered).not.toContain("secret_script.py");
    expect(rendered).not.toContain("private-file-body");
    expect(rendered).not.toContain("private-page-dom");
    expect(readAgentActivity(config).length).toBeGreaterThanOrEqual(2);
  });

  test("covers inline TTY status updates, policy updates, verbose cwd, and reconnect notices", () => {
    const out: string[] = [];
    const renderer = new LiveTerminalRenderer({
      isTTY: true,
      noColor: false,
      columns: 80,
      version: "1.29.0",
      verbose: false,
      write: (t) => out.push(t),
    });
    renderer.renderHeader("demo-pc", "read-only", 1, "Connecting");
    renderer.updatePolicy("operations", 2);
    renderer.emitStatusEvent("info", "transport_open", "Transport open.");
    renderer.emitStatusEvent("ok", "agent_ready", "Ready now.");
    renderer.emitStatusEvent("warn", "disconnected", "Socket closed.");
    renderer.emitStatusEvent("warn", "reconnecting", "Retrying in 2 s.");
    renderer.emitStatusEvent("error", "connection_denied", "Rejected by server.");
    renderer.emitStatusEvent("info", "custom_info", "Info note.");
    renderer.emitStatusEvent("ok", "custom_ok", "Ok note.");
    renderer.emitStatusEvent("warn", "custom_warn", "Warn note.");
    renderer.emitStatusEvent("error", "custom_err", "Error note.");
    renderer.startJob("act_f1", "file_read", "notes.md", "/tmp");
    renderer.finishJob("act_f1", { status: "ok", exit_code: 0, truncated: true }, 5);
    const joined = out.join("");
    expect(joined).toContain("operations (v2)");
    expect(joined).toContain("truncated");
    expect(joined).toContain("FILE_READ");

    const verboseOut: string[] = [];
    const verboseRenderer = new LiveTerminalRenderer({
      isTTY: false,
      noColor: true,
      columns: 80,
      verbose: true,
      write: (t) => verboseOut.push(t),
    });
    verboseRenderer.renderHeader("demo-pc", "operations", 2, "Connecting", {
      logPath: "/tmp/agent-activity.jsonl",
    });
    verboseRenderer.startJob("act_v1", "run_shell", "echo hi", "/workspace");
    verboseRenderer.finishJob("act_v1", { status: "ok", exit_code: 0 }, 10);
    expect(verboseOut.join("")).toContain("/tmp/agent-activity.jsonl");
    expect(verboseOut.join("")).toContain("cwd: /workspace");
  });
});
