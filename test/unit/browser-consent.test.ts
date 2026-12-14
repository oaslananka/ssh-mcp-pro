import { describe, expect, test } from "vitest";
import {
  BrowserConsentController,
  type ConsentCandidate,
} from "../../src/remote/browser-consent.js";
import { BrowserReadSession } from "../../src/remote/browser-read-session.js";

const candidate: ConsentCandidate = {
  document: {
    tabId: 7,
    documentId: "doc-a",
    url: "https://example.test/path?private=fixture",
    incognito: false,
  },
  policy: {
    connectionId: "con_0123456789abcdef0123456789abcdef",
    grantRevision: 1,
    policyVersion: 1,
    transportId: "fixture-transport-a",
    canRead: true,
    allowedOrigins: ["https://example.test"],
  },
  connectionLabel: "My AI client",
};

function fixture() {
  let now = 0;
  const session = new BrowserReadSession(() => now);
  const controller = new BrowserConsentController(session, () => now);
  return {
    session,
    controller,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("local consent presentation", () => {
  test("starts disconnected and cannot grant without a presented selection", () => {
    const { controller, session } = fixture();
    expect(controller.status(candidate)).toEqual({ kind: "unavailable" });
    expect(session.authorize("page.read", candidate.document, candidate.policy)).toBeUndefined();
  });

  test("shows only origin, client label and permitted duration choices before sharing", () => {
    const { controller, session } = fixture();
    const offer = controller.present(candidate)!;
    expect(offer).toEqual({
      origin: "https://example.test",
      connectionLabel: "My AI client",
      durations: [5, 15, 30],
    });
    expect(controller.status(candidate)).toEqual({ kind: "ready", offer });
    expect(JSON.stringify(offer)).not.toContain("private");
    expect(session.authorize("page.read", candidate.document, candidate.policy)).toBeUndefined();
  });

  test("requires the exact local offer and a valid duration and then shows remaining time", () => {
    const { controller, session, advance } = fixture();
    const offer = controller.present(candidate)!;
    expect(controller.approve({ ...offer }, 5, candidate)).toBe(false);
    expect(controller.approve(offer, 60, candidate)).toBe(false);
    expect(controller.approve(offer, 5, candidate)).toBe(true);
    expect(session.authorize("page.read", candidate.document, candidate.policy)).toBeDefined();
    expect(controller.status(candidate)).toEqual({ kind: "sharing", offer, remainingMs: 300_000 });
    advance(12_000);
    expect(controller.status(candidate)).toEqual({ kind: "sharing", offer, remainingMs: 288_000 });
    expect(controller.approve(offer, 5, candidate)).toBe(false);
  });

  test("expires unopened consent offers and requires a fresh local selection", () => {
    const { controller, advance } = fixture();
    const offer = controller.present(candidate)!;
    advance(60_000);
    expect(controller.approve(offer, 5, candidate)).toBe(false);
    expect(controller.status(candidate)).toEqual({ kind: "unavailable" });
  });

  test("refuses changed document, connection, policy, label or incognito before approval", () => {
    const { controller, session } = fixture();
    for (const current of [
      { ...candidate, document: { ...candidate.document, documentId: "doc-b" } },
      { ...candidate, document: { ...candidate.document, incognito: true } },
      {
        ...candidate,
        policy: { ...candidate.policy, connectionId: "con_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      },
      { ...candidate, policy: { ...candidate.policy, canRead: false } },
      { ...candidate, policy: { ...candidate.policy, allowedOrigins: [] } },
      { ...candidate, connectionLabel: "Changed client" },
    ]) {
      const offer = controller.present(candidate)!;
      expect(controller.approve(offer, 5, current)).toBe(false);
      expect(session.authorize("page.read", candidate.document, candidate.policy)).toBeUndefined();
    }
  });

  test("invalidates both pending offers and active sharing on changes to authenticated generations", () => {
    const { controller, session } = fixture();
    for (const policy of [
      { ...candidate.policy, grantRevision: 2 },
      { ...candidate.policy, policyVersion: 2 },
      { ...candidate.policy, transportId: "fixture-transport-b" },
    ]) {
      const changed = { ...candidate, policy };
      const offer = controller.present(candidate)!;
      expect(controller.approve(offer, 5, changed)).toBe(false);
      expect(controller.approve(offer, 5, candidate)).toBe(false);
      const active = controller.present(candidate)!;
      expect(controller.approve(active, 5, candidate)).toBe(true);
      expect(controller.status(changed)).toEqual({ kind: "unavailable" });
      expect(controller.status(candidate)).toEqual({ kind: "unavailable" });
      expect(session.authorize("page.read", candidate.document, candidate.policy)).toBeUndefined();
      const fresh = controller.present(changed)!;
      expect(controller.approve(fresh, 5, changed)).toBe(true);
    }
  });

  test("stops immediately on disconnect, permission loss or expiry", () => {
    const { controller, session, advance } = fixture();
    const start = () => controller.approve(controller.present(candidate)!, 5, candidate);
    expect(start()).toBe(true);
    const ticket = session.authorize("page.read", candidate.document, candidate.policy)!;
    controller.stop();
    expect(session.isCurrent(ticket, candidate.document, candidate.policy)).toBe(false);
    expect(controller.status(candidate)).toEqual({ kind: "unavailable" });
    expect(start()).toBe(true);
    expect(controller.status(undefined)).toEqual({ kind: "unavailable" });
    expect(start()).toBe(true);
    expect(
      controller.status({ ...candidate, policy: { ...candidate.policy, canRead: false } }),
    ).toEqual({ kind: "unavailable" });
    expect(start()).toBe(true);
    advance(300_000);
    expect(controller.status(candidate)).toEqual({ kind: "unavailable" });
  });

  test("rejects unsafe or unverifiable candidates", () => {
    const { controller } = fixture();
    for (const invalid of [
      { ...candidate, connectionLabel: "" },
      { ...candidate, connectionLabel: "spoof\u202e" },
      { ...candidate, policy: { ...candidate.policy, connectionId: "legacy" } },
      { ...candidate, document: { ...candidate.document, incognito: true } },
      { ...candidate, document: { ...candidate.document, url: "file:///fixture" } },
      { ...candidate, document: { ...candidate.document, url: "https://other.test/" } },
    ]) {
      expect(controller.present(invalid)).toBeUndefined();
    }
  });

  test("copies input state and revokes on a new presentation", () => {
    const { controller, session } = fixture();
    const mutable = { ...candidate, document: { ...candidate.document } };
    const first = controller.present(mutable)!;
    mutable.document.url = "https://example.test/other";
    expect(controller.approve(first, 5, mutable)).toBe(false);
    const second = controller.present(candidate)!;
    expect(controller.approve(second, 5, candidate)).toBe(true);
    const third = controller.present(candidate)!;
    expect(third).not.toBe(second);
    expect(session.authorize("page.read", candidate.document, candidate.policy)).toBeUndefined();
    expect(controller.approve(second, 5, candidate)).toBe(false);
  });
});
