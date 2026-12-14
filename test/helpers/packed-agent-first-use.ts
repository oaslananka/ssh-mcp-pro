import { spawn, execFile } from "node:child_process";
import { statSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import { hostname, release, totalmem, type as osType } from "node:os";
import { expect } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { nowIso } from "../../src/remote/crypto.js";
import { safeLocalEnrollmentFailure } from "../../src/remote/agent-browser-enrollment.js";
import { postFixtureEnrollment } from "./packed-agent-callback.js";
import { stopFixtureChildren, waitForFixture } from "./packed-agent-lifecycle.js";
import type { RemoteControlPlane } from "../../src/remote/control-plane.js";

type FixtureFetch = (
  url: string,
  init?: RequestInit & { expectedStatus?: number },
) => Promise<Record<string, unknown>>;

type Authorization = { Authorization: string };

function createPackedAgentFixture(workspace: string, root: string) {
  const packageRoot = path.join(workspace, "node_modules", "ssh-mcp-pro");
  const cli = path.join(packageRoot, "dist", "agent-bin.js");
  const expectedVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
  expect(JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")).version).toBe(
    expectedVersion,
  );
  expect(existsSync(cli)).toBe(true);
  const isolatedHome = path.join(root, "first-user");
  mkdirSync(isolatedHome, { mode: 0o700 });
  const localConfig = path.join(isolatedHome, ".sshautomator", "agent.json");
  const platformEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(path|systemroot|systemdrive|windir|comspec|pathext|computername|username|user|os|lang|lc_all|processor_architecture|psmodulepath)$/iu.test(
        name,
      ),
    ),
  );
  // Keep an isolated profile while supplying the normal Windows application
  // data directories expected by native tools. Do not inherit user app data.
  const windowsProfile =
    process.platform === "win32"
      ? {
          APPDATA: path.join(isolatedHome, "AppData", "Roaming"),
          LOCALAPPDATA: path.join(isolatedHome, "AppData", "Local"),
        }
      : {};
  for (const directory of Object.values(windowsProfile)) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  const env = {
    ...platformEnv,
    ...windowsProfile,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    SSHAUTOMATOR_AGENT_CONFIG: localConfig,
  };
  const children: ReturnType<typeof spawn>[] = [];
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 20000 });
  function launch(...args: string[]) {
    const child = spawn(process.execPath, [cli, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let text = "";
    child.stdout!.on("data", (x) => {
      text = (text + String(x)).slice(-65536);
    });
    child.stderr!.on("data", (x) => {
      text = (text + String(x)).slice(-65536);
    });
    return { child, read: () => text };
  }
  async function stop(child: ReturnType<typeof spawn>) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await Promise.race([exit, sleep(5000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exit;
    }
  }
  return {
    expectedVersion,
    localConfig,
    run,
    launch,
    stop,
    stopAll: () => stopFixtureChildren(children, stop),
  };
}

type Fixture = ReturnType<typeof createPackedAgentFixture>;
type RunningAgent = ReturnType<Fixture["launch"]>;

async function verifyCleanStart({ run, localConfig, expectedVersion }: Fixture) {
  expect((await run("--version")).stdout.trim()).toBe(expectedVersion);
  expect((await run("status")).stdout).toContain("not enrolled");
  expect(existsSync(localConfig)).toBe(false);
  console.log("ACCEPT: installed executable starts without an existing enrollment");
}

async function enrollPackedAgent(
  { run, localConfig }: Fixture,
  pending: RunningAgent,
  baseUrl: string,
  authorization: Authorization,
  jsonFetch: FixtureFetch,
): Promise<string> {
  const url = await waitForFixture(
    () => /http:\/\/127\.0\.0\.1:\d+\/dashboard\?[^\s]+/u.exec(pending.read())?.[0],
    Boolean,
    "browser handoff URL",
  );
  const link = new URL(url!);
  expect(link.origin).toBe(baseUrl);
  expect(link.searchParams.get("local_enroll_alias")).toBe("packed-first-user");
  expect(existsSync(localConfig)).toBe(false);
  const issued = await jsonFetch(baseUrl + "/api/agents/enrollment-tokens", {
    method: "POST",
    headers: authorization,
    body: JSON.stringify({ alias: "packed-first-user", requested_profile: "read-only" }),
    expectedStatus: 201,
  });
  const oneTime = String(issued.enrollment_token);
  expect(url!.includes(oneTime)).toBe(false);
  const handoff = await postFixtureEnrollment(link.searchParams.get("local_enroll_port"), baseUrl, {
    state: link.searchParams.get("local_enroll_state"),
    token: oneTime,
  });
  expect(handoff).toBe(200);
  await waitForFixture(
    pending.read,
    (s) => s.includes("Signed readiness confirmed"),
    "signed readiness",
  );
  expect(existsSync(localConfig)).toBe(true);
  if (process.platform !== "win32") expect(statSync(localConfig).mode & 0o777).toBe(0o600);
  expect((await run("status")).stdout).toContain("Profile: read-only");
  expect((await run("status")).stdout).toContain("Alias: packed-first-user");
  console.log("ACCEPT: actual CLI browser-handoff protocol, signed ready, fresh configuration");
  return String(issued.agent_id);
}

function createFixtureAccess(
  client: Client,
  baseUrl: string,
  authorization: Authorization,
  jsonFetch: FixtureFetch,
) {
  const list = async () =>
    (await client.callTool({ name: "list_agents", arguments: {} })).structuredContent as {
      agents: Array<Record<string, unknown>>;
    };
  const inspect = () =>
    client.callTool({
      name: "get_system_status",
      arguments: { agent_id_or_alias: "packed-first-user", timeout_seconds: 30 },
    });
  const rpc = (name: string, args: Record<string, unknown>) =>
    jsonFetch(baseUrl + "/mcp", {
      method: "POST",
      headers: authorization,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
      expectedStatus: 200,
    });
  return { list, inspect, rpc };
}

type FixtureAccess = ReturnType<typeof createFixtureAccess>;

async function verifyGrantedInspection(
  { run, expectedVersion }: Fixture,
  { inspect, rpc }: FixtureAccess,
  agentId: string,
) {
  const result = await inspect();
  expect(result.structuredContent).toMatchObject({ action: { status: "ok", exit_code: 0 } });
  const stdout = (result.structuredContent as { action: { stdout: string } }).action.stdout;
  if (process.platform === "win32") {
    expect(JSON.parse(stdout)).toMatchObject({
      CsName: hostname(),
      OsName: osType(),
      OsVersion: release(),
      CsTotalPhysicalMemory: totalmem(),
    });
  } else {
    expect(stdout).toContain(osType());
  }
  const denied = await rpc("run_shell", {
    agent_id_or_alias: agentId,
    command: "node --version",
  });
  // Shell tools are on for the account, so the denial comes from the device policy.
  expect(denied.error).toBeUndefined();
  expect(denied.result).toMatchObject({
    isError: true,
    structuredContent: { error: { code: "CAPABILITY_DENIED" } },
  });
  expect(JSON.stringify(denied)).not.toContain("turned off for this account");
  const audit = await rpc("get_audit_events", { agent_id_or_alias: agentId });
  expect(JSON.stringify(audit)).toContain("action_completed");
  const update = await run("update", "status");
  expect(JSON.parse(update.stdout)).toMatchObject({
    cliVersion: expectedVersion,
    connection: "not_verified",
    nextAction: "check",
  });
  console.log("ACCEPT: native system status, policy denial, audit, local update status");
}

async function verifyReconnectAndRevocation(
  { stop, launch }: Fixture,
  { list, inspect, rpc }: FixtureAccess,
  pending: RunningAgent,
  controlPlane: RemoteControlPlane,
  agentId: string,
  connectionId: string,
) {
  await stop(pending.child);
  await waitForFixture(list, (r) => r.agents[0]?.status === "offline", "offline");
  const offline = await rpc("get_system_status", { agent_id_or_alias: agentId });
  expect(JSON.stringify(offline)).toContain("AGENT_OFFLINE");
  const reconnect = launch("run");
  await waitForFixture(
    reconnect.read,
    (s) => s.includes("Signed readiness confirmed"),
    "reconnect",
  );
  await waitForFixture(
    list,
    (r) => r.agents[0]?.status === "online" && r.agents[0]?.policy_application_state === "applied",
    "reconnect applied policy",
  );
  expect((await inspect()).structuredContent).toMatchObject({
    action: { status: "ok", exit_code: 0 },
  });
  controlPlane.store.setOAuthConnectionDevices("github:169144131", connectionId, [], nowIso());
  expect((await list()).agents).toEqual([]);
  const revoked = await rpc("get_system_status", { agent_id_or_alias: agentId });
  expect(JSON.stringify(revoked)).toContain("AGENT_NOT_FOUND");
  console.log("PACKED_CLI_PASS: offline, reconnect, new signed result, grant removal");
}

function reportPackedAgentFailure(localConfig: string, readEnrollmentOutput?: () => string) {
  const prefix = "Local enrollment failed: ";
  const diagnostic = readEnrollmentOutput?.()
    .split(/\r?\n/u)
    .find((line) => line.startsWith(prefix));
  if (diagnostic) {
    console.log(
      "Packed enrollment diagnostic:",
      safeLocalEnrollmentFailure(new Error(diagnostic.slice(prefix.length))),
    );
  }
  console.log(
    "Packed enrollment storage:",
    JSON.stringify({
      directory: existsSync(path.dirname(localConfig)),
      key: existsSync(path.join(path.dirname(localConfig), "agent-ed25519.json")),
      config: existsSync(localConfig),
    }),
  );
  // Only report predefined activity-event counts; never raw logs, paths,
  // tokens, native command output or private device details.
  const logPath = path.join(path.dirname(localConfig), "logs", "agent-activity.jsonl");
  if (existsSync(logPath)) {
    const events = new Map<string, number>();
    for (const line of readFileSync(logPath, "utf8").split("\n")) {
      try {
        const { event } = JSON.parse(line) as { event?: unknown };
        if (
          typeof event === "string" &&
          [
            "action_started",
            "action_finished",
            "action_failed",
            "action_expired",
            "action_replay",
            "policy_mismatch",
            "message_rejected",
            "signature_rejected",
            "socket_error",
            "transport_open",
          ].includes(event)
        )
          events.set(event, (events.get(event) ?? 0) + 1);
      } catch {
        // Ignore an incomplete log record while the fixture is still running.
      }
    }
    console.log(
      "Packed agent diagnostic event counts:",
      JSON.stringify(Object.fromEntries(events)),
    );
  }
}

/** Run the installed CLI against an isolated loopback control plane. Provider login
 * and owner grant are fixture interactions; native commands and agent are real. */
export async function exercisePackedAgentFirstUse(
  workspace: string,
  root: string,
  baseUrl: string,
  controlPlane: RemoteControlPlane,
  token: string,
  jsonFetch: FixtureFetch,
): Promise<void> {
  const fixture = createPackedAgentFixture(workspace, root);
  let client: Client | undefined;
  let readEnrollmentOutput: (() => string) | undefined;
  try {
    await verifyCleanStart(fixture);
    const authorization = { Authorization: "Bearer " + token };
    const pending = fixture.launch("remote", "--server", baseUrl, "--alias", "packed-first-user");
    readEnrollmentOutput = pending.read;
    const agentId = await enrollPackedAgent(fixture, pending, baseUrl, authorization, jsonFetch);
    client = new Client(
      { name: "isolated-first-user-client", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), {
        requestInit: { headers: authorization },
      }),
    );
    const access = createFixtureAccess(client, baseUrl, authorization, jsonFetch);
    const { list } = access;
    expect((await list()).agents).toEqual([]);
    const connection = controlPlane.store.listUserOAuthConnections("github:169144131")[0]!;
    expect(connection).toBeDefined();
    controlPlane.store.setShellToolsEnabled("github:169144131", true, nowIso());
    controlPlane.store.setOAuthConnectionDevices(
      "github:169144131",
      connection.id,
      [agentId],
      nowIso(),
    );
    await waitForFixture(
      list,
      (r) =>
        r.agents[0]?.status === "online" && r.agents[0]?.policy_application_state === "applied",
      "granted device and applied policy",
    );
    await verifyGrantedInspection(fixture, access, agentId);
    await verifyReconnectAndRevocation(
      fixture,
      access,
      pending,
      controlPlane,
      agentId,
      connection.id,
    );
  } catch (error) {
    reportPackedAgentFailure(fixture.localConfig, readEnrollmentOutput);
    throw error;
  } finally {
    await fixture.stopAll();
    await client?.close();
  }
}
