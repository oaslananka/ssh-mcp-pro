const USAGE_LINES = [
  "Usage:",
  "  ssh-mcp-pro-agent enroll --server <url> --token <token> --alias <alias>",
  "  ssh-mcp-pro-agent enroll --server <url> --browser --alias <alias>",
  "  ssh-mcp-pro-agent run [--compact] [--hide-commands] [--verbose] [--show-commands] [--show-output]",
  "  ssh-mcp-pro-agent status",
  "  ssh-mcp-pro-agent logs [--tail 60] [--follow]",
  "  ssh-mcp-pro-agent install-service",
  "  ssh-mcp-pro-agent uninstall-service",
  "  ssh-mcp-pro-agent update status|check|auto-enable|auto-disable|auto-status|stage|verify|verify-runtime",
  "  ssh-mcp-pro-agent update install-systemd|install-windows|upgrade-systemd|upgrade-windows",
  "  ssh-mcp-pro-agent update recover-systemd|recover-windows|recover-windows-migration|recover-windows-disabled-migration",
  "  ssh-mcp-pro-agent --version",
];

export function printAgentUsage(writeLine: (line: string) => void): void {
  for (const line of USAGE_LINES) writeLine(line);
}

export function printInstallServiceGuidance(
  writeLine: (line: string) => void,
  configFile: string,
  agentId: string | undefined,
  platform: NodeJS.Platform = process.platform,
): void {
  const command = "ssh-mcp-pro-agent run";
  if (platform === "win32") {
    writeLine("Windows service installation requires an elevated PowerShell session.");
    writeLine(`Use a service manager such as NSSM or PowerShell Scheduled Task to run: ${command}`);
    writeLine(`Agent config: ${configFile}`);
    return;
  }
  if (platform === "darwin") {
    writeLine("Create a launchd plist that runs:");
    writeLine(command);
    writeLine(`Agent config: ${configFile}`);
    return;
  }
  writeLine("Create a systemd service with ExecStart:");
  writeLine(command);
  writeLine(`User=${process.env.USER ?? "sshautomator"}`);
  writeLine(`Agent=${agentId ?? "not-enrolled"}`);
}

export function printUninstallServiceGuidance(
  writeLine: (line: string) => void,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32") {
    writeLine("Remove the Windows service or scheduled task that runs ssh-mcp-pro-agent run.");
    return;
  }
  if (platform === "darwin") {
    writeLine("Unload and remove the launchd plist that runs ssh-mcp-pro-agent run.");
    return;
  }
  writeLine("Disable and remove the systemd service that runs ssh-mcp-pro-agent run.");
}
