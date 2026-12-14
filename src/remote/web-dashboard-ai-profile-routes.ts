import type { IncomingMessage, ServerResponse } from "node:http";
import { addNoStore, readJson, safeError } from "./http-util.js";
import type { RemoteStore } from "./store.js";
import type { AuditEvent, RemotePrincipal } from "./types.js";
import { jsonResponse } from "./util.js";

type ProfileRouteDeps = {
  store: RemoteStore;
  audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void;
};

function parseDeviceSelectionBody(body: Record<string, unknown>): string[] | "all" {
  if (body.allDevices === true && body.deviceIds === undefined) return "all";
  if (
    body.allDevices === undefined &&
    Array.isArray(body.deviceIds) &&
    body.deviceIds.length <= 100 &&
    body.deviceIds.every((entry): entry is string => typeof entry === "string")
  ) {
    return body.deviceIds;
  }
  throw safeError("FORBIDDEN", "Select all devices or at most 100 devices", 400);
}

/** Account-scoped CRUD for owner-confirmed shared AI device profiles. */
export async function handleAiProfileRoute(
  deps: ProfileRouteDeps,
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  if (pathname === "/api/dashboard/ai-profiles" && req.method === "POST") {
    if (!principal) {
      jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
      return true;
    }
    const body = await readJson(req);
    const selection = parseDeviceSelectionBody(body);
    try {
      const profile = deps.store.oauthProfiles.createProfile(
        principal.userId,
        typeof body.name === "string" ? body.name : "",
        selection,
        new Date().toISOString(),
      );
      deps.audit({
        userId: principal.userId,
        eventType: "ai_profile_created",
        severity: "info",
        metadata: {
          profile_id: profile.id,
          all_devices: profile.allDevices,
          device_count: profile.deviceIds.length,
        },
      });
      jsonResponse(res, 201, { profile }, addNoStore());
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not create AI profile";
      throw safeError(
        "FORBIDDEN",
        message.includes("UNIQUE") ? "Profile name already exists" : message,
        400,
      );
    }
    return true;
  }

  if (
    pathname.startsWith("/api/dashboard/ai-profiles/") &&
    pathname.endsWith("/devices") &&
    req.method === "PUT"
  ) {
    if (!principal) {
      jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
      return true;
    }
    const profileId = pathname.slice("/api/dashboard/ai-profiles/".length, -"/devices".length);
    if (
      !/^prf_[a-f0-9]{32}$/u.test(profileId) ||
      !deps.store.oauthProfiles.getProfile(principal.userId, profileId)
    ) {
      jsonResponse(res, 404, { error: "AI profile not found" }, addNoStore());
      return true;
    }
    const body = await readJson(req);
    const selection = parseDeviceSelectionBody(body);
    try {
      const profile = deps.store.oauthProfiles.setProfileDevices(
        principal.userId,
        profileId,
        selection,
        new Date().toISOString(),
      );
      deps.audit({
        userId: principal.userId,
        eventType: "ai_profile_devices_updated",
        severity: "warn",
        metadata: {
          profile_id: profileId,
          all_devices: profile.allDevices,
          device_count: profile.deviceIds.length,
          affected_connections: profile.connectionIds.length,
        },
      });
      jsonResponse(res, 200, { profile }, addNoStore());
    } catch {
      throw safeError("FORBIDDEN", "Device selection is invalid or no longer available", 400);
    }
    return true;
  }

  if (pathname.startsWith("/api/dashboard/ai-profiles/") && req.method === "DELETE") {
    if (!principal) {
      jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
      return true;
    }
    const profileId = pathname.slice("/api/dashboard/ai-profiles/".length);
    const outcome = deps.store.oauthProfiles.deleteProfile(principal.userId, profileId);
    if (outcome === "missing") {
      jsonResponse(res, 404, { error: "AI profile not found" }, addNoStore());
      return true;
    }
    if (outcome === "active") {
      jsonResponse(
        res,
        409,
        { error: "Detach or disconnect active AI connections before removing this profile" },
        addNoStore(),
      );
      return true;
    }
    deps.audit({
      userId: principal.userId,
      eventType: "ai_profile_removed",
      severity: "info",
      metadata: { profile_id: profileId },
    });
    jsonResponse(res, 200, { removed: true, profileId }, addNoStore());
    return true;
  }

  return false;
}

/** Explicit owner assignment of an active connection to/from an owned shared profile. */
export async function handleAiConnectionProfileRoute(
  deps: ProfileRouteDeps,
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<void> {
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return;
  }
  const connectionId = pathname.slice("/api/dashboard/ai-connections/".length, -"/profile".length);
  if (
    !/^con_[a-f0-9]{32}$/u.test(connectionId) ||
    !deps.store.getOAuthConnection(principal.userId, connectionId)
  ) {
    jsonResponse(res, 404, { error: "AI connection not found" }, addNoStore());
    return;
  }
  const body = await readJson(req);
  const rawProfileId = body.profileId;
  if (
    rawProfileId !== null &&
    (typeof rawProfileId !== "string" || !/^prf_[a-f0-9]{32}$/u.test(rawProfileId))
  ) {
    throw safeError("FORBIDDEN", "Provide a valid profileId or null to detach", 400);
  }
  try {
    deps.store.oauthProfiles.assignConnectionProfile(
      principal.userId,
      connectionId,
      rawProfileId,
      new Date().toISOString(),
    );
  } catch {
    throw safeError("FORBIDDEN", "Connection or AI profile is not available", 400);
  }
  const deviceIds = deps.store.listGrantedDevices(principal.userId, connectionId);
  deps.audit({
    userId: principal.userId,
    eventType: "ai_connection_profile_updated",
    severity: "warn",
    metadata: {
      connection_id: connectionId,
      profile_id: rawProfileId ?? "standalone",
      device_count: deviceIds.length,
    },
  });
  jsonResponse(res, 200, { connectionId, profileId: rawProfileId, deviceIds }, addNoStore());
}
