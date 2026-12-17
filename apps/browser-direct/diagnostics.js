const DASHBOARD_ME_URL = "https://ssh-mcp-pro.oaslananka.dev/api/dashboard/me";
const DASHBOARD_AI_CLIENTS_URL = "https://ssh-mcp-pro.oaslananka.dev/api/dashboard/ai-clients";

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

async function probeDashboardSession(techLines) {
  try {
    const meRes = await fetch(DASHBOARD_ME_URL, { cache: "no-store" });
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
      check: ["Error", "Could not reach SSH MCP Pro server (network unreachable)"],
    };
  }
}

async function probeAiBrowserScopes(techLines) {
  try {
    const appsRes = await fetch(DASHBOARD_AI_CLIENTS_URL, { cache: "no-store" });
    techLines.push(`GET /api/dashboard/ai-clients -> HTTP ${appsRes.status}`);
    if (!appsRes.ok) return { browserReadyApps: 0, check: null };
    const appsData = await appsRes.json().catch(() => ({}));
    const activeApps = (appsData.connections ?? []).filter((c) => c.status === "active");
    let browserReadyApps = 0;
    let readOnlyApps = 0;
    for (const conn of activeApps) {
      const scopes = Array.isArray(conn.scopes) ? conn.scopes : [];
      if (scopes.includes("browser:read") || scopes.includes("browser:control")) {
        browserReadyApps += 1;
      } else {
        readOnlyApps += 1;
      }
    }
    if (browserReadyApps > 0) {
      return {
        browserReadyApps,
        check: ["OK", `${browserReadyApps} AI connection(s) have browser permission`],
      };
    }
    const missingMsg =
      readOnlyApps > 0
        ? `${readOnlyApps} AI connection(s) only have device read access (missing browser permission)`
        : "No active AI connection found yet";
    return { browserReadyApps: 0, check: ["Action needed", missingMsg] };
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : "error";
    techLines.push(`GET /api/dashboard/ai-clients -> ${detail}`);
    return { browserReadyApps: 0, check: null };
  }
}

function summarizeNextStep(diag, serverDiagnosis, browserReadyApps) {
  if (!diag?.paired) {
    return ["Browser not paired", "Next step: Click Connect browser to link this profile."];
  }
  if (diag.paused) {
    return ["Access paused", "Next step: Click Resume access to accept AI tab requests."];
  }
  if (serverDiagnosis === "network") {
    return ["Server unreachable", "Next step: Check your internet connection or VPN, then retry."];
  }
  if (serverDiagnosis === "server_outdated") {
    return [
      "Server update required",
      "Next step: Update the SSH MCP Pro server so browser pairing endpoints are available.",
    ];
  }
  if (serverDiagnosis === "unauthorized") {
    return [
      "Sign-in required",
      "Next step: Open Manage access and sign in to verify your AI connections.",
    ];
  }
  if (!diag.wsConnected) {
    return [
      "Reconnecting browser",
      "Next step: Wait a few seconds for the live socket, or click Pause and Resume.",
    ];
  }
  if (browserReadyApps === 0) {
    return [
      "AI browser permission missing",
      "Next step: Open Manage access and connect or select an AI connection that has browser access.",
    ];
  }
  return [
    "Ready",
    "Your browser is connected and ready. Use Open test page or ask your AI app to open https://example.com/.",
  ];
}

export async function collectConnectionDiagnostics(send) {
  try {
    const diag = await send("diagnostics").catch(() => null);
    const techLines = [
      `extension_version=${diag?.version ?? "unknown"} ws=${Boolean(diag?.wsConnected)} paused=${Boolean(diag?.paused)}`,
    ];
    const checks = describeExtensionChecks(diag);
    const session = await probeDashboardSession(techLines);
    checks.push(session.check);

    let browserReadyApps = 0;
    if (session.me?.authenticated) {
      const scopeProbe = await probeAiBrowserScopes(techLines);
      browserReadyApps = scopeProbe.browserReadyApps;
      if (scopeProbe.check) checks.push(scopeProbe.check);
    }

    const [headline, nextStep] = summarizeNextStep(diag, session.diagnosis, browserReadyApps);
    return { headline, nextStep, checks, tech: techLines.join("\n") };
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : "diagnostics_error";
    return {
      headline: "Diagnostics unavailable",
      nextStep: "Reopen the extension and try Check my connection again.",
      checks: [["Error", "Could not run connection diagnostics"]],
      tech: detail,
    };
  }
}
