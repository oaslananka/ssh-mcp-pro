/**
 * Submission kit: everything needed to submit the hosted server to the Claude
 * directory, the ChatGPT plugin store and Antigravity, gathered from the files
 * that already describe them. Nothing here is a second source of truth; it only
 * reads the manifests, checks documented limits and renders one checklist.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createZip, readPackageDirectory } from "./browser-store.mjs";
import { verifyBundle } from "./release-bundles.mjs";

/** Documented limits (Claude submission portal, OpenAI plugin reference). */
export const LIMITS = {
  claudeName: 100,
  claudeOneLiner: 200,
  claudeDescription: 2000,
  openaiDisplayName: 30,
  openaiShortDescription: 30,
  openaiLongDescription: 4000,
  openaiPrompts: 3,
  openaiPromptLength: 128,
  openaiCapabilities: 20,
  openaiCapabilityLength: 120,
  openaiKeywords: 25,
  positiveCases: 5,
  negativeCases: 3,
};

const PLUGINS = [
  ["chatgpt-plugin", "apps/chatgpt/plugin"],
  ["claude-plugin", "apps/claude/plugin"],
  ["antigravity-plugin", "apps/antigravity/plugin"],
];

/** Plain-language step for each readiness flag that can stay false. */
const OPEN_STEP_HINTS = {
  domainVerificationConfigured:
    "Set SSH_MCP_OPENAI_DOMAIN_CHALLENGE to the token the OpenAI portal shows, then redeploy",
  screenshotsPrepared: "Capture screenshots for the listing",
  demoRecordingPrepared: "Record the demo video and add its URL as review.demo_recording_url",
  privacyPolicyReviewed: "Read the published privacy policy against the data the tools return",
  componentCspConfigured: "Confirm the MCP App component CSP",
  oauthConfigured: "Finish the OAuth configuration",
  allowedOriginsConfigured: "Configure the allowed origins",
  supportContactConfigured: "Configure the support contact",
  reviewTestCasesPrepared: "Prepare the review test cases",
  dashboardConfigured: "Configure the platform dashboard record",
};

function readJson(root, path) {
  return JSON.parse(readFileSync(join(root, path), "utf8"));
}

/** Reads the manifests into one plain object. Throws when a required file is missing. */
export function collectKit(root) {
  const pkg = readJson(root, "package.json");
  const chatgpt = readJson(root, "apps/chatgpt/plugin/plugin.json");
  const claude = readJson(root, "apps/claude/plugin/.claude-plugin/plugin.json");
  const antigravity = readJson(root, "apps/antigravity/plugin/plugin.json");
  const readiness = {
    chatgpt: readJson(root, "apps/chatgpt/app-readiness.json"),
    claude: readJson(root, "apps/claude/connector-readiness.json"),
  };
  const full = readiness.claude.submission.publicHttpsMcpEndpoint;
  const origin = new URL(full).origin;
  const openai = chatgpt.extensions["com.openai"];
  const readme = readFileSync(join(root, "apps/claude/plugin/README.md"), "utf8");
  return {
    version: pkg.version,
    origin,
    endpoints: {
      full,
      directory: readiness.claude.submission.directoryMcpEndpoint ?? `${full}/devices`,
      inspect: readiness.claude.submission.inspectionMcpEndpoint ?? `${full}/inspect`,
    },
    urls: {
      privacy: `${origin}/privacy`,
      terms: `${origin}/terms`,
      support: `${origin}/support`,
      docs: claude.documentationUrl,
      challenge: `${origin}/.well-known/openai-apps-challenge`,
      reviewerLogin: `${origin}/oauth/reviewer/login`,
    },
    claude: { plugin: claude, readme },
    openai: { plugin: chatgpt, interface: openai.interface, review: openai.review },
    antigravity,
    cases: openai.review.test_cases,
    readiness,
  };
}

function tooLong(label, value, max) {
  return typeof value === "string" && value.length > max
    ? [`${label} is ${value.length} characters (limit ${max})`]
    : [];
}

function missing(label, value) {
  return typeof value === "string" && value.trim() !== "" ? [] : [`${label} is missing`];
}

function checkClaude(kit) {
  const { plugin, readme } = kit.claude;
  const oneLiner = plugin.description;
  return [
    ...missing("Claude displayName", plugin.displayName),
    ...tooLong("Claude displayName", plugin.displayName, LIMITS.claudeName),
    ...tooLong("Claude description (one-liner)", oneLiner, LIMITS.claudeOneLiner),
    ...tooLong("Claude README (listing description)", readme, LIMITS.claudeDescription),
  ];
}

function checkOpenAi(kit) {
  const ui = kit.openai.interface;
  const prompts = ui.defaultPrompt ?? [];
  const capabilities = ui.capabilities ?? [];
  return [
    ...tooLong("OpenAI displayName", ui.displayName, LIMITS.openaiDisplayName),
    ...tooLong("OpenAI shortDescription", ui.shortDescription, LIMITS.openaiShortDescription),
    ...tooLong("OpenAI longDescription", ui.longDescription, LIMITS.openaiLongDescription),
    ...(prompts.length > LIMITS.openaiPrompts
      ? ["OpenAI defaultPrompt has more than 3 items"]
      : []),
    ...prompts.flatMap((p, i) =>
      tooLong(`OpenAI defaultPrompt[${i}]`, p, LIMITS.openaiPromptLength),
    ),
    ...(capabilities.length > LIMITS.openaiCapabilities ? ["OpenAI capabilities exceed 20"] : []),
    ...capabilities.flatMap((c, i) =>
      tooLong(`OpenAI capabilities[${i}]`, c, LIMITS.openaiCapabilityLength),
    ),
    ...(kit.openai.plugin.keywords?.length > LIMITS.openaiKeywords
      ? ["OpenAI keywords exceed 25"]
      : []),
  ];
}

function checkCases(kit) {
  const { positive = [], negative = [] } = kit.cases;
  return [
    ...(positive.length === LIMITS.positiveCases
      ? []
      : [`need exactly ${LIMITS.positiveCases} positive review cases`]),
    ...(negative.length === LIMITS.negativeCases
      ? []
      : [`need exactly ${LIMITS.negativeCases} negative review cases`]),
    ...positive.flatMap((c, i) =>
      c.tools_triggered && c.expected_behavior
        ? []
        : [`positive case ${i + 1} needs tools_triggered and expected_behavior`],
    ),
  ];
}

/** Documented field limits that the portals enforce. Returns a list of problems. */
export function checkLimits(kit) {
  return [...checkClaude(kit), ...checkOpenAi(kit), ...checkCases(kit)];
}

/** Flags still false in the readiness files, as plain steps. */
export function openSteps(kit) {
  const steps = [];
  for (const [platform, data] of Object.entries(kit.readiness)) {
    for (const [flag, value] of Object.entries(data.submission ?? {})) {
      if (value === false) {
        steps.push({ platform, flag, step: OPEN_STEP_HINTS[flag] ?? flag });
      }
    }
  }
  return steps;
}

async function probe(fetchImpl, url, init) {
  try {
    const response = await fetchImpl(url, { redirect: "manual", ...init });
    return { status: response.status, response };
  } catch (error) {
    return { status: 0, error: String(error?.message ?? error) };
  }
}

function result(level, name, detail) {
  return { level, name, detail };
}

async function checkPublicPages(fetchImpl, kit) {
  const out = [];
  for (const key of ["privacy", "terms", "support"]) {
    const { status } = await probe(fetchImpl, kit.urls[key]);
    out.push(
      result(status === 200 ? "pass" : "error", `${key} page`, `${kit.urls[key]} -> ${status}`),
    );
  }
  return out;
}

async function checkResource(fetchImpl, kit, name, endpoint, metadataUrl) {
  const out = [];
  const meta = await probe(fetchImpl, metadataUrl);
  const body = meta.status === 200 ? await meta.response.json() : {};
  const hint =
    meta.status === 404 || meta.status === 403 ? " (not deployed yet, or blocked at the edge)" : "";
  out.push(
    result(
      body.resource === endpoint ? "pass" : "error",
      `${name} protected-resource metadata`,
      `${metadataUrl} -> ${meta.status}, resource ${body.resource ?? "none"}${hint}`,
    ),
  );
  const challenge = await probe(fetchImpl, endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const header = challenge.response?.headers.get("www-authenticate") ?? "";
  out.push(
    result(
      challenge.status === 401 && header.includes(`resource_metadata="${metadataUrl}"`)
        ? "pass"
        : "error",
      `${name} 401 challenge`,
      `${endpoint} -> ${challenge.status}${header ? "" : ", no WWW-Authenticate"}${hint}`,
    ),
  );
  return out;
}

async function checkAuthorizationServer(fetchImpl, kit) {
  const url = `${kit.origin}/.well-known/oauth-authorization-server`;
  const { status, response } = await probe(fetchImpl, url);
  const meta = status === 200 ? await response.json() : {};
  const good =
    meta.code_challenge_methods_supported?.includes("S256") &&
    meta.token_endpoint_auth_methods_supported?.includes("none") &&
    meta.client_id_metadata_document_supported === true &&
    typeof meta.registration_endpoint === "string";
  return [result(good ? "pass" : "error", "authorization server metadata", `${url} -> ${status}`)];
}

async function checkChallengeRoute(fetchImpl, kit) {
  const { status } = await probe(fetchImpl, kit.urls.challenge);
  return [
    result(
      status === 200 ? "pass" : "warn",
      "OpenAI domain challenge",
      status === 200
        ? "served"
        : `${kit.urls.challenge} -> ${status} (set SSH_MCP_OPENAI_DOMAIN_CHALLENGE)`,
    ),
  ];
}

/** Checks what the portals fetch from the deployed server. `fetchImpl` is injectable for tests. */
export async function checkLive(kit, fetchImpl = fetch) {
  const wellKnown = `${kit.origin}/.well-known/oauth-protected-resource`;
  return [
    ...(await checkPublicPages(fetchImpl, kit)),
    ...(await checkAuthorizationServer(fetchImpl, kit)),
    ...(await checkResource(fetchImpl, kit, "/mcp", kit.endpoints.full, wellKnown)),
    ...(await checkResource(
      fetchImpl,
      kit,
      "/mcp/devices",
      kit.endpoints.directory,
      `${wellKnown}/mcp/devices`,
    )),
    ...(await checkResource(
      fetchImpl,
      kit,
      "/mcp/inspect",
      kit.endpoints.inspect,
      `${wellKnown}/mcp/inspect`,
    )),
    ...(await checkChallengeRoute(fetchImpl, kit)),
  ];
}

function table(rows) {
  return rows.map((cells) => `| ${cells.join(" | ")} |`).join("\n");
}

function casesSection(cases) {
  const positive = cases.positive.map((c, i) => `${i + 1}. **${c.description}**: "${c.prompt}"`);
  const negative = cases.negative.map((c, i) => `${i + 1}. **${c.description}**: "${c.prompt}"`);
  return ["Positive (5):", ...positive, "", "Negative (3):", ...negative].join("\n");
}

function stepsSection(steps) {
  if (steps.length === 0) return "Nothing is flagged open in the readiness files.";
  return steps.map((s) => `- [ ] ${s.platform}: ${s.step} (\`${s.flag}\`)`).join("\n");
}

/** One page: what to upload where, what to type, and what is still open. */
export function renderChecklist(kit, { bundles = [], problems = [], live } = {}) {
  const ui = kit.openai.interface;
  const claude = kit.claude.plugin;
  const lines = [
    `# SSH MCP Pro submission kit ${kit.version}`,
    "",
    "Generated from the manifests in this repository. Re-run `pnpm run submit:kit` after any change.",
    "",
    "## Endpoints",
    "",
    `- Device tools (Claude connector submission): ${kit.endpoints.directory}`,
    `- Full server (ChatGPT and Claude plugins, custom connections): ${kit.endpoints.full}`,
    `- Read-only inspection (custom connections only): ${kit.endpoints.inspect}`,
    `- Privacy ${kit.urls.privacy} · Terms ${kit.urls.terms} · Support ${kit.urls.support}`,
    "",
    "## Reviewer access (same for every platform)",
    "",
    `- Sign-in: ${kit.urls.reviewerLogin} (synthetic data only, no MFA, no sign-up)`,
    "- The consent page shows three read scopes. The review account still lists every device tool, and each result is marked as sample data.",
    "- Devices: reviewer-linux-online, reviewer-linux-offline",
    "- Enter the username and password only in each portal's reviewer-credentials field. They live in SSH_MCP_REVIEWER_USERNAME and SSH_MCP_REVIEWER_PASSWORD_HASH; this file never contains them.",
    "",
    "## Review test cases (identical on every platform)",
    "",
    casesSection(kit.cases),
    "",
    "## Upload",
    "",
    table([
      ["Platform", "Where", "Upload", "Fields to type"],
      ["---", "---", "---", "---"],
      [
        "ChatGPT",
        "OpenAI Platform > Plugins",
        "chatgpt-plugin ZIP",
        `Reviewer credentials, demo video URL (${ui.displayName}, ${ui.shortDescription.length}/${LIMITS.openaiShortDescription} subtitle)`,
      ],
      [
        "Claude plugin",
        "claude.ai/directory/manage > Plugin bundle",
        "Public repository folder apps/claude/plugin (ZIP for local testing)",
        "Contact email, data-handling answers",
      ],
      [
        "Claude connector",
        "claude.ai/directory/manage > MCP connector",
        `URL ${kit.endpoints.directory}`,
        `Name ${claude.displayName}, one-liner ${claude.description.length}/${LIMITS.claudeOneLiner}, categories, slug`,
      ],
      [
        "Antigravity",
        "Partner intake form",
        "antigravity-plugin ZIP or the repository",
        "Plugin name and description",
      ],
    ]),
    "",
    "## Bundles",
    "",
    bundles.length
      ? bundles.map((b) => `- ${b.name} (sha256 ${b.sha256})`).join("\n")
      : "Not built in this run.",
    "",
    "## Still open (from the readiness files)",
    "",
    stepsSection(openSteps(kit)),
    "",
    "## Only you can do",
    "",
    "- [ ] ChatGPT: the published listing uses another path, so choose Stage Update. Current users sign in once more after it is published",
    "- [ ] OpenAI: verified publisher identity in the Platform dashboard",
    "- [ ] OpenAI and Claude: type the reviewer credentials into each portal's secure field",
    "- [ ] Claude: choose categories and the permanent URL slug for the connector",
    "- [ ] Claude plugin: make the repository public and pick the GitHub push webhook so later releases sync by themselves",
    "- [ ] Antigravity: submit the partner intake form (no self-serve review is documented)",
    "- [ ] Every platform: after deploy, run `pnpm run submit:kit -- --live` and confirm no ERROR line",
    "",
    "## Field limit problems",
    "",
    problems.length ? problems.map((p) => `- ${p}`).join("\n") : "None.",
  ];
  if (live) {
    lines.push(
      "",
      "## Live server checks",
      "",
      live.map((c) => `- ${c.level.toUpperCase()} ${c.name}: ${c.detail}`).join("\n"),
    );
  }
  return lines.join("\n") + "\n";
}

/** Writes the three plugin ZIPs (each verified) and the checklist into outDir. */
export function buildKit({ root, outDir, live }) {
  const kit = collectKit(root);
  const problems = checkLimits(kit);
  mkdirSync(outDir, { recursive: true });
  const bundles = [];
  for (const [kind, folder] of PLUGINS) {
    const archive = createZip(readPackageDirectory(join(root, folder)));
    verifyBundle(kind, archive, kit.version);
    const name = `ssh-mcp-pro-${kind}-${kit.version}.zip`;
    writeFileSync(join(outDir, name), archive);
    bundles.push({ name, sha256: createHash("sha256").update(archive).digest("hex") });
  }
  writeFileSync(join(outDir, "SUBMISSION.md"), renderChecklist(kit, { bundles, problems, live }));
  return { kit, bundles, problems };
}
