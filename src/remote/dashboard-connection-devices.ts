import type { IncomingMessage, ServerResponse } from "node:http";
import type { BrowserManagementDependencies } from "./browser-management-dependencies.js";
import type { RemotePrincipal } from "./types.js";
import { addNoStore, readJson, safeError } from "./http-util.js";
import { jsonResponse } from "./util.js";
export async function saveConnectionDevices(
  deps: Pick<BrowserManagementDependencies, "store" | "audit">,
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<void> {
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return;
  }
  const connectionId = pathname.slice("/api/dashboard/ai-connections/".length, -"/devices".length);
  if (
    !/^con_[a-f0-9]{32}$/.test(connectionId) ||
    !deps.store.getOAuthConnection(principal.userId, connectionId)
  ) {
    jsonResponse(res, 404, { error: "AI connection not found" }, addNoStore());
    return;
  }
  const body = await readJson(req);
  // Either {"allDevices": true} (current and future devices) or {"deviceIds": [...]}.
  let selection: string[] | "all" | undefined;
  if (body.allDevices === true && body.deviceIds === undefined) {
    selection = "all";
  } else if (
    body.allDevices === undefined &&
    Array.isArray(body.deviceIds) &&
    body.deviceIds.length <= 100 &&
    body.deviceIds.every((id) => typeof id === "string")
  ) {
    selection = body.deviceIds;
  }
  if (!selection) throw safeError("FORBIDDEN", "Select all devices or at most 100 devices", 400);
  try {
    deps.store.setOAuthConnectionDevices(
      principal.userId,
      connectionId,
      selection,
      new Date().toISOString(),
    );
  } catch {
    throw safeError("FORBIDDEN", "Device selection is invalid or no longer available", 400);
  }
  const deviceIds = deps.store.listGrantedDevices(principal.userId, connectionId);
  deps.audit({
    userId: principal.userId,
    eventType: "ai_connection_devices_updated",
    severity: "warn",
    metadata: {
      connection_id: connectionId,
      all_devices: selection === "all",
      device_count: deviceIds.length,
    },
  });
  jsonResponse(
    res,
    200,
    { connectionId, allDevices: selection === "all", deviceIds },
    addNoStore(),
  );
}
