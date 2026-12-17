export const PERMISSIONS_SCHEMA_VERSION = 2;

function pickNonEmptyString(obj, primary, fallback) {
  if (!obj || typeof obj !== "object") return "";
  const first = primary === "connection_id" ? obj.connection_id : obj.user_id;
  if (typeof first === "string" && first) return first;
  const second = fallback === "connectionId" ? obj.connectionId : obj.userId;
  return typeof second === "string" ? second : "";
}

export function permissionScopeKey(request) {
  const connectionId = pickNonEmptyString(request, "connection_id", "connectionId");
  if (!connectionId) return "";
  const userId = pickNonEmptyString(request, "user_id", "userId");
  return userId ? `${userId}:${connectionId}` : `connection:${connectionId}`;
}

function uniqueOrigins(list) {
  if (!Array.isArray(list)) return [];
  return [
    ...new Set(list.filter((item) => typeof item === "string" && item.startsWith("https://"))),
  ];
}

function normalizeAppEntry(entry) {
  const rawName = typeof entry.clientName === "string" ? entry.clientName.trim() : "";
  return {
    connectionId: typeof entry.connectionId === "string" ? entry.connectionId : "",
    userId: typeof entry.userId === "string" ? entry.userId : "",
    clientName: rawName || "AI app",
    mode: entry.mode === "auto" ? "auto" : "selected",
    sites: uniqueOrigins(entry.sites),
    excludedSites: uniqueOrigins(entry.excludedSites),
    updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
  };
}

export function getAppPermissionEntry(state, scopeKey) {
  if (!scopeKey || !state?.appPermissions) return null;
  for (const [key, entry] of Object.entries(state.appPermissions)) {
    if (key === scopeKey) return entry;
  }
  return null;
}

function replaceAppEntry(appPermissions, scopeKey, entry) {
  const map = new Map(Object.entries(appPermissions ?? {}));
  map.set(scopeKey, entry);
  return Object.fromEntries(map);
}

function omitAppEntry(appPermissions, scopeKey) {
  const map = new Map(Object.entries(appPermissions ?? {}));
  map.delete(scopeKey);
  return Object.fromEntries(map);
}

/**
 * Normalize local permission state.
 *
 * Legacy profile-wide `sites` from v1 are NEVER copied automatically into any
 * app's permission entry. They are quarantined into `legacySites` for a
 * single explicit user review so one app never inherits another app's access.
 */
export function normalizePermissionState(stored = {}) {
  const rawApps =
    stored.appPermissions && typeof stored.appPermissions === "object" ? stored.appPermissions : {};
  const map = new Map();
  for (const [key, entry] of Object.entries(rawApps)) {
    if (key && entry && typeof entry === "object") {
      map.set(key, normalizeAppEntry(entry));
    }
  }

  let legacySites = uniqueOrigins(stored.legacySites);
  let migrated = false;
  if (stored.permissionsVersion !== PERMISSIONS_SCHEMA_VERSION) {
    const oldSites = uniqueOrigins(stored.sites);
    if (oldSites.length > 0) {
      legacySites = [...new Set([...legacySites, ...oldSites])];
      migrated = true;
    }
  }

  return {
    permissionsVersion: PERMISSIONS_SCHEMA_VERSION,
    appPermissions: Object.fromEntries(map),
    legacySites,
    // "auto" and "selected" are the user's explicit choice; "" means not asked yet.
    accessDefault:
      stored.accessDefault === "auto" || stored.accessDefault === "selected"
        ? stored.accessDefault
        : "",
    migrated,
  };
}

export function isOriginAllowedByAppPolicy(state, request, origin) {
  const scopeKey = permissionScopeKey(request);
  if (!scopeKey) {
    return { allowed: false, requiresWidePermission: false, mode: "none", scopeKey: "" };
  }
  const entry = getAppPermissionEntry(state, scopeKey);
  if (!entry) {
    // A new AI app inherits the choice made once for this profile.
    return state?.accessDefault === "auto"
      ? { allowed: true, requiresWidePermission: true, mode: "auto", scopeKey }
      : { allowed: false, requiresWidePermission: false, mode: "none", scopeKey };
  }
  if (entry.mode === "auto") {
    const excluded = entry.excludedSites.includes(origin);
    return {
      allowed: !excluded,
      requiresWidePermission: true,
      mode: "auto",
      scopeKey,
    };
  }
  return {
    allowed: entry.sites.includes(origin),
    requiresWidePermission: false,
    mode: "selected",
    scopeKey,
  };
}

function ensureAppEntry(state, scope) {
  const existing = getAppPermissionEntry(state, scope.scopeKey);
  return {
    connectionId: scope.connectionId || existing?.connectionId || "",
    userId: scope.userId || existing?.userId || "",
    clientName: (scope.clientName || existing?.clientName || "AI app").trim(),
    mode: (existing?.mode ?? state?.accessDefault) === "auto" ? "auto" : "selected",
    sites: existing ? [...existing.sites] : [],
    excludedSites: existing ? [...existing.excludedSites] : [],
    updatedAt: Date.now(),
  };
}

export function addSitesForApp(state, scope, origins) {
  const cleaned = uniqueOrigins(origins);
  const entry = ensureAppEntry(state, scope);
  entry.sites = [...new Set([...entry.sites, ...cleaned])];
  entry.excludedSites = entry.excludedSites.filter((origin) => !cleaned.includes(origin));
  entry.updatedAt = Date.now();
  return {
    ...state,
    appPermissions: replaceAppEntry(state.appPermissions, scope.scopeKey, entry),
  };
}

export function removeSiteForApp(state, scopeKey, origin) {
  const existing = getAppPermissionEntry(state, scopeKey);
  if (!existing) return { state, stillUsedByOtherApps: isOriginUsedAnywhere(state, origin) };
  const nextEntry = {
    ...existing,
    sites: existing.sites.filter((item) => item !== origin),
    updatedAt: Date.now(),
  };
  const nextState = {
    ...state,
    appPermissions: replaceAppEntry(state.appPermissions, scopeKey, nextEntry),
  };
  return {
    state: nextState,
    stillUsedByOtherApps: isOriginUsedAnywhere(nextState, origin),
  };
}

export function setAppMode(state, scope, mode) {
  const entry = ensureAppEntry(state, scope);
  entry.mode = mode === "auto" ? "auto" : "selected";
  entry.updatedAt = Date.now();
  return {
    ...state,
    appPermissions: replaceAppEntry(state.appPermissions, scope.scopeKey, entry),
  };
}

export function toggleExcludedSite(state, scopeKey, origin, exclude) {
  const existing = getAppPermissionEntry(state, scopeKey);
  if (!existing) return state;
  const excludedSites = exclude
    ? [...new Set([...existing.excludedSites, origin])]
    : existing.excludedSites.filter((item) => item !== origin);
  const nextEntry = { ...existing, excludedSites, updatedAt: Date.now() };
  return {
    ...state,
    appPermissions: replaceAppEntry(state.appPermissions, scopeKey, nextEntry),
  };
}

export function revokeAppPermissions(state, scopeKey) {
  const removed = getAppPermissionEntry(state, scopeKey);
  if (!removed) return { state, unusedOrigins: [], stillNeedsWide: anyAppUsesAuto(state) };
  const nextState = {
    ...state,
    appPermissions: omitAppEntry(state.appPermissions, scopeKey),
  };
  const unusedOrigins = removed.sites.filter((origin) => !isOriginUsedAnywhere(nextState, origin));
  return { state: nextState, unusedOrigins, stillNeedsWide: anyAppUsesAuto(nextState) };
}

export function resolveLegacySites(state, targetScope, originsToAssign = []) {
  let nextState = { ...state, legacySites: [] };
  if (targetScope && originsToAssign.length > 0) {
    nextState = addSitesForApp(nextState, targetScope, originsToAssign);
  }
  return nextState;
}

export function isOriginUsedAnywhere(state, origin) {
  return Object.values(state.appPermissions ?? {}).some(
    (entry) => entry.mode === "auto" || entry.sites.includes(origin),
  );
}

export function anyAppUsesAuto(state) {
  return Object.values(state.appPermissions ?? {}).some((entry) => entry.mode === "auto");
}

export function allManagedOrigins(state) {
  const set = new Set();
  for (const entry of Object.values(state.appPermissions ?? {})) {
    for (const origin of entry.sites) set.add(origin);
  }
  return [...set];
}

export function parseBulkSiteInput(text, siteFn) {
  const tokens = String(text ?? "")
    .split(/[\s,;]+/u)
    .map((item) => item.trim())
    .filter(Boolean);
  const valid = [];
  const invalid = [];
  for (const raw of tokens) {
    const candidate = /^https?:\/\//iu.test(raw) ? raw : `https://${raw}`;
    try {
      valid.push(siteFn(candidate));
    } catch {
      invalid.push(raw);
    }
  }
  return { valid: [...new Set(valid)], invalid };
}

export async function pruneRevokedBrowserPermissions(
  state,
  hasOriginPermission,
  hasWidePermission,
) {
  const wideGranted = await hasWidePermission();
  const map = new Map();
  for (const [key, entry] of Object.entries(state.appPermissions ?? {})) {
    const retainedSites = [];
    for (const origin of entry.sites) {
      if (await hasOriginPermission(origin)) retainedSites.push(origin);
    }
    map.set(key, {
      ...entry,
      mode: entry.mode === "auto" && !wideGranted ? "selected" : entry.mode,
      sites: retainedSites,
    });
  }
  return {
    ...state,
    accessDefault:
      state.accessDefault === "auto" && !wideGranted ? "selected" : state.accessDefault,
    appPermissions: Object.fromEntries(map),
  };
}

/**
 * Applies the one-time profile choice. Choosing automatic access also moves the
 * AI apps already known to this profile, which is what the user meant by it.
 */
export function setAccessDefault(state, mode) {
  const accessDefault = mode === "auto" ? "auto" : "selected";
  const map = new Map();
  for (const [key, entry] of Object.entries(state.appPermissions ?? {})) {
    map.set(
      key,
      accessDefault === "auto" ? { ...entry, mode: "auto", updatedAt: Date.now() } : entry,
    );
  }
  return { ...state, accessDefault, appPermissions: Object.fromEntries(map) };
}
