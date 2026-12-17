import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { desktopUnavailable } from "./agent-desktop.js";
import type { DesktopSystem } from "./agent-desktop-system-types.js";
import { sessionEnvironment } from "./agent-desktop-linux.js";
import { findTrustedExecutable, requireExecutable, runHelper } from "./agent-desktop-process.js";

/**
 * Clipboard and application launch. These do not need the screenshot
 * geometry, so they live apart from the input backends. Every request is a
 * short-lived helper process started with an argument vector, never a shell;
 * text and targets reach PowerShell through the environment or stdin.
 */

function isUrl(target: string): boolean {
  const start = target.slice(0, 8).toLowerCase();
  return start.startsWith("http://") || start.startsWith("https://");
}

/** Feed `input` to a helper and wait for it to exit; its output is ignored. */
export function runWithInput(
  file: string,
  args: string[],
  input: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  return new Promise((resolve, reject) => {
    // Clipboard tools such as xclip and wl-copy stay alive to serve the selection,
    // so wait for the process to exit instead of for its pipes to close.
    const child = spawn(file, args, {
      env,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(desktopUnavailable("The clipboard helper timed out"));
    }, 15_000);
    child.once("error", () => {
      clearTimeout(timer);
      reject(desktopUnavailable("The clipboard helper could not start"));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 || code === null) resolve();
      else reject(desktopUnavailable("The clipboard helper failed"));
    });
    child.stdin.once("error", () => undefined);
    child.stdin.end(Buffer.from(input, "utf8"));
  });
}

/** Detach a program so it outlives the agent request; resolves once it has started. */
function startDetached(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, detached: true, stdio: "ignore", windowsHide: false });
    child.once("error", () => {
      reject(desktopUnavailable(`${file} could not be started`));
    });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function windowsPowerShell(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? String.raw`C:\Windows`;
  return join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

const POWERSHELL_FLAGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"];

const PS_UTF8_OUT = "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false);";
const PS_UTF8_IN = "[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false);";

const PS_READ = `${PS_UTF8_OUT} $t = Get-Clipboard -Raw; if ($null -ne $t) { [Console]::Out.Write($t) }`;
const PS_WRITE =
  `${PS_UTF8_IN} $t = [Console]::In.ReadToEnd(); ` +
  "if ($t.Length -eq 0) { Set-Clipboard -Value $null } else { Set-Clipboard -Value $t }";
const PS_LAUNCH = [
  "$ErrorActionPreference = 'Stop'",
  "$list = @(); if ($env:SSH_MCP_LAUNCH_ARGS) { $list = @(ConvertFrom-Json $env:SSH_MCP_LAUNCH_ARGS) }",
  String.raw`$quoted = @($list | ForEach-Object { '"' + (([string]$_) -replace '"', '\"') + '"' })`,
  "if ($quoted.Count -gt 0) { Start-Process -FilePath $env:SSH_MCP_LAUNCH_TARGET -ArgumentList $quoted } else { Start-Process -FilePath $env:SSH_MCP_LAUNCH_TARGET }",
].join("; ");

class WindowsSystem implements DesktopSystem {
  async readClipboard(): Promise<string> {
    const out = await runHelper(windowsPowerShell(), [...POWERSHELL_FLAGS, "-Command", PS_READ]);
    return out.toString("utf8");
  }

  writeClipboard(text: string): Promise<void> {
    return runWithInput(windowsPowerShell(), [...POWERSHELL_FLAGS, "-Command", PS_WRITE], text);
  }

  async launch(target: string, args: string[]): Promise<void> {
    await runHelper(windowsPowerShell(), [...POWERSHELL_FLAGS, "-Command", PS_LAUNCH], {
      env: {
        ...process.env,
        SSH_MCP_LAUNCH_TARGET: target,
        SSH_MCP_LAUNCH_ARGS: JSON.stringify(args),
      },
      timeoutMs: 30_000,
    });
  }
}

class MacSystem implements DesktopSystem {
  async readClipboard(): Promise<string> {
    return (await runHelper("/usr/bin/pbpaste", [])).toString("utf8");
  }

  writeClipboard(text: string): Promise<void> {
    return runWithInput("/usr/bin/pbcopy", [], text);
  }

  async launch(target: string, args: string[]): Promise<void> {
    const documentLike = isUrl(target) || target.startsWith("/") || target.startsWith("~");
    const base = documentLike ? [target] : ["-a", target];
    await runHelper("/usr/bin/open", [...base, ...(args.length ? ["--args", ...args] : [])]);
  }
}

class LinuxSystem implements DesktopSystem {
  async readClipboard(): Promise<string> {
    const { env, wayland } = sessionEnvironment();
    if (wayland) {
      const paste = requireExecutable(
        "wl-paste",
        "Install wl-clipboard to use the clipboard on Wayland.",
      );
      return (await runHelper(paste, ["--no-newline"], { env })).toString("utf8");
    }
    const xclip = findTrustedExecutable("xclip");
    if (xclip)
      return (await runHelper(xclip, ["-selection", "clipboard", "-o"], { env })).toString("utf8");
    const xsel = requireExecutable("xsel", "Install xclip or xsel to use the clipboard on X11.");
    return (await runHelper(xsel, ["--clipboard", "--output"], { env })).toString("utf8");
  }

  writeClipboard(text: string): Promise<void> {
    const { env, wayland } = sessionEnvironment();
    if (wayland) {
      const copy = requireExecutable(
        "wl-copy",
        "Install wl-clipboard to use the clipboard on Wayland.",
      );
      return runWithInput(copy, [], text, env);
    }
    const xclip = findTrustedExecutable("xclip");
    if (xclip) return runWithInput(xclip, ["-selection", "clipboard", "-i"], text, env);
    const xsel = requireExecutable("xsel", "Install xclip or xsel to use the clipboard on X11.");
    return runWithInput(xsel, ["--clipboard", "--input"], text, env);
  }

  async launch(target: string, args: string[]): Promise<void> {
    const { env } = sessionEnvironment();
    // URLs and documents go to the desktop's default handler; programs start directly.
    if (isUrl(target) || isDocument(target)) {
      const open = requireExecutable("xdg-open", "Install xdg-utils to open files and URLs.");
      await startDetached(open, [target], env);
      return;
    }
    await startDetached(target, args, env);
  }
}

/** An existing file that is not executable, such as a PDF or an image. */
function isDocument(path: string): boolean {
  try {
    const info = statSync(path);
    return info.isFile() && (info.mode & 0o111) === 0;
  } catch {
    return false;
  }
}

export function createDesktopSystem(platform: NodeJS.Platform = process.platform): DesktopSystem {
  switch (platform) {
    case "win32":
      return new WindowsSystem();
    case "darwin":
      return new MacSystem();
    case "linux":
      return new LinuxSystem();
    default:
      throw desktopUnavailable(`Desktop control is not supported on ${platform}`);
  }
}
