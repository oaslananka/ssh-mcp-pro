function placeholder(name: string): string {
  return String.fromCodePoint(60) + name + String.fromCodePoint(62);
}

const HOSTED_SERVER_URL = "https://ssh-mcp-pro.oaslananka.dev";

export const NOT_ENROLLED_MESSAGE = [
  "Agent is not enrolled.",
  "Connect this computer with:",
  "  npx --yes ssh-mcp-pro@latest remote",
  "Or enroll with a one-time token:",
  `  npx --yes --package ssh-mcp-pro@latest ssh-mcp-pro-agent enroll --server ${placeholder("url")} --token ${placeholder("one-time-token")} --alias ${placeholder("alias")}`,
].join("\n");

/** `remote` is the one-command start, so it falls back to the hosted server. */
export function remoteEnrollArguments(argv: string[]): string[] {
  const server = argv.includes("--server") ? [] : ["--server", HOSTED_SERVER_URL];
  return ["--browser", ...server, ...argv];
}

export function printAgentUsage(writeLine: (line: string) => void): void {
  const urlArg = placeholder("url");
  const tokenArg = placeholder("token");
  const aliasArg = placeholder("alias");
  const lines = [
    "Usage:",
    "  ssh-mcp-pro remote [--server <url>] [--alias <name>]   # first run opens browser approval",
    `  ssh-mcp-pro-agent enroll --server ${urlArg} --token ${tokenArg} --alias ${aliasArg}`,
    `  ssh-mcp-pro-agent enroll --server ${urlArg} --browser --alias ${aliasArg}`,
    "  ssh-mcp-pro-agent run [--compact] [--hide-commands] [--verbose] [--show-commands] [--show-output]",
    "  ssh-mcp-pro-agent status",
    "  ssh-mcp-pro-agent stop [--dry-run | --yes] [--json]",
    "  ssh-mcp-pro-agent logs [--tail 60] [--follow]",
    "  ssh-mcp-pro-agent install-service",
    "  ssh-mcp-pro-agent uninstall-service [--dry-run | --yes] [--purge-local] [--json]",
    "  ssh-mcp-pro-agent update status|check|auto-enable|auto-disable|auto-status|stage|verify|verify-runtime",
    "  ssh-mcp-pro-agent update install-systemd|install-windows|upgrade-systemd|upgrade-windows",
    "  ssh-mcp-pro-agent update refresh-systemd --maintenance VERSION",
    "  ssh-mcp-pro-agent update recover-systemd|recover-windows|recover-windows-migration|recover-windows-disabled-migration|recover-windows-restart-policy",
    "  ssh-mcp-pro-agent --version",
  ];
  for (const line of lines) writeLine(line);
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
