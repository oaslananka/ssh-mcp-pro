import { afterEach, describe, expect, test } from "vitest";
import { AgentEnrollmentService } from "../../src/remote/agent-enrollment.js";
import { hashSecret } from "../../src/remote/crypto.js";
import { RemoteStore } from "../../src/remote/store.js";
import type { AuditEvent, RemoteConfig, RemotePrincipal } from "../../src/remote/types.js";

const stores: RemoteStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function fixture() {
  const store = new RemoteStore(":memory:");
  stores.push(store);
  const events: Array<Omit<AuditEvent, "id" | "createdAt">> = [];
  const service = new AgentEnrollmentService(
    {
      publicBaseUrl: "https://example.test",
      enrollmentTokenTtlSeconds: 600,
    } as RemoteConfig,
    store,
    (event) => events.push(event),
  );
  const principal = (userId: string, isAdmin = true): RemotePrincipal =>
    ({
      userId,
      tokenId: `tok_${userId}`,
      capabilities: isAdmin ? ["agents.admin"] : ["agents.read"],
    }) as RemotePrincipal;
  return { store, events, service, principal };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

describe("remote agent enrollment service", () => {
  test("denies enrollment without agents.admin, leaving the store unchanged", () => {
    const { service, store, principal, events } = fixture();
    expect(
      captureError(() =>
        service.createEnrollmentToken(principal("alice", false), { alias: "node" }),
      ),
    ).toMatchObject({ code: "INVALID_SCOPE", status: 403 });
    expect(store.listAgents("alice")).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  test("enrolls for the requesting user and stores only a token hash", () => {
    const { service, store, principal, events } = fixture();
    const result = service.createEnrollmentToken(principal("alice"), {
      alias: " node-1 ",
      requested_profile: "unknown-profile",
    });
    const token = result.enrollment_token;
    expect(token).toEqual(expect.any(String));
    expect(typeof token).toBe("string");
    const agent = store.getAgentByAlias("alice", "node-1");
    expect(agent).toMatchObject({
      alias: "node-1",
      userId: "alice",
      status: "pending",
      profile: "read-only",
    });
    expect(store.listAgents("bob")).toEqual([]);
    expect(store.getEnrollmentTokenByHash(hashSecret(String(token)))).toMatchObject({
      agentId: agent?.id,
      userId: "alice",
    });
    expect(result).toMatchObject({
      agent_id: agent?.id,
      alias: "node-1",
      token_recoverable: true,
      expires_in_seconds: 600,
    });
    expect(JSON.stringify(events)).not.toContain(String(token));
    expect(events).toMatchObject([
      {
        userId: "alice",
        agentId: agent?.id,
        eventType: "enrollment_token_created",
        severity: "info",
      },
    ]);
  });

  test("prevents duplicate live aliases per user without blocking other users", () => {
    const { service, store, principal } = fixture();
    const first = service.createEnrollmentToken(principal("alice"), { alias: "shared-name" });
    const enrolled = store.getAgent(String(first.agent_id))!;
    store.updateAgent({ ...enrolled, status: "offline", publicKey: "key" });
    expect(
      captureError(() =>
        service.createEnrollmentToken(principal("alice"), { alias: "shared-name" }),
      ),
    ).toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("already have a device with this name"),
    });
    expect(store.getAgent(String(first.agent_id))).toBeDefined();
    service.createEnrollmentToken(principal("bob"), { alias: "shared-name" });
    expect(store.listAgents("alice")).toHaveLength(1);
    expect(store.listAgents("bob")).toHaveLength(1);
  });

  test("approving the same name again replaces a setup that stopped halfway", () => {
    const { service, store, principal } = fixture();
    const first = service.createEnrollmentToken(principal("alice"), { alias: "laptop" });
    const others = [
      service.createEnrollmentToken(principal("alice"), { alias: "server" }),
      service.createEnrollmentToken(principal("bob"), { alias: "laptop" }),
    ];

    const second = service.createEnrollmentToken(principal("alice"), { alias: " laptop " });

    expect(store.getAgent(String(first.agent_id))).toBeUndefined();
    expect(
      store.getEnrollmentTokenByHash(hashSecret(String(first.enrollment_token))),
    ).toBeUndefined();
    for (const kept of [...others, second]) {
      expect(store.getAgent(String(kept.agent_id))?.status).toBe("pending");
      expect(
        store.getEnrollmentTokenByHash(hashSecret(String(kept.enrollment_token))),
      ).toBeDefined();
    }
  });

  test("allows retrying the same alias after an unused enrollment token has expired", () => {
    const { service, store, principal } = fixture();
    const first = service.createEnrollmentToken(principal("alice"), { alias: "linux-laptop" });
    const firstToken = store.getEnrollmentTokenByHash(hashSecret(String(first.enrollment_token)));
    expect(firstToken).toBeDefined();
    store.pruneExpiredTransientRecords(firstToken!.expiresAt);

    expect(store.getAgentByAlias("alice", "linux-laptop")).toBeUndefined();
    const second = service.createEnrollmentToken(principal("alice"), { alias: "linux-laptop" });
    expect(second.agent_id).not.toBe(first.agent_id);
    expect(store.listAgents("alice")).toHaveLength(1);
  });

  test("reuses the alias of a revoked device without discarding its history", () => {
    const { service, store, principal } = fixture();
    const first = service.createEnrollmentToken(principal("alice"), { alias: "msi" });
    const revoked = store.getAgent(String(first.agent_id))!;
    store.updateAgent({ ...revoked, status: "revoked", updatedAt: new Date().toISOString() });

    const second = service.createEnrollmentToken(principal("alice"), { alias: "msi" });

    expect(second.agent_id).not.toBe(first.agent_id);
    expect(store.getAgentByAlias("alice", "msi")?.id).toBe(second.agent_id);
    const kept = store.getAgent(String(first.agent_id));
    expect(kept?.status).toBe("revoked");
    expect(kept?.alias).toMatch(/^msi \(revoked [^)]+\)$/u);
    expect(store.listAgents("alice")).toHaveLength(2);
  });

  test("touchAgentLastSeen refreshes liveness without rewriting or reviving the device", () => {
    const { service, store, principal } = fixture();
    const created = service.createEnrollmentToken(principal("alice"), { alias: "live" });
    const id = String(created.agent_id);
    store.touchAgentLastSeen(id, "2026-12-22T10:00:00.000Z");
    expect(store.getAgent(id)).toMatchObject({
      alias: "live",
      status: "pending",
      lastSeenAt: "2026-12-22T10:00:00.000Z",
    });

    const agent = store.getAgent(id)!;
    store.updateAgent({ ...agent, status: "revoked", updatedAt: "2026-12-22T10:01:00.000Z" });
    store.touchAgentLastSeen(id, "2026-12-22T11:00:00.000Z");
    expect(store.getAgent(id)?.lastSeenAt).toBe("2026-12-22T10:00:00.000Z");
  });

  test("quotes apostrophes in install commands and does not claim old tokens are recoverable", () => {
    const { service, store, principal } = fixture();
    const result = service.createEnrollmentToken(principal("alice"), {
      alias: "host's terminal",
      requested_profile: "operations",
    });
    const agent = store.getAgentByAlias("alice", "host's terminal");
    expect(agent?.profile).toBe("operations");
    const issued = result.commands as Record<string, string>;
    expect(issued.npm).toContain("host'\"'\"'s terminal");
    expect(issued.windows).toContain("'host''s terminal'");
    expect(issued.run).toContain("ssh-mcp-pro-agent run");

    const existing = service.installCommand(agent!, undefined);
    const commands = existing.commands as Record<string, string>;
    expect(existing.token_recoverable).toBe(false);
    expect(existing.expires_in_seconds).toBeUndefined();
    expect(existing).not.toHaveProperty("enrollment_token");
    expect(commands.npm).toContain("<create-a-new-enrollment-token>");
    expect(commands.windows).toContain("<create-a-new-enrollment-token>");
    expect(store.listAgents("alice")).toHaveLength(1);
  });
});
