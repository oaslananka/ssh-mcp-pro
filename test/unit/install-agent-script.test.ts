import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const script = path.join(repoRoot, "scripts/install-agent.sh");
const windowsScript = path.join(repoRoot, "scripts/install-agent.ps1");

function runScript(...args: string[]) {
  return spawnSync("bash", [script, ...args], { encoding: "utf8", timeout: 5_000 });
}

describe.skipIf(process.platform === "win32")("agent bootstrap Bash validation", () => {
  test("retains Bash syntax compatibility", () => {
    const result = spawnSync("bash", ["-n", script], { encoding: "utf8" });
    expect(result.status).toBe(0);
  });

  test("displays usage without installing or enrolling", () => {
    const result = runScript("--help");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--server");
    expect(result.stdout).toContain("--system");
  });

  test.each([
    [[], "--server is required"],
    [["--server", "https://example.invalid"], "--token is required"],
    [["--token", "test-placeholder"], "--server is required"],
    [["--server", "", "--token", "test-placeholder"], "--server is required"],
    [
      ["--server", "https://example.invalid", "--token", "test-placeholder", "--alias", ""],
      "--alias must not be empty",
    ],
    [["--unsupported"], "unknown argument: --unsupported"],
  ])("rejects invalid bootstrap arguments without running npm: %j", (args, expected) => {
    const result = runScript(...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(expected);
  });
});

describe("Linux agent user-service persistence guard", () => {
  test("warns WSL users that linger does not keep the Windows-hosted instance alive", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain("grep -qi microsoft /proc/sys/kernel/osrelease");
    expect(source).toContain("For always-on Windows use the native Windows agent");
    expect(source).not.toContain("wsl --shutdown");
  });

  test("cannot silently ignore a failed loginctl linger setup", () => {
    const source = readFileSync(script, "utf8");
    expect(source).not.toContain('loginctl enable-linger "$USER" >/dev/null 2>&1 || true');
    expect(source).toContain('if ! loginctl enable-linger "$USER"');
    expect(source).toContain("sudo loginctl enable-linger");
  });
});

describe("Windows agent Scheduled Task launcher", () => {
  test("uses Windows CMD shims for install and enrollment under restrictive PowerShell policies", () => {
    const content = readFileSync(windowsScript, "utf8");
    expect(content).toContain(
      "Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1",
    );
    expect(content).toContain('& $npmCmd install -g "ssh-mcp-pro@$Version"');
    expect(content).toContain(
      "Get-Command ssh-mcp-pro-agent.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1",
    );
    expect(content).toContain("& $agentCmd enroll --server $Server --token $Token --alias $Alias");
    expect(content).not.toContain("& $agentBin enroll");
    expect(content).not.toContain("npm install -g");
  });

  test("starts npm's CMD shim, not the PowerShell wrapper", () => {
    const content = readFileSync(windowsScript, "utf8");
    expect(content).toContain("Get-Command ssh-mcp-pro-agent.cmd -CommandType Application");
    expect(content).toContain(
      'New-ScheduledTaskAction -Execute "cmd.exe" -Argument $taskArguments',
    );
    expect(content).toContain("/d /s /c");
    expect(content).toContain('""{0}" run"');
  });
});

describe.skipIf(process.platform !== "win32")("Windows restricted-policy enrollment smoke", () => {
  test("refuses browser enrollment before package setup when the device already has an identity", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "ssh-agent-existing-win-"));
    try {
      const config = path.join(root, "agent.json");
      writeFileSync(config, "existing fixture identity");
      const wrapper = [
        '$ErrorActionPreference = "Stop"',
        'function Get-Command { throw "Unexpected package setup" }',
        "$source = [System.IO.File]::ReadAllText($env:TEST_INSTALL_SCRIPT)",
        '& ([scriptblock]::Create($source)) -Server "https://example.invalid" -Browser',
      ].join("; ");
      const result = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Restricted", "-Command", wrapper],
        {
          encoding: "utf8",
          timeout: 15_000,
          env: {
            ...process.env,
            SSHAUTOMATOR_AGENT_CONFIG: config,
            TEST_INSTALL_SCRIPT: windowsScript,
          },
        },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("already enrolled");
      expect(readFileSync(config, "utf8")).toBe("existing fixture identity");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const manualTask = ["agent:enroll", "task:registered", "task:started"];
  test.each([
    {
      name: "registers a manual task using CMD wrappers when releases cannot be verified",
      args: "",
      env: {},
      steps: ["agent:update auto-preflight", ...manualTask],
    },
    {
      name: "turns automatic updates on when releases can be verified",
      args: "",
      env: { TEST_AUTO: "1" },
      steps: ["agent:update auto-preflight", "agent:enroll", "agent:update install-windows"],
    },
    {
      name: "falls back to a manual task when the supervisor install leaves nothing behind",
      args: "",
      env: { TEST_AUTO: "1", TEST_AUTO_FAILS: "1" },
      steps: [
        "agent:update auto-preflight",
        "agent:enroll",
        "agent:update install-windows",
        "agent:update auto-disable",
        "task:registered",
        "task:started",
      ],
    },
    {
      name: "keeps updates manual when asked to",
      args: " -NoAutoUpdate",
      env: { TEST_AUTO: "1" },
      steps: manualTask,
    },
  ])("$name", ({ args, env, steps }) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "ssh-agent-win-smoke-"));
    const shim = path.join(root, "shims");
    const log = path.join(root, "operations.txt");
    mkdirSync(shim);
    try {
      writeFileSync(
        path.join(shim, "npm.cmd"),
        '@echo off\r\necho npm:%1>>"%TEST_LOG%"\r\nexit /b 0\r\n',
      );
      writeFileSync(path.join(shim, "npm.ps1"), 'throw "npm.ps1 must not execute"\r\n');
      writeFileSync(
        path.join(shim, "ssh-mcp-pro-agent.cmd"),
        [
          "@echo off",
          'if "%1"=="update" (echo agent:update %2>>"%TEST_LOG%") else (echo agent:%1>>"%TEST_LOG%")',
          'if "%2"=="auto-preflight" if not "%TEST_AUTO%"=="1" exit /b 1',
          'if "%2"=="install-windows" if "%TEST_AUTO_FAILS%"=="1" exit /b 1',
          "exit /b 0",
          "",
        ].join("\r\n"),
      );
      writeFileSync(
        path.join(shim, "ssh-mcp-pro-agent.ps1"),
        'throw "agent.ps1 must not execute"\r\n',
      );

      const wrapper = [
        '$ErrorActionPreference = "Stop"',
        "function Get-ScheduledTask { }",
        'function New-ScheduledTaskAction { return "action" }',
        'function New-ScheduledTaskTrigger { return "trigger" }',
        'function New-ScheduledTaskSettingsSet { return "settings" }',
        'function Register-ScheduledTask { Add-Content $env:TEST_LOG "task:registered"; return "ok" }',
        'function Start-ScheduledTask { Add-Content $env:TEST_LOG "task:started" }',
        "$source = [System.IO.File]::ReadAllText($env:TEST_INSTALL_SCRIPT)",
        '& ([scriptblock]::Create($source)) -Server "https://example.invalid" -Token "disposable-test" -Alias "test-device"' +
          args,
      ].join("; ");
      const result = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Restricted", "-Command", wrapper],
        {
          encoding: "utf8",
          timeout: 15_000,
          env: {
            ...process.env,
            PATH: [shim, process.env.PATH ?? ""].join(path.delimiter),
            SSHAUTOMATOR_AGENT_CONFIG: path.join(root, "agent.json"),
            TEST_LOG: log,
            TEST_INSTALL_SCRIPT: windowsScript,
            ...env,
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(log, "utf8").trim().split(/\r?\n/u)).toEqual(["npm:install", ...steps]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "Linux npm global bin regression",
  () => {
    function stubFile(filename: string, body: string) {
      writeFileSync(filename, "#!/usr/bin/env bash\nset -euo pipefail\n" + body + "\n", {
        mode: 0o755,
      });
    }

    function setupInstaller(installAgent: boolean) {
      const root = mkdtempSync(path.join(os.tmpdir(), "ssh-mcp-pro-bootstrap-"));
      const shimDir = path.join(root, "shims");
      const home = path.join(root, "home");
      const prefix = path.join(root, "npm-global");
      const globalBin = path.join(prefix, "bin");
      const enrollLog = path.join(root, "enrollment.log");
      const installLog = path.join(root, "install.log");
      const serviceLog = path.join(root, "service.log");
      const serviceState = path.join(root, "service.state");
      mkdirSync(shimDir);
      mkdirSync(home);
      mkdirSync(globalBin, { recursive: true });

      stubFile(
        path.join(shimDir, "npm"),
        [
          'case "$1" in',
          '  prefix) [[ "${2:-}" == "-g" ]] || exit 11; printf "%s\\n" "$MOCK_NPM_PREFIX" ;;',
          '  install) [[ "${2:-}" == "-g" ]] || exit 12; printf "installed\\n" >> "$MOCK_INSTALL_LOG"; umask > "$MOCK_INSTALL_LOG.mask" ;;',
          "  *) exit 13 ;;",
          "esac",
        ].join("\n"),
      );
      stubFile(
        path.join(shimDir, "systemctl"),
        [
          'printf "%s\\n" "$*" >> "$MOCK_SERVICE_LOG"',
          'case "$*" in',
          '  "--user restart ssh-mcp-pro-agent.service") printf "restarted\\n" > "$MOCK_SERVICE_STATE" ;;',
          "esac",
        ].join("\n"),
      );
      stubFile(
        path.join(shimDir, "loginctl"),
        'if [[ "${MOCK_LINGER_FAILURE:-}" == "1" ]]; then exit 17; fi',
      );

      const agentBin = path.join(globalBin, "ssh-mcp-pro-agent");
      if (installAgent) {
        stubFile(
          agentBin,
          [
            'printf "%s|%s\\n" "$(id -u)" "$*" >> "$MOCK_ENROLL_LOG"',
            'case "$*" in',
            '  "update auto-preflight") [[ "${MOCK_AUTO_AVAILABLE:-}" == "1" ]] || exit 1 ;;',
            '  "update install-systemd") [[ "${MOCK_AUTO_INSTALL_FAILURE:-}" != "1" ]] || exit 1 ;;',
            "esac",
          ].join("\n"),
        );
      }

      const env = {
        ...process.env,
        PATH: [shimDir, path.dirname(process.execPath), process.env.PATH ?? "/usr/bin:/bin"].join(
          path.delimiter,
        ),
        HOME: home,
        SSHAUTOMATOR_AGENT_CONFIG: path.join(home, ".sshautomator", "agent.json"),
        USER: process.env.USER ?? "test-user",
        MOCK_NPM_PREFIX: prefix,
        MOCK_ENROLL_LOG: enrollLog,
        MOCK_INSTALL_LOG: installLog,
        MOCK_SERVICE_LOG: serviceLog,
        MOCK_SERVICE_STATE: serviceState,
      };

      const run = (...args: string[]) =>
        spawnSync(
          "bash",
          [
            script,
            "--server",
            "https://example.invalid",
            "--token",
            "placeholder",
            "--alias",
            "linux-test",
            ...args,
          ],
          { encoding: "utf8", env, timeout: 5_000 },
        );

      return {
        root,
        home,
        globalBin,
        agentBin,
        enrollLog,
        installLog,
        serviceLog,
        serviceState,
        env,
        run,
        cleanup: () => rmSync(root, { recursive: true, force: true }),
      };
    }

    test.each(["file", "stdin"])(
      "bootstraps user-local Node from %s without root when Node is missing or unusable",
      (source) => {
        const mock = setupInstaller(true);
        try {
          const localNode = path.join(mock.root, "private-node");
          mkdirSync(localNode);
          writeFileSync(
            path.join(localNode, "node"),
            '#!/usr/bin/env bash\nexec "' + process.execPath + '" "$@"\n',
            { mode: 0o755 },
          );
          writeFileSync(
            path.join(localNode, "npm"),
            [
              "#!/usr/bin/env bash",
              'case "$1" in',
              '  prefix) printf "%s\\n" "$MOCK_NPM_PREFIX" ;;',
              '  install) printf "installed\\n" >> "$MOCK_INSTALL_LOG"; umask > "$MOCK_INSTALL_LOG.mask" ;;',
              "  *) exit 13 ;;",
              "esac",
            ].join("\n") + "\n",
            { mode: 0o755 },
          );
          const localScript = path.join(mock.root, "install-agent.sh");
          writeFileSync(localScript, readFileSync(script, "utf8"));
          writeFileSync(
            path.join(mock.root, "bootstrap-node-lts.sh"),
            'bootstrap_node_lts() { printf "%s\\n" "$MOCK_PRIVATE_NODE"; }\n',
          );
          const shadowNode = path.join(mock.root, "shims", "node");
          writeFileSync(shadowNode, "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });

          const downloadLog = path.join(mock.root, "download.log");
          stubFile(
            path.join(mock.root, "shims", "curl"),
            [
              '[[ "${!#}" == "https://raw.githubusercontent.com/oaslananka/ssh-mcp-pro/main/scripts/bootstrap-node-lts.sh" ]] || exit 18',
              'while [[ "$1" != "-o" ]]; do shift; done',
              'cp "$MOCK_BOOTSTRAP_HELPER" "$2"',
              'printf "downloaded\n" > "$MOCK_DOWNLOAD_LOG"',
            ].join("\n"),
          );
          const result = spawnSync(
            "bash",
            [
              ...(source === "file" ? [localScript] : ["-s", "--"]),
              "--server",
              "https://example.invalid",
              "--token",
              "placeholder",
              "--alias",
              "linux-test",
            ],
            {
              encoding: "utf8",
              timeout: 5_000,
              cwd: mock.root,
              input: source === "stdin" ? readFileSync(localScript, "utf8") : undefined,
              env: {
                ...mock.env,
                MOCK_PRIVATE_NODE: path.join(localNode, "node"),
                MOCK_BOOTSTRAP_HELPER: path.join(mock.root, "bootstrap-node-lts.sh"),
                MOCK_DOWNLOAD_LOG: downloadLog,
              },
            },
          );
          expect(result.status, result.stderr).toBe(0);
          expect(result.stderr).not.toContain("unbound variable");
          expect(existsSync(downloadLog)).toBe(source === "stdin");
          expect(readFileSync(mock.enrollLog, "utf8")).toContain("enroll --server");
          expect(readFileSync(mock.serviceState, "utf8")).toBe("restarted\n");
          expect(
            readFileSync(
              path.join(mock.home, ".config/systemd/user/ssh-mcp-pro-agent.service"),
              "utf8",
            ),
          ).toContain(path.join(localNode, "node"));
        } finally {
          mock.cleanup();
        }
      },
    );

    test("refuses browser enrollment of an existing identity before installing or restarting", () => {
      const mock = setupInstaller(true);
      try {
        const config = path.join(mock.home, ".sshautomator", "agent.json");
        mkdirSync(path.dirname(config), { recursive: true });
        writeFileSync(config, "existing fixture identity");
        const result = spawnSync(
          "bash",
          [script, "--server", "https://example.invalid", "--browser"],
          {
            encoding: "utf8",
            env: { ...mock.env, SSHAUTOMATOR_AGENT_CONFIG: config },
            timeout: 5_000,
          },
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("already enrolled");
        expect(existsSync(mock.installLog)).toBe(false);
        expect(existsSync(mock.enrollLog)).toBe(false);
        expect(existsSync(mock.serviceLog)).toBe(false);
        expect(readFileSync(config, "utf8")).toBe("existing fixture identity");
      } finally {
        mock.cleanup();
      }
    });
    test("supports same-device browser enrollment without placing a token on the agent command line", () => {
      const mock = setupInstaller(true);
      try {
        const result = spawnSync(
          "bash",
          [script, "--server", "https://example.invalid", "--browser", "--alias", "linux-test"],
          { encoding: "utf8", env: mock.env, timeout: 5_000 },
        );
        expect(result.status, result.stderr).toBe(0);
        const used = readFileSync(mock.enrollLog, "utf8");
        expect(used).toContain(
          "enroll --server https://example.invalid --browser --alias linux-test",
        );
        expect(used).not.toContain("--token");
        expect(readFileSync(mock.serviceState, "utf8")).toBe("restarted\n");
      } finally {
        mock.cleanup();
      }
    });

    test("uses npm's global prefix/bin even when absent from PATH", () => {
      const mock = setupInstaller(true);
      try {
        expect(mock.env.PATH.split(path.delimiter)).not.toContain(mock.globalBin);
        const result = mock.run();
        expect(result.status).toBe(0);
        expect(readFileSync(mock.installLog, "utf8")).toContain("installed");
        const expectedEnrollmentArgs = [
          "enroll",
          "--server",
          "https://example.invalid",
          "--token",
          "placeholder",
          "--alias",
          "linux-test",
        ].join(" ");
        expect(readFileSync(mock.enrollLog, "utf8")).toContain(
          `${process.getuid?.()}|${expectedEnrollmentArgs}`,
        );
        const unit = readFileSync(
          path.join(mock.home, ".config/systemd/user/ssh-mcp-pro-agent.service"),
          "utf8",
        );
        expect(unit).toContain('ExecStart="' + process.execPath + '" "' + mock.agentBin + '" run');
        expect(unit).toContain(path.dirname(mock.agentBin));
        expect(readFileSync(mock.serviceLog, "utf8")).toBe(
          "--user daemon-reload\n--user enable ssh-mcp-pro-agent.service\n--user restart ssh-mcp-pro-agent.service\n",
        );
        expect(readFileSync(mock.serviceState, "utf8")).toBe("restarted\n");
      } finally {
        mock.cleanup();
      }
    });

    test("creates user service files and installs packages under a private umask", () => {
      const mock = setupInstaller(true);
      try {
        const result = mock.run();
        expect(result.status, result.stderr).toBe(0);
        const directory = path.join(mock.home, ".config/systemd/user");
        expect(statSync(directory).mode & 0o077).toBe(0);
        expect(statSync(path.join(directory, "ssh-mcp-pro-agent.service")).mode & 0o077).toBe(0);
        expect(readFileSync(mock.installLog + ".mask", "utf8").trim()).toBe("0077");
      } finally {
        mock.cleanup();
      }
    });

    test("reports incomplete setup when user linger cannot be enabled after service start", () => {
      const mock = setupInstaller(true);
      try {
        Object.assign(mock.env, { MOCK_LINGER_FAILURE: "1" });
        const result = mock.run();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("loginctl");
        expect(result.stderr).toContain("sudo loginctl enable-linger");
        expect(result.stdout).not.toContain("install-agent: done");
        expect(readFileSync(mock.serviceState, "utf8")).toBe("restarted\n");
        expect(readFileSync(mock.enrollLog, "utf8")).toContain("enroll --server");
      } finally {
        mock.cleanup();
      }
    });

    test("restarts a previously running user service after re-enrollment", () => {
      const mock = setupInstaller(true);
      try {
        writeFileSync(mock.serviceState, "running\n");
        const result = mock.run();
        expect(result.status).toBe(0);
        expect(readFileSync(mock.serviceState, "utf8")).toBe("restarted\n");
        const commands = readFileSync(mock.serviceLog, "utf8").trim().split("\n");
        expect(commands).toEqual([
          "--user daemon-reload",
          "--user enable ssh-mcp-pro-agent.service",
          "--user restart ssh-mcp-pro-agent.service",
        ]);
        expect(readFileSync(mock.enrollLog, "utf8")).toContain("enroll --server");
      } finally {
        mock.cleanup();
      }
    });

    test("rejects a missing npm global binary before enrollment or systemd", () => {
      const mock = setupInstaller(false);
      try {
        const result = mock.run();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("missing or not executable");
        expect(readFileSync(mock.installLog, "utf8")).toContain("installed");
        expect(() => readFileSync(mock.enrollLog, "utf8")).toThrow();
        expect(() => readFileSync(mock.serviceLog, "utf8")).toThrow();
      } finally {
        mock.cleanup();
      }
    });

    const unitOf = (mock: ReturnType<typeof setupInstaller>) =>
      path.join(mock.home, ".config/systemd/user/ssh-mcp-pro-agent.service");

    test("turns automatic updates on for a new device that can verify releases", () => {
      const mock = setupInstaller(true);
      try {
        Object.assign(mock.env, { MOCK_AUTO_AVAILABLE: "1" });
        const result = mock.run();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("verified automatic stable updates enabled");
        const calls = readFileSync(mock.enrollLog, "utf8");
        expect(calls.indexOf("update auto-preflight")).toBeLessThan(calls.indexOf("enroll --"));
        expect(calls).toContain("update install-systemd");
        expect(existsSync(unitOf(mock))).toBe(false);
      } finally {
        mock.cleanup();
      }
    });

    test("installs with manual updates when releases cannot be verified", () => {
      const mock = setupInstaller(true);
      try {
        const result = mock.run();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("automatic updates are off");
        expect(readFileSync(mock.enrollLog, "utf8")).not.toContain("update install-systemd");
        expect(existsSync(unitOf(mock))).toBe(true);
      } finally {
        mock.cleanup();
      }
    });

    test("still connects the device when the supervisor install leaves no service behind", () => {
      const mock = setupInstaller(true);
      try {
        Object.assign(mock.env, { MOCK_AUTO_AVAILABLE: "1", MOCK_AUTO_INSTALL_FAILURE: "1" });
        const result = mock.run();
        expect(result.status, result.stderr).toBe(0);
        expect(readFileSync(mock.enrollLog, "utf8")).toContain("update auto-disable");
        expect(existsSync(unitOf(mock))).toBe(true);
        expect(readFileSync(mock.serviceState, "utf8")).toBe("restarted\n");
      } finally {
        mock.cleanup();
      }
    });

    test.each([
      ["--no-auto-update was given", ["--no-auto-update"], false],
      ["an agent service already exists", [], true],
    ])("does not try automatic updates when %s", (_name, args, hasUnit) => {
      const mock = setupInstaller(true);
      try {
        Object.assign(mock.env, { MOCK_AUTO_AVAILABLE: "1" });
        if (hasUnit) {
          mkdirSync(path.dirname(unitOf(mock)), { recursive: true, mode: 0o700 });
          writeFileSync(unitOf(mock), "existing unit\n");
        }
        const result = mock.run(...args);
        expect(result.status, result.stderr).toBe(0);
        expect(readFileSync(mock.enrollLog, "utf8")).not.toContain("update ");
      } finally {
        mock.cleanup();
      }
    });

    test("--system refuses non-root callers before npm install", () => {
      const mock = setupInstaller(true);
      try {
        const result = mock.run("--system");
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("--system requires root");
        expect(() => readFileSync(mock.installLog, "utf8")).toThrow();
      } finally {
        mock.cleanup();
      }
    });

    test("does not trust user-managed npm prefixes for system installs", () => {
      const mock = setupInstaller(true);
      try {
        const source = readFileSync(script, "utf8");
        const start = source.indexOf("trusted_system_path() {");
        const end = source.indexOf('\n\nif [[ "$SCOPE" == "$SYSTEM_SCOPE" ]]; then', start);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(end).toBeGreaterThan(start);
        const functionSource = source.slice(start, end);
        const result = spawnSync(
          "bash",
          ["-c", functionSource + '\ntrusted_system_path "$1"', "test", mock.root],
          { encoding: "utf8", timeout: 5_000 },
        );
        expect(result.status).toBe(1);
        const trusted = spawnSync(
          "bash",
          ["-c", functionSource + '\ntrusted_system_path "$1"', "test", "/usr/bin"],
          { encoding: "utf8", timeout: 5_000 },
        );
        expect(trusted.status).toBe(0);
        expect(source).toContain('trusted_system_path "$NODE_BIN"');
        expect(source).toContain('trusted_system_path "$NPM_BIN"');
        expect(source).toContain('trusted_system_path "$NPM_GLOBAL_PREFIX"');
      } finally {
        mock.cleanup();
      }
    });

    test("--system rejects a user-local runtime before any package installation", () => {
      const mock = setupInstaller(true);
      try {
        // Only Bash command lookup and id -u are stubbed; no real root process
        // and no npm install, enrollment, or systemd operation is performed.
        const isolatedProbe = path.join(mock.root, "preflight-probe.sh");
        stubFile(
          isolatedProbe,
          [
            'id() { if [[ "${1:-}" == "-u" ]]; then printf "0\\n"; else /usr/bin/id "$@"; fi; }',
            'command() { if [[ "${1:-}" == "-v" && "${2:-}" == "node" ]]; then printf "%s\\n" "$MOCK_NODE"; else builtin command "$@"; fi; }',
            "export -f id command",
            'exec /usr/bin/bash "$@"',
          ].join("\n"),
        );
        const result = spawnSync(
          "/usr/bin/bash",
          [
            isolatedProbe,
            script,
            "--server",
            "https://example.invalid",
            "--token",
            "placeholder",
            "--alias",
            "linux-test",
            "--system",
          ],
          {
            encoding: "utf8",
            timeout: 5_000,
            env: {
              ...mock.env,
              SUDO_USER: "root",
              MOCK_NODE: path.join(mock.root, "user-node"),
              NODE_BIN: path.join(mock.root, "user-node"),
              NPM_BIN: path.join(mock.root, "shims", "npm"),
            },
          },
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("--system needs root-owned system Node.js");
        const missingSystemNode = spawnSync(
          "/usr/bin/bash",
          [
            isolatedProbe,
            script,
            "--server",
            "https://example.invalid",
            "--token",
            "placeholder",
            "--alias",
            "linux-test",
            "--system",
          ],
          {
            encoding: "utf8",
            timeout: 5_000,
            env: {
              ...mock.env,
              SUDO_USER: "root",
              MOCK_NODE: "",
              NPM_BIN: path.join(mock.root, "shims", "npm"),
            },
          },
        );
        expect(missingSystemNode.status).toBe(1);
        expect(missingSystemNode.stderr).toContain("--system needs root-owned system Node.js");
        expect(() => readFileSync(mock.installLog, "utf8")).toThrow();
        expect(() => readFileSync(mock.enrollLog, "utf8")).toThrow();
        expect(() => readFileSync(mock.serviceLog, "utf8")).toThrow();
      } finally {
        mock.cleanup();
      }
    });

    test.each([
      {
        name: "installs a system service for root, with its own Node when there is none",
        args: ["--token", "placeholder"],
        status: 41,
        output: ["running as root", "runs as 'root'", "in /opt/ssh-mcp-pro", "mkdir -p /opt/"],
      },
      {
        name: "sends root on a server to the command that needs no browser",
        args: ["--browser"],
        status: 1,
        output: ["running as root", "That computer has no browser", "without sudo"],
      },
    ])("$name", ({ args, status, output }) => {
      const mock = setupInstaller(true);
      try {
        // Pretend to be root on a computer without Node; stop at the first change.
        const probe = path.join(mock.root, "root-probe.sh");
        stubFile(
          probe,
          [
            'id() { if [[ "${1:-}" == "-u" ]]; then printf "0\\n"; else /usr/bin/id "$@"; fi; }',
            'command() { if [[ "${1:-}" == "-v" && "${2:-}" == n* ]]; then return 1; else builtin command "$@"; fi; }',
            'mkdir() { printf "mkdir %s\\n" "$*" >&2; exit 41; }',
            "export -f id command mkdir",
            "unset SUDO_USER NODE_BIN NPM_BIN",
            'exec /usr/bin/bash "$@"',
          ].join("\n"),
        );
        const result = spawnSync(
          "/usr/bin/bash",
          [probe, script, "--server", "https://example.invalid", ...args],
          { encoding: "utf8", timeout: 5_000, env: mock.env },
        );
        expect(result.status, result.stderr).toBe(status);
        for (const text of output) expect(result.stdout + result.stderr).toContain(text);
        for (const log of [mock.installLog, mock.enrollLog, mock.serviceLog]) {
          expect(existsSync(log)).toBe(false);
        }
      } finally {
        mock.cleanup();
      }
    });

    test("enrollment and systemd use the same system service identity", () => {
      const source = readFileSync(script, "utf8");
      expect(source).toContain('RUN_USER="${SUDO_USER:-root}"');
      expect(source).toContain('/usr/sbin/runuser -u "$RUN_USER"');
      expect(source).toContain('echo "User=${RUN_USER}"');
      expect(source).toContain("systemctl enable ssh-mcp-pro-agent.service");
      expect(source).toContain("systemctl restart ssh-mcp-pro-agent.service");
      expect(source).toContain("user service must not be installed as root");
    });
  },
);

const windowsTaskRepair = path.join(repoRoot, "scripts/repair-agent-task.ps1");

describe("Windows legacy scheduled-task repair", () => {
  test("requires explicit admin privilege and changes only the running-time limit", () => {
    const source = readFileSync(windowsTaskRepair, "utf8");
    expect(source).toContain("IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)");
    expect(source).toContain('ExecutionTimeLimit -eq "PT0S"');
    expect(source).toContain('ExecutionTimeLimit -ne "PT72H"');
    expect(source).toContain('ExecutionTimeLimit = "PT0S"');
    expect(source).toContain("Set-ScheduledTask -TaskName $TaskName -Settings $settings");
    expect(source).toContain("Get-ScheduledTask -TaskName $TaskName");
    expect(source).toContain("ssh-mcp-pro-agent");
    expect(source).toContain("Arguments -notmatch");
    expect(source).not.toContain("Register-ScheduledTask");
    expect(source).not.toContain("Unregister-ScheduledTask");
    expect(source).not.toContain("Start-ScheduledTask");
    expect(source).not.toContain("Stop-ScheduledTask");
    expect(source).not.toContain("enroll --");
    expect(source).not.toContain("npm install");
  });

  test("documents a token-free elevated repair path that preserves enrollment", () => {
    const instructions = readFileSync(path.join(repoRoot, "docs/adding-a-device.md"), "utf8");
    expect(instructions).toContain("repair-agent-task.ps1");
    expect(instructions).toContain("administrator PowerShell");
    expect(instructions).toContain("does not require a new enrollment token");
  });
});

describe.skipIf(process.platform !== "win32")("Windows repair script syntax", () => {
  test("parses in Windows PowerShell without running system commands", () => {
    const program = [
      "$tokens = $null; $errors = $null",
      "[System.Management.Automation.Language.Parser]::ParseFile($env:TEST_REPAIR_SCRIPT, [ref]$tokens, [ref]$errors) | Out-Null",
      "if ($errors.Count -gt 0) { throw ($errors | Out-String) }",
    ].join("; ");
    const result = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", program],
      {
        encoding: "utf8",
        timeout: 12_000,
        env: { ...process.env, TEST_REPAIR_SCRIPT: windowsTaskRepair },
      },
    );
    expect(result.status, result.stderr).toBe(0);
  });
});
