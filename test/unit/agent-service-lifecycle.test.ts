import { describe, expect, test, vi } from "vitest";
import {
  executeAgentServiceLifecycle,
  type ServiceLifecycleDeps,
} from "../../src/remote/agent-service-lifecycle.js";

function createFakeDeps(
  platform: NodeJS.Platform,
  options: { existingFiles?: string[]; existingTasks?: string[] } = {},
) {
  const files = new Set(options.existingFiles ?? []);
  const tasks = new Set(options.existingTasks ?? []);
  const lines: string[] = [];
  const commands: Array<[string, string[]]> = [];

  const deps: ServiceLifecycleDeps = {
    platform,
    homeDir: platform === "win32" ? "C:\\Users\\Test User" : "/home/test user",
    configPath:
      platform === "win32"
        ? "C:\\Users\\Test User\\.sshautomator\\agent.json"
        : "/home/test user/.sshautomator/agent.json",
    keyPath:
      platform === "win32"
        ? "C:\\Users\\Test User\\.sshautomator\\agent-ed25519.json"
        : "/home/test user/.sshautomator/agent-ed25519.json",
    run: vi.fn((command: string, args: string[]) => {
      commands.push([command, args]);
      if (command === "schtasks.exe" && args[0] === "/Query") {
        const name = args[2] ?? "";
        return { status: tasks.has(name) ? 0 : 1, stdout: "", stderr: "" };
      }
      if (command === "schtasks.exe" && args[0] === "/Delete") {
        tasks.delete(args[2] ?? "");
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    }),
    exists: (target: string) => files.has(target),
    removeFile: (target: string) => {
      files.delete(target);
    },
    writeLine: (line: string) => {
      lines.push(line);
    },
  };

  return { deps, lines, commands, files, tasks };
}

describe("agent service stop and uninstall lifecycle", () => {
  test("defaults to preview without mutating tasks or files", () => {
    const f = createFakeDeps("win32", {
      existingTasks: ["ssh-mcp-pro-agent"],
      existingFiles: ["C:\\Users\\Test User\\.sshautomator\\agent.json"],
    });
    const report = executeAgentServiceLifecycle("uninstall-service", [], f.deps);
    expect(report.mode).toBe("preview");
    expect(report.localDataRemoved).toBe(false);
    expect(f.commands).toHaveLength(0);
    expect(f.tasks.has("ssh-mcp-pro-agent")).toBe(true);
    expect(f.files.has("C:\\Users\\Test User\\.sshautomator\\agent.json")).toBe(true);
    expect(f.lines.join("\n")).toContain("Preview only (uninstall-service)");
    expect(f.lines.join("\n")).toContain("--yes");
  });

  test("stops and uninstalls Windows scheduled tasks idempotently and preserves config unless --purge-local", () => {
    const f = createFakeDeps("win32", {
      existingTasks: ["ssh-mcp-pro-agent"],
      existingFiles: [
        "C:\\Users\\Test User\\.sshautomator\\agent.json",
        "C:\\Users\\Test User\\.sshautomator\\agent-ed25519.json",
      ],
    });
    const stopped = executeAgentServiceLifecycle("stop", ["--yes"], f.deps);
    expect(stopped.mode).toBe("applied");
    expect(stopped.actions[0]).toMatchObject({
      target: "ssh-mcp-pro-agent",
      action: "stop-and-disable-task",
      status: "done",
    });

    const removed = executeAgentServiceLifecycle("uninstall-service", ["--yes"], f.deps);
    expect(removed.localDataRemoved).toBe(false);
    expect(f.tasks.has("ssh-mcp-pro-agent")).toBe(false);
    expect(f.files.has("C:\\Users\\Test User\\.sshautomator\\agent.json")).toBe(true);

    // Safe to re-run when already uninstalled + optional local purge
    const second = executeAgentServiceLifecycle(
      "uninstall-service",
      ["--yes", "--purge-local"],
      f.deps,
    );
    expect(second.localDataRemoved).toBe(true);
    expect(second.actions[0]).toMatchObject({ target: "ssh-mcp-pro-agent", status: "not_found" });
    expect(f.files.size).toBe(0);
  });

  test("handles Linux user systemd units and macOS LaunchAgent cleanly", () => {
    const linuxUnit = "/home/test user/.config/systemd/user/ssh-mcp-pro-agent.service";
    const linux = createFakeDeps("linux", { existingFiles: [linuxUnit] });
    const resLinux = executeAgentServiceLifecycle("uninstall-service", ["--yes"], linux.deps);
    expect(resLinux.actions[0]).toMatchObject({
      target: "ssh-mcp-pro-agent.service",
      status: "done",
    });
    expect(linux.files.has(linuxUnit)).toBe(false);
    expect(
      linux.commands.some(([cmd, args]) => cmd === "systemctl" && args.includes("daemon-reload")),
    ).toBe(true);

    const plist =
      "/home/test user/Library/LaunchAgents/io.github.oaslananka.ssh-mcp-pro-agent.plist";
    const mac = createFakeDeps("darwin", { existingFiles: [plist] });
    const resMac = executeAgentServiceLifecycle("uninstall-service", ["--yes"], mac.deps);
    expect(resMac.actions[0]).toMatchObject({ target: plist, status: "done" });
    expect(mac.files.has(plist)).toBe(false);

    // Missing plist/unit & JSON output & --dry-run preview override
    const macMissing = createFakeDeps("darwin");
    const macStop = executeAgentServiceLifecycle("stop", ["--yes", "--json"], macMissing.deps);
    expect(macStop.actions[0]).toMatchObject({ status: "not_found" });
    expect(JSON.parse(macMissing.lines[0] ?? "{}")).toMatchObject({ mode: "applied" });

    const linuxPreview = createFakeDeps("linux");
    const dry = executeAgentServiceLifecycle(
      "stop",
      ["--yes", "--dry-run", "--json"],
      linuxPreview.deps,
    );
    expect(dry.mode).toBe("preview");
    expect(JSON.parse(linuxPreview.lines[0] ?? "{}")).toMatchObject({ mode: "preview" });

    const purgeMissing = createFakeDeps("linux");
    const resPurge = executeAgentServiceLifecycle(
      "uninstall-service",
      ["--yes", "--purge-local"],
      purgeMissing.deps,
    );
    expect(resPurge.localDataRemoved).toBe(false);
    expect(resPurge.actions.some((a) => a.action === "remove-local-file")).toBe(true);
  });

  test("surfaces OS command errors cleanly during stop or uninstall", () => {
    const win = createFakeDeps("win32", { existingTasks: ["ssh-mcp-pro-agent"] });
    win.deps.run = (_cmd, args) =>
      args[0] === "/Query"
        ? { status: 0, stdout: "", stderr: "" }
        : { status: 1, stdout: "", stderr: "access denied" };
    const winRes = executeAgentServiceLifecycle("stop", ["--yes"], win.deps);
    expect(winRes.actions[0]).toMatchObject({ status: "error", detail: "access denied" });
    const winDel = executeAgentServiceLifecycle("uninstall-service", ["--yes"], win.deps);
    expect(winDel.actions[0]).toMatchObject({ status: "error", detail: "access denied" });

    const plist =
      "/home/test user/Library/LaunchAgents/io.github.oaslananka.ssh-mcp-pro-agent.plist";
    const mac = createFakeDeps("darwin", { existingFiles: [plist] });
    mac.deps.run = () => ({ status: 1, stdout: "unload failed", stderr: "" });
    const macStop = executeAgentServiceLifecycle("stop", ["--yes"], mac.deps);
    expect(macStop.actions[0]).toMatchObject({ status: "error", detail: "unload failed" });
  });
});
