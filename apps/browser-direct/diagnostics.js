const DASHBOARD_ME_URL = "https://ssh-mcp-pro.oaslananka.dev/api/dashboard/me";
const DASHBOARD_AI_CLIENTS_URL = "https://ssh-mcp-pro.oaslananka.dev/api/dashboard/ai-clients";
const DASHBOARD_DEVICES_URL = "https://ssh-mcp-pro.oaslananka.dev/api/dashboard/devices";

function describeExtensionChecks(diag) {
  const pairedTag = diag?.paired ? "OK" : "Action needed";
  const pairedMsg = diag?.paired
    ? `Extension paired (${diag.alias})`
    : "Extension is not paired yet";

  let socketTag = "Attention";
  let socketMsg = `Live socket status: ${diag?.status ?? "offline"}`;
  if (diag?.wsConnected) {
    socketTag = "OK";
    socketMsg = "Live browser socket connected";
  } else if (diag?.paused) {
    socketTag = "Paused";
    socketMsg = "Browser access is paused";
  }
  return [
    [pairedTag, pairedMsg],
    [socketTag, socketMsg],
  ];
}

function requestDashboard(url) {
  return fetch(url, { cache: "no-store", credentials: "include", redirect: "error" });
}

async function probeDashboardSession(techLines) {
  try {
    const meRes = await requestDashboard(DASHBOARD_ME_URL);
    techLines.push(`GET /api/dashboard/me -> HTTP ${meRes.status}`);
    if (meRes.status === 401 || meRes.status === 403) {
      return {
        diagnosis: "unauthorized",
        me: null,
        check: ["Action needed", "Not signed in to SSH MCP Pro dashboard"],
      };
    }
    if (meRes.status === 404) {
      return {
        diagnosis: "server_outdated",
        me: null,
        check: [
          "Action needed",
          "Server pairing endpoint not found (HTTP 404 — server update needed)",
        ],
      };
    }
    if (!meRes.ok) {
      return {
        diagnosis: "server_error",
        me: null,
        check: ["Error", `Server returned HTTP ${meRes.status}`],
      };
    }
    const me = await meRes.json().catch(() => null);
    if (me?.authenticated) {
      const label = me.user?.displayName || me.user?.email || "account";
      return { diagnosis: "ok", me, check: ["OK", `Signed in as ${label}`] };
    }
    return {
      diagnosis: "unauthorized",
      me: null,
      check: ["Action needed", "Sign in to SSH MCP Pro to link an AI app"],
    };
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : "network error";
    techLines.push(`GET /api/dashboard/me -> ${detail}`);
    return {
      diagnosis: "network",
      me: null,
      check: ["Error", "Dashboard API request failed"],
    };
  }
}

async function probeProfilePolicy(diag, techLines) {
  if (!diag?.agentId) return null;
  try {
    const res = await requestDashboard(DASHBOARD_DEVICES_URL);
    techLines.push(`GET /api/dashboard/devices -> HTTP ${res.status}`);
    if (!res.ok) return null;
    const data = await res.json().catch(() => ({}));
    const devices = Array.isArray(data.devices) ? data.devices : [];
    return devices.find((d) => d.id === diag.agentId) ?? null;
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : "error";
    techLines.push(`GET /api/dashboard/devices -> ${detail}`);
    return null;
  }
}

function connectionSharesProfile(conn, agentId) {
  if (conn.allDevices === true || !agentId) return true;
  return Array.isArray(conn.deviceIds) && conn.deviceIds.includes(agentId);
}

function classifyConnection(conn, agentId, policyReadAllowed, policyControlAllowed) {
  const scopes = Array.isArray(conn.scopes) ? conn.scopes : [];
  const hasRead = scopes.includes("browser:read");
  const hasControl = scopes.includes("browser:control");
  if (!hasRead && !hasControl) return "noBrowserScope";
  if (!connectionSharesProfile(conn, agentId)) return "unshared";
  if (!hasRead) return "controlWithoutRead";
  if (hasControl && policyReadAllowed && policyControlAllowed) return "readAndControl";
  return policyReadAllowed ? "readOnly" : "policyBlocked";
}

export function evaluateBrowserReadiness({ diag, connections, profileDevice }) {
  const agentId = diag?.agentId ?? null;
  const activeApps = (connections ?? []).filter(
    (c) =>
      c.status === "active" && (c.renewableGrants === undefined || Number(c.renewableGrants) > 0),
  );
  const policyRevoked = profileDevice?.status === "revoked";
  const policyReadAllowed = profileDevice?.browser?.read !== false;
  const policyControlAllowed = profileDevice?.browser?.control !== false;

  const counts = {
    readAndControl: 0,
    readOnly: 0,
    controlWithoutRead: 0,
    unshared: 0,
    noBrowserScope: 0,
    policyBlocked: 0,
  };
  for (const conn of activeApps) {
    counts[classifyConnection(conn, agentId, policyReadAllowed, policyControlAllowed)] += 1;
  }
  const allowedOrigins = profileDevice?.browser?.allowed_origins;
  const policyHasNoSites = Array.isArray(allowedOrigins) && allowedOrigins.length === 0;
  const activePolicy = !policyRevoked && policyReadAllowed && !policyHasNoSites;
  return {
    activeApps: activeApps.length,
    policyRevoked,
    policyHasNoSites,
    policyReadAllowed,
    policyControlAllowed,
    readAndControlApps: counts.readAndControl,
    readOnlyApps: counts.readOnly,
    controlWithoutReadApps: counts.controlWithoutRead,
    unsharedBrowserApps: counts.unshared,
    noBrowserScopeApps: counts.noBrowserScope,
    canReadTabs: activePolicy && (counts.readAndControl > 0 || counts.readOnly > 0),
    canOpenTabs: activePolicy && policyControlAllowed && counts.readAndControl > 0,
  };
}

function describeReadinessCheck(readiness) {
  if (readiness.policyRevoked) {
    return ["Action needed", "This browser profile was revoked in the dashboard"];
  }
  if (!readiness.policyReadAllowed) {
    return ["Action needed", "Browser access is turned off for this profile in the dashboard"];
  }
  if (readiness.policyHasNoSites) {
    return ["Action needed", "Device settings block all sites"];
  }
  if (readiness.readAndControlApps > 0) {
    return [
      "OK",
      `${readiness.readAndControlApps} AI connection(s) can read and open/control tabs on this profile`,
    ];
  }
  if (readiness.readOnlyApps > 0) {
    return [
      "Attention",
      `${readiness.readOnlyApps} AI connection(s) have read-only browser access (cannot open new tabs without browser:control)`,
    ];
  }
  if (readiness.controlWithoutReadApps > 0) {
    return [
      "Action needed",
      `${readiness.controlWithoutReadApps} AI connection(s) have browser:control without browser:read (no browser tools exposed)`,
    ];
  }
  if (readiness.unsharedBrowserApps > 0) {
    return [
      "Action needed",
      `${readiness.unsharedBrowserApps} AI connection(s) have browser scopes on other profiles, not this profile`,
    ];
  }
  const missingMsg =
    readiness.noBrowserScopeApps > 0
      ? `${readiness.noBrowserScopeApps} AI connection(s) only have device access (missing browser:read and browser:control)`
      : "No active AI connection found yet";
  return ["Action needed", missingMsg];
}

async function probeAiBrowserScopes(diag, techLines) {
  try {
    const appsRes = await requestDashboard(DASHBOARD_AI_CLIENTS_URL);
    techLines.push(`GET /api/dashboard/ai-clients -> HTTP ${appsRes.status}`);
    if (!appsRes.ok) return { readiness: null, check: null };
    const appsData = await appsRes.json().catch(() => ({}));
    const profileDevice = await probeProfilePolicy(diag, techLines);
    const readiness = evaluateBrowserReadiness({
      diag,
      connections: appsData.connections ?? [],
      profileDevice,
    });
    return { readiness, check: describeReadinessCheck(readiness) };
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : "error";
    techLines.push(`GET /api/dashboard/ai-clients -> ${detail}`);
    return { readiness: null, check: null };
  }
}

function summarizeTransportBlock(diag, serverDiagnosis) {
  if (!diag?.paired) {
    return ["Browser not paired", "Next step: Click Connect browser to link this profile."];
  }
  if (diag.paused) {
    return ["Access paused", "Next step: Click Resume access to accept AI tab requests."];
  }
  if (serverDiagnosis === "network" && diag.wsConnected) {
    return [
      "Browser connected; permissions not verified",
      "The live browser link is working. Open Manage access to check which AI apps can use this profile.",
    ];
  }
  const serverBlocks = new Map([
    [
      "network",
      ["Server unreachable", "Next step: Check your internet connection or VPN, then retry."],
    ],
    [
      "server_outdated",
      [
        "Server update required",
        "Next step: Update the SSH MCP Pro server so browser pairing endpoints are available.",
      ],
    ],
    [
      "unauthorized",
      [
        "Sign-in required",
        "Next step: Open Manage access and sign in to verify your AI connections.",
      ],
    ],
  ]);
  const blocked = serverBlocks.get(serverDiagnosis);
  if (blocked) return blocked;
  if (!diag.wsConnected) {
    return [
      "Reconnecting browser",
      "Next step: Wait a few seconds for the live socket, or click Pause and Resume.",
    ];
  }
  return null;
}

function summarizePermissionBlock(readiness) {
  if (readiness?.policyRevoked) {
    return [
      "Browser profile revoked",
      "Next step: Remove this profile record and pair again from Manage access.",
    ];
  }
  if (readiness && !readiness.policyReadAllowed) {
    return [
      "Browser access off",
      "Next step: Open Manage access and turn on browser access for this profile.",
    ];
  }
  if (readiness?.policyHasNoSites) {
    return [
      "No sites allowed by device settings",
      "Open Manage access → Devices → Sites for browser sharing. Add the sites you want, or choose a less restrictive setting.",
    ];
  }
  if (readiness?.controlWithoutReadApps > 0) {
    return [
      "Browser read permission missing",
      "Next step: Reconnect your AI app with both browser:read and browser:control scopes; control alone does not expose browser tools.",
    ];
  }
  if (readiness?.unsharedBrowserApps > 0) {
    return [
      "Profile not shared with AI app",
      "Next step: Open Manage access → Connected AI Apps and share this browser profile with your AI connection.",
    ];
  }
  return [
    "AI browser permission missing",
    "Next step: Open Manage access and connect or select an AI connection that has browser access for this profile.",
  ];
}

function summarizeNextStep(diag, serverDiagnosis, readiness) {
  const transportBlock = summarizeTransportBlock(diag, serverDiagnosis);
  if (transportBlock) return transportBlock;
  if (!readiness || (!readiness.canReadTabs && !readiness.canOpenTabs)) {
    return summarizePermissionBlock(readiness);
  }
  if (!readiness.canOpenTabs) {
    return [
      "Read-only browser access",
      "Your AI connection can read permitted tabs on this profile, but cannot open new tabs or interact without browser:control.",
    ];
  }
  if (diag.shareableTabCount === 0) {
    return [
      "Connected, no shareable tabs open",
      "Next step: Open a public HTTPS test page (https://example.com/) or ask your AI app to open one. Internal browser pages, extension stores, and private windows are excluded.",
    ];
  }
  return [
    "Ready",
    "Your browser is connected and ready to read and open permitted tabs. Use Open test page or ask your AI app to open https://example.com/.",
  ];
}

export async function collectConnectionDiagnostics(send) {
  try {
    const diag = await send("diagnostics").catch(() => null);
    const techLines = [
      `extension_version=${diag?.version ?? "unknown"} ws=${Boolean(diag?.wsConnected)} paused=${Boolean(diag?.paused)} agent=${diag?.agentId ? "paired" : "none"}`,
    ];
    const checks = describeExtensionChecks(diag);
    const session = await probeDashboardSession(techLines);
    checks.push(session.check);

    let readiness = null;
    if (session.me?.authenticated) {
      const scopeProbe = await probeAiBrowserScopes(diag, techLines);
      readiness = scopeProbe.readiness;
      if (scopeProbe.check) checks.push(scopeProbe.check);
    }

    const [headline, nextStep] = summarizeNextStep(diag, session.diagnosis, readiness);
    return {
      headline,
      nextStep,
      checks,
      capabilities: {
        canReadTabs: Boolean(readiness?.canReadTabs),
        canOpenTabs: Boolean(readiness?.canOpenTabs),
      },
      tech: techLines.join("\n"),
    };
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : "diagnostics_error";
    return {
      headline: "Diagnostics unavailable",
      nextStep: "Reopen the extension and try Check my connection again.",
      checks: [["Error", "Could not run connection diagnostics"]],
      capabilities: { canReadTabs: false, canOpenTabs: false },
      tech: detail,
    };
  }
}
