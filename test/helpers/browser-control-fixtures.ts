import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { createAgentPolicy } from "../../src/remote/policy.js";
import type { RemoteStore } from "../../src/remote/store.js";
import type { ActionRequestEnvelope, RemoteAgentRecord } from "../../src/remote/types.js";

export function makeBrowserTestAgent(
  overrides: Partial<RemoteAgentRecord> = {},
): RemoteAgentRecord {
  const policy = createAgentPolicy("full-admin");
  return {
    id: "agt_1",
    userId: "usr_1",
    alias: "workstation",
    publicKey: "pk",
    status: "online",
    profile: "full-admin",
    policy,
    policyVersion: 2,
    hostMetadata: { agentVersion: "1.25.0", platform: "win32" },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

export function makeBrowserTestAction(
  overrides: Partial<ActionRequestEnvelope> = {},
): ActionRequestEnvelope {
  return {
    type: "action.request",
    action_id: "act_1",
    agent_id: "agt_1",
    user_id: "usr_1",
    connection_id: "conn_1",
    grant_revision: 1,
    tool: "browser_read_page",
    capability: "browser.read",
    args: { tab_id: 1, allow_submit: true, approved: true, auto_approve: true },
    policy_version: 1,
    issued_at: new Date().toISOString(),
    deadline: new Date(Date.now() + 30_000).toISOString(),
    nonce: "nonce_1",
    signature: "sig",
    ...overrides,
  };
}

export function makeFakeBrowserSocket(failWrite = false): { socket: Socket; written: Buffer[] } {
  const emitter = new EventEmitter();
  const written: Buffer[] = [];
  const socket = Object.assign(emitter, {
    write(chunk: Buffer) {
      if (failWrite) throw new Error("write failed");
      written.push(Buffer.from(chunk));
      return true;
    },
  }) as unknown as Socket;
  return { socket, written };
}

/** Stores a user, the agent and an OAuth connection that may use it. */
export function seedBrowserGrant(store: RemoteStore, agent: RemoteAgentRecord, now: string) {
  const { userId } = agent;
  const clientId = `cli_${userId}`;
  store.upsertUser({
    internalId: userId,
    id: `gh-${userId}`,
    login: userId,
    name: userId,
    email: `${userId}@example.com`,
    now,
  });
  store.insertAgent(agent);
  store.insertClient({
    id: `ocl_${userId}`,
    clientId,
    clientName: "Claude",
    redirectUris: ["https://claude.ai/callback"],
    grantTypes: ["authorization_code"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
    createdAt: now,
  });
  const connectionId = store.createOAuthConnection(userId, clientId, now, false);
  store.setOAuthConnectionDevices(userId, connectionId, [agent.id], now);
  return {
    connectionId,
    principal: { userId, provider: "github" as const, clientId, connectionId },
  };
}
