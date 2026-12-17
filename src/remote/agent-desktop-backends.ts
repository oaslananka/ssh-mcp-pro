import { DesktopController, desktopUnavailable, type DesktopBackend } from "./agent-desktop.js";
import { LinuxDesktopBackend } from "./agent-desktop-linux.js";
import { MacDesktopBackend } from "./agent-desktop-macos.js";
import { createDesktopSystem } from "./agent-desktop-system.js";
import { WindowsDesktopBackend } from "./agent-desktop-windows.js";

/** The device owner can hard-disable desktop control locally, whatever the remote policy says. */
export function isDesktopDisabledLocally(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["0", "off", "false", "no", "disabled"].includes(
    (env.SSH_MCP_AGENT_DESKTOP ?? "").trim().toLowerCase(),
  );
}

export function createDesktopBackend(platform: NodeJS.Platform = process.platform): DesktopBackend {
  switch (platform) {
    case "win32":
      return new WindowsDesktopBackend();
    case "darwin":
      return new MacDesktopBackend();
    case "linux":
      return new LinuxDesktopBackend();
    default:
      throw desktopUnavailable(`Desktop control is not supported on ${platform}`);
  }
}

export function createDesktopController(): DesktopController {
  if (isDesktopDisabledLocally()) {
    throw desktopUnavailable(
      "Desktop control is disabled on this device by its owner (SSH_MCP_AGENT_DESKTOP=off).",
    );
  }
  return new DesktopController(createDesktopBackend(), createDesktopSystem());
}
