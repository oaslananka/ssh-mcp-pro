import { NAMED_BROWSER_CAPABILITIES, NAMED_BROWSER_TOOLS } from "./browser-tool-names.js";
export const REMOTE_CAPABILITIES = [
  "hosts.read",
  "agents.read",
  "agents.admin",
  "system.read",
  "logs.read",
  "service.manage",
  "docker.manage",
  "files.read",
  "files.write",
  "shell.exec",
  "sudo.exec",
  "agent.admin",
  "audit.read",
  "desktop.view",
  "desktop.control",
  "browser.read",
  "browser.control",
] as const;

export type RemoteCapability = (typeof REMOTE_CAPABILITIES)[number];

/**
 * Capabilities that no permission profile grants implicitly. They are omitted
 * from a policy unless explicitly enabled, so agents released before these
 * capabilities existed still accept every policy that leaves them disabled.
 */
export const OPT_IN_CAPABILITIES = [
  "desktop.view",
  "desktop.control",
  "browser.read",
  "browser.control",
] as const;

export type OptInCapability = (typeof OPT_IN_CAPABILITIES)[number];

/**
 * Capabilities that run arbitrary commands. An account turns them on
 * explicitly; until then AI connections neither see nor call shell tools,
 * whatever OAuth scopes they were granted.
 */
export const ACCOUNT_GATED_CAPABILITIES = ["shell.exec", "sudo.exec"] as const;

export type CoreCapability = Exclude<RemoteCapability, OptInCapability>;

export const CORE_CAPABILITIES = REMOTE_CAPABILITIES.filter(
  (capability): capability is CoreCapability =>
    !(OPT_IN_CAPABILITIES as readonly string[]).includes(capability),
);

export const REMOTE_SCOPES = [
  "hosts:read",
  "agents:read",
  "agents:admin",
  "status:read",
  "logs:read",
  "service:manage",
  "docker:manage",
  "files:read",
  "files:write",
  "shell:exec",
  "sudo:exec",
  "desktop:view",
  "desktop:control",
  "browser:read",
  "browser:control",
] as const;

export type RemoteScope = (typeof REMOTE_SCOPES)[number];

export const REVIEWER_DEMO_USER_ID = "demo:openai-reviewer";
export const DEFAULT_INSPECTION_SCOPES = [
  "hosts:read",
  "agents:read",
  "status:read",
] as const satisfies readonly RemoteScope[];

export const REVIEWER_DEMO_SCOPES = DEFAULT_INSPECTION_SCOPES;

// Legacy docker grants remain accepted, but are not advertised.
// Browser scopes are opt-in and never included in default read-only consent.
export const ISSUABLE_REMOTE_SCOPES: readonly RemoteScope[] = [...REMOTE_SCOPES];
export const PUBLIC_REMOTE_SCOPES: readonly RemoteScope[] = ISSUABLE_REMOTE_SCOPES.filter(
  (scope) => scope !== "docker:manage",
);

export const SCOPE_CAPABILITY_MAP: Record<RemoteScope, RemoteCapability[]> = {
  "hosts:read": ["hosts.read"],
  "agents:read": ["agents.read"],
  "agents:admin": ["agents.admin", "agent.admin", "audit.read"],
  "status:read": ["system.read"],
  "logs:read": ["logs.read"],
  "service:manage": ["service.manage"],
  "docker:manage": ["docker.manage"],
  "files:read": ["files.read"],
  "files:write": ["files.write"],
  "shell:exec": ["shell.exec"],
  "sudo:exec": ["sudo.exec"],
  "desktop:view": ["desktop.view"],
  "desktop:control": ["desktop.control"],
  "browser:read": ["browser.read"],
  "browser:control": ["browser.control"],
};

export type AgentProfileName = "read-only" | "operations" | "full-admin" | "custom";

export type CapabilityPolicy = Record<CoreCapability, boolean> &
  Partial<Record<OptInCapability, boolean>>;

export interface AgentPolicy {
  profile: AgentProfileName;
  capabilities: CapabilityPolicy;
  allowPaths: string[];
  denyPaths: string[];
  allowServices: string[];
  allowContainers: string[];
  maxOutputBytes: number;
  maxActionTimeoutSeconds: number;
  version: number;
  /**
   * Sites browser tools may use. Present only while browser access is on, so
   * the signed policy of every other device is unchanged.
   */
  allowBrowserOrigins?: string[] | undefined;
}

export interface GitHubUser {
  id: string;
  login: string;
}

export interface GoogleUser {
  id: string;
  email: string;
  name: string;
  picture?: string | undefined;
}

export interface OAuthClient {
  id: string;
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: "none";
  createdAt: string;
}

/** Persist only the hash of a rotating OAuth refresh credential. */
export interface OAuthRefreshTokenRecord {
  connectionId?: string | undefined;
  tokenHash: string;
  familyId: string;
  clientId: string;
  userId: string;
  resource: string;
  scope: string;
  expiresAt: string;
  usedAt?: string | undefined;
  revokedAt?: string | undefined;
  createdAt: string;
}

/** Which devices an OAuth connection may reach: none, the current set, listed devices or a shared profile. */
export type OAuthDeviceConnectionSelection =
  boolean | "current" | { deviceIds: string[] } | { profileId: string };

/** Deferred connection grant; activation occurs only during code redemption. */
export type OAuthConnectionIntent =
  { selection: OAuthDeviceConnectionSelection } | { replaceConnectionId: string };

export interface OAuthAuthorizationCode {
  connectionIntent?: OAuthConnectionIntent | undefined;
  connectionId?: string | undefined;
  id: string;
  codeHash: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  resource: string;
  scope: string;
  expiresAt: string;
  usedAt?: string | undefined;
  createdAt: string;
}

/** What a new sign-in is for: the app, where it returns to and the endpoint it will use. */
export type OAuthSignInTarget = Pick<
  OAuthAuthorizationCode,
  "clientId" | "redirectUri" | "resource"
>;

export interface RemoteAgentRecord {
  id: string;
  userId: string;
  alias: string;
  status: "pending" | "online" | "offline" | "revoked";
  publicKey?: string | undefined;
  profile: AgentProfileName;
  policy: AgentPolicy;
  policyVersion: number;
  hostMetadata?: (AgentHostMetadata & { agentVersion?: string | undefined }) | undefined;
  lastSeenAt?: string | undefined;
  createdAt: string;
  updatedAt: string;
}

export interface AgentEnrollmentTokenRecord {
  id: string;
  agentId: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  usedAt?: string | undefined;
  createdAt: string;
}

export interface AgentRuntimeHealth {
  launchMode?: "supervised" | "standalone" | undefined;
  automaticUpdates?: boolean | undefined;
  updateChannel?: "stable" | undefined;
  startupState?:
    "verified" | "configured_unverified" | "disabled" | "recovery_required" | "unknown" | undefined;
  migrationPhase?: string | undefined;
  recoveryFrom?: string | undefined;
  nextAction?: string | undefined;
  windowsTaskEnabled?: boolean | undefined;
  updatePendingReason?: "busy_deferred" | "check_pending" | undefined;
}

export interface AgentHostMetadata {
  hostname: string;
  os: string;
  arch: string;
  platform: string;
  runtime_health?: AgentRuntimeHealth | undefined;
}

/**
 * What the control plane keeps about a tool call: who, which device and tool,
 * when and how it ended. What was asked and returned is only relayed, so the
 * record has no field for it.
 */
export interface ActionRecord {
  id: string;
  userId: string;
  agentId: string;
  tool: RemoteToolName;
  capability: RemoteCapability;
  status: "pending" | "sent" | "completed" | "denied" | "timeout" | "error";
  issuedAt: string;
  deadline: string;
  completedAt?: string | undefined;
  errorCode?: RemoteErrorCode | undefined;
}

export interface AuditEvent {
  id: string;
  userId?: string | undefined;
  agentId?: string | undefined;
  actionId?: string | undefined;
  eventType: string;
  severity: "info" | "warn" | "error";
  metadata: Record<string, unknown>;
  createdAt: string;
}

export const REMOTE_TOOLS = [
  "list_hosts",
  "list_agents",
  "create_enrollment_token",
  "get_agent_install_command",
  "get_system_status",
  "tail_logs",
  "restart_service",
  "docker_ps",
  "docker_logs",
  "docker_restart",
  "file_search",
  "file_content_search",
  "file_read",
  "file_write",
  "file_replace",
  "file_inspect",
  "file_manage",
  "run_shell",
  "process_start",
  "process_read",
  "process_input",
  "process_stop",
  "run_shell_as_root",
  "update_agent_policy",
  "revoke_agent",
  "get_audit_events",
  "desktop_screenshot",
  "desktop_list_windows",
  "desktop_focus_window",
  "desktop_click",
  "desktop_move_mouse",
  "desktop_drag",
  "desktop_scroll",
  "desktop_type_text",
  "desktop_press_keys",
  "desktop_mouse_button",
  "desktop_window_control",
  "desktop_clipboard",
  "desktop_launch_app",
  "browser_list_tabs",
  "browser_screenshot",
  "browser_read_page",
  "browser_activate_tab",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_press_keys",
  "browser_scroll",
  "browser_close_tab",
  "browser_api",
  "browser_cdp",
  "browser_capture",
  "browser_dialog",
  "browser_pdf",
  "browser_emulate",
  "browser_evaluate",
  ...NAMED_BROWSER_TOOLS,
] as const;

export const DESKTOP_TOOLS = [
  "desktop_screenshot",
  "desktop_list_windows",
  "desktop_focus_window",
  "desktop_click",
  "desktop_move_mouse",
  "desktop_drag",
  "desktop_scroll",
  "desktop_type_text",
  "desktop_press_keys",
  "desktop_mouse_button",
  "desktop_window_control",
  "desktop_clipboard",
  "desktop_launch_app",
] as const;

export type DesktopToolName = (typeof DESKTOP_TOOLS)[number];

export const BROWSER_TOOLS = [
  "browser_list_tabs",
  "browser_screenshot",
  "browser_read_page",
  "browser_activate_tab",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_press_keys",
  "browser_scroll",
  "browser_close_tab",
  "browser_api",
  "browser_cdp",
  "browser_capture",
  "browser_dialog",
  "browser_pdf",
  "browser_emulate",
  "browser_evaluate",
  ...NAMED_BROWSER_TOOLS,
] as const;

export type BrowserToolName = (typeof BROWSER_TOOLS)[number];

export type RemoteToolName = (typeof REMOTE_TOOLS)[number];

export const TOOL_CAPABILITY_MAP: Record<RemoteToolName, RemoteCapability> = {
  list_hosts: "hosts.read",
  list_agents: "agents.read",
  create_enrollment_token: "agents.admin",
  get_agent_install_command: "agents.admin",
  get_system_status: "system.read",
  tail_logs: "logs.read",
  restart_service: "service.manage",
  docker_ps: "docker.manage",
  docker_logs: "docker.manage",
  docker_restart: "docker.manage",
  file_search: "files.read",
  file_content_search: "files.read",
  file_read: "files.read",
  file_write: "files.write",
  file_replace: "files.write",
  file_inspect: "files.read",
  file_manage: "files.write",
  run_shell: "shell.exec",
  process_start: "shell.exec",
  process_read: "shell.exec",
  process_input: "shell.exec",
  process_stop: "shell.exec",
  run_shell_as_root: "sudo.exec",
  update_agent_policy: "agents.admin",
  revoke_agent: "agents.admin",
  get_audit_events: "audit.read",
  desktop_screenshot: "desktop.view",
  desktop_list_windows: "desktop.view",
  desktop_focus_window: "desktop.control",
  desktop_click: "desktop.control",
  desktop_move_mouse: "desktop.control",
  desktop_drag: "desktop.control",
  desktop_scroll: "desktop.control",
  desktop_type_text: "desktop.control",
  desktop_press_keys: "desktop.control",
  desktop_mouse_button: "desktop.control",
  desktop_window_control: "desktop.control",
  desktop_clipboard: "desktop.control",
  desktop_launch_app: "desktop.control",
  browser_list_tabs: "browser.read",
  browser_screenshot: "browser.read",
  browser_read_page: "browser.read",
  browser_activate_tab: "browser.control",
  browser_navigate: "browser.control",
  browser_click: "browser.control",
  browser_type: "browser.control",
  browser_press_keys: "browser.control",
  browser_scroll: "browser.control",
  browser_close_tab: "browser.control",
  browser_api: "browser.control",
  browser_cdp: "browser.control",
  browser_capture: "browser.control",
  browser_dialog: "browser.control",
  browser_pdf: "browser.control",
  browser_emulate: "browser.control",
  browser_evaluate: "browser.control",
  ...NAMED_BROWSER_CAPABILITIES,
};

export function isDesktopTool(tool: string): tool is DesktopToolName {
  return (DESKTOP_TOOLS as readonly string[]).includes(tool);
}

export function isBrowserTool(tool: string): tool is BrowserToolName {
  return (BROWSER_TOOLS as readonly string[]).includes(tool);
}

export const REMOTE_ERROR_CODES = [
  "UNAUTHORIZED",
  "FORBIDDEN",
  "INVALID_TOKEN",
  "INVALID_SCOPE",
  "INVALID_CLIENT",
  "INVALID_REDIRECT_URI",
  "PKCE_VALIDATION_FAILED",
  "AGENT_NOT_FOUND",
  "AGENT_OFFLINE",
  "AGENT_REVOKED",
  "AGENT_TIMEOUT",
  "ACTION_OUTCOME_UNKNOWN",
  "POLICY_DENIED",
  "CAPABILITY_DENIED",
  "ACTION_EXPIRED",
  "ACTION_REPLAY_DETECTED",
  "SIGNATURE_INVALID",
  "COMMAND_TIMEOUT",
  "OUTPUT_TRUNCATED",
  "FILE_CONFLICT",
  "UNSUPPORTED_PLATFORM",
  "UNSUPPORTED_PLATFORM_OR_PRIVILEGE",
  "INTERNAL_ERROR",
] as const;

export type RemoteErrorCode = (typeof REMOTE_ERROR_CODES)[number];

export interface AgentHelloEnvelope {
  type: "agent.hello";
  agent_id: string;
  timestamp: string;
  nonce: string;
  capabilities: RemoteCapability[];
  agent_version: string;
  host: AgentHostMetadata;
  signature: string;
}

export interface ActionRequestEnvelope {
  type: "action.request";
  action_id: string;
  agent_id: string;
  user_id: string;
  /** Server-assigned OAuth connection identity; required for browser actions only. */
  connection_id?: string | undefined;
  /** Server-assigned device grant revision; required for browser actions only. */
  grant_revision?: number | undefined;
  /** Display label for a new direct tab supporting a live permission check. */
  site_client?: string | undefined;
  tool: RemoteToolName;
  capability: RemoteCapability;
  args: Record<string, unknown>;
  policy_version: number;
  issued_at: string;
  deadline: string;
  nonce: string;
  signature: string;
}

export interface ActionResultEnvelope {
  type: "action.result";
  action_id: string;
  agent_id: string;
  nonce: string;
  status: "ok" | "error";
  exit_code?: number | undefined;
  stdout?: string | undefined;
  stderr?: string | undefined;
  started_at: string;
  finished_at: string;
  truncated: boolean;
  next_offset_bytes?: number | undefined;
  error_code?: RemoteErrorCode | undefined;
  message?: string | undefined;
  signature: string;
}

export interface PolicyUpdateEnvelope {
  type: "policy.update";
  agent_id: string;
  policy: AgentPolicy;
  policy_version: number;
  issued_at: string;
  nonce: string;
  signature: string;
}

export type SignInProvider = "github" | "google";

/** A provider identity whose sign-in was just completed; the label is a login or an email. */
export interface SignInIdentity {
  provider: SignInProvider;
  id: string;
  label: string;
}

export interface RemotePrincipal {
  connectionId?: string | undefined;
  clientId?: string | undefined;
  userId: string;
  githubId: string;
  githubLogin: string;
  email?: string | undefined;
  displayName?: string | undefined;
  provider?: "github" | "google" | "demo" | undefined;
  scopes: RemoteScope[];
  capabilities: RemoteCapability[];
  tokenId: string;
  /** Protected resource the access token was issued for. */
  audience?: string | undefined;
}

export interface RemoteConfig {
  enabled: boolean;
  publicBaseUrl: string;
  mcpResourceUrl: string;
  databaseUrl: string;
  githubClientId?: string | undefined;
  githubClientSecret?: string | undefined;
  githubCallbackUrl: string;
  googleClientId?: string | undefined;
  googleClientSecret?: string | undefined;
  googleCallbackUrl: string;
  reviewerUsername?: string | undefined;
  reviewerPasswordHash?: string | undefined;
  allowAllUsers: boolean;
  allowedGitHubLogins: string[];
  allowedGitHubIds: string[];
  allowedGoogleEmails: string[];
  allowedGoogleSubIds: string[];
  accessTokenTtlSeconds: number;
  authCodeTtlSeconds: number;
  enrollmentTokenTtlSeconds: number;
  controlPlaneSigningKeyPath: string;
  jwtSigningKeyPath: string;
  agentWsPath: string;
  agentHelloTimeoutMs?: number | undefined;
  agentHeartbeatIntervalMs?: number | undefined;
  agentIdleTimeoutMs?: number | undefined;
  maxAgentConnections?: number | undefined;
  maxAgentConnectionsPerAgent?: number | undefined;
  maxActionTimeoutSeconds: number;
  maxOutputBytes: number;
  maxOAuthClients: number;
  /** Days before action rows and audit events are deleted. */
  activityRetentionDays?: number | undefined;
  /** Central billing service; without both values there are no plans or device limits. */
  billingServiceUrl?: string | undefined;
  billingServiceToken?: string | undefined;
  /** Trial phase: plans exist only for service owners, every other account has none. */
  billingOwnersOnly?: boolean | undefined;
}
