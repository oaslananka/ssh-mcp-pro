import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { describe, expect, test } from "vitest";
import {
  BrowserBridgeDispatcher,
  executeBrowserAction,
} from "../../src/remote/agent-browser-bridge-dispatch.js";
import { BrowserControlSession } from "../../src/remote/browser-control-session.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import type { ActionRequestEnvelope } from "../../src/remote/types.js";

function makeFakeSocket(failWrite = false): { socket: Socket; written: Buffer[] } {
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

function makeAction(overrides: Partial<ActionRequestEnvelope> = {}): ActionRequestEnvelope {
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

describe("BrowserControlSession full branch coverage", () => {
  test("covers share validation, pause/resume, permits, consequential approvals, and snapshot", async () => {
    let now = 1000;
    const session = new BrowserControlSession(() => now);
    const doc = {
      tabId: 1,
      documentId: "doc_1",
      url: "https://docs.example.com/a",
      incognito: false,
    };
    const policy = {
      connectionId: "conn_1",
      grantRevision: 1,
      policyVersion: 2,
      transportId: "tr_1",
      allowedOrigins: ["https://docs.example.com"],
      canRead: true,
      canControl: true,
    };
    expect(session.snapshot().active).toBe(false);
    expect(session.pause()).toBe(false);
    expect(session.resume()).toBe(false);
    expect(
      session.share({
        connectionId: "conn_1",
        grantRevision: 1,
        policyVersion: 2,
        transportId: "tr_1",
        document: doc,
        mode: "control",
        ttlMs: 0,
      }),
    ).toBe(false);

    expect(
      session.share({
        connectionId: "conn_1",
        grantRevision: 1,
        policyVersion: 2,
        transportId: "tr_1",
        document: doc,
        mode: "control",
        ttlMs: 60_000,
      }),
    ).toBe(true);
    expect(session.snapshot()).toMatchObject({ active: true, paused: false, mode: "control" });
    expect(session.permits("page.read", doc, policy)).toBe(true);
    expect(session.permits("page.click", doc, policy)).toBe(true);
    expect(session.permits("page.click", doc, { ...policy, canControl: false })).toBe(false);
    expect(session.permits("page.read", doc, { ...policy, connectionId: "other" })).toBe(false);
    expect(session.permits("page.read", { ...doc, tabId: 99 }, policy)).toBe(false);
    expect(session.permits("bogus" as "page.read", doc, policy)).toBe(false);
    expect(
      session.registerDocumentRefs(doc, [
        { ref: "bad", tag: "a", label: "x", sensitive: false, consequential: false },
        { ref: "e1", tag: "button", label: "Go", sensitive: false, consequential: false },
      ]),
    ).toBe(true);
    expect(session.resolveElementRef(doc, "bad")).toBeUndefined();

    expect(session.pause()).toBe(true);
    expect(session.registerDocumentRefs(doc, [])).toBe(false);
    expect(session.resolveElementRef(doc, "e1")).toBeUndefined();
    expect(session.permits("page.read", doc, policy)).toBe(false);
    expect(await session.requestActionApproval("req_0", "page.click", "Save", doc)).toBe(false);
    expect(session.resume()).toBe(true);

    const approvalPromise = session.requestActionApproval("req_1", "page.click", "Save", doc);
    expect(session.snapshot().pendingApproval?.requestId).toBe("req_1");
    const supersededPromise = session.requestActionApproval("req_dup", "page.click", "Save", doc);
    expect(await approvalPromise).toBe(false);
    expect(session.resolveActionApproval("wrong", true)).toBe(false);
    expect(session.resolveActionApproval("req_dup", true)).toBe(true);
    expect(await supersededPromise).toBe(true);

    const denyPromise = session.requestActionApproval("req_2", "page.click", "Delete", doc);
    expect(session.resolveActionApproval("req_2", false)).toBe(false);
    expect(await denyPromise).toBe(false);

    expect(
      session.permits("page.read", doc, { ...policy, allowedOrigins: ["https://other.example"] }),
    ).toBe(false);
    expect(session.snapshot().active).toBe(false);

    session.share({
      connectionId: "conn_1",
      grantRevision: 1,
      policyVersion: 2,
      transportId: "tr_1",
      document: doc,
      mode: "read",
      ttlMs: 10_000,
    });
    expect(session.permits("page.click", doc, policy)).toBe(false);
    now += 20_000;
    expect(session.permits("page.read", doc, policy)).toBe(false);
    expect(session.resume()).toBe(false);

    now -= 5_000;
    expect(session.snapshot().active).toBe(false);
  });
});

describe("BrowserBridgeDispatcher and executeBrowserAction coverage", () => {
  test("handles lifecycle, responses, limits, errors, pause, disconnect, and revoke", async () => {
    const dispatcher = new BrowserBridgeDispatcher();
    const policy = createAgentPolicy("operations");
    policy.capabilities["browser.read"] = true;
    policy.allowBrowserOrigins = ["https://docs.example.com"];

    expect((await dispatcher.dispatch(makeAction(), policy, 1000)).ok).toBe(false);
    expect(
      (await dispatcher.dispatch(makeAction({ connection_id: undefined }), policy, 1000)).ok,
    ).toBe(false);

    const { socket, written } = makeFakeSocket();
    expect(dispatcher.handleClientMessage(socket, { type: "hello" })).toBe(false);
    dispatcher.registerSocket(socket, "ext-1");
    expect(dispatcher.handleClientMessage(socket, { type: "unknown" })).toBe(false);
    expect(
      dispatcher.handleClientMessage(socket, {
        type: "hello",
        browser: { name: "Chrome" },
        paused: false,
      }),
    ).toBe(true);

    // Mismatched browser filter denies; matching browser and empty browser succeed.
    expect(
      (
        await dispatcher.dispatch(
          makeAction({ tool: "browser_list_tabs", args: { browser: "firefox" } }),
          policy,
          5000,
        )
      ).ok,
    ).toBe(false);
    const p1 = dispatcher.dispatch(
      makeAction({ tool: "browser_list_tabs", args: {} }),
      policy,
      5000,
    );
    const frame1 = JSON.parse(written.at(-1)!.subarray(4).toString("utf8")) as { id: string };
    expect(
      dispatcher.handleClientMessage(socket, {
        type: "response",
        id: "unknown_id",
        ok: true,
        result: {},
      }),
    ).toBe(true);
    dispatcher.handleClientMessage(socket, {
      type: "response",
      id: frame1.id,
      ok: true,
      result: { tabs: [] },
    });
    expect(await p1).toEqual({ ok: true, result: { tabs: [] } });

    const p2 = dispatcher.dispatch(makeAction(), policy, 5000);
    const frame2 = JSON.parse(written.at(-1)!.subarray(4).toString("utf8")) as { id: string };
    dispatcher.handleClientMessage(socket, {
      type: "response",
      id: frame2.id,
      ok: false,
      error: { code: "UNKNOWN_CODE", message: "x".repeat(300) },
    });
    expect(await p2).toEqual({
      ok: false,
      error: { code: "POLICY_DENIED", message: "Browser request denied" },
    });

    const p3 = dispatcher.dispatch(makeAction(), policy, 5000);
    const frame3 = JSON.parse(written.at(-1)!.subarray(4).toString("utf8")) as { id: string };
    dispatcher.handleClientMessage(socket, {
      type: "response",
      id: frame3.id,
      ok: true,
      result: { huge: "x".repeat(950_000) },
    });
    expect((await p3).ok).toBe(false);

    // MAX_IN_FLIGHT cap (8 concurrent, 9th rejected) then cleared by pause.
    const inflight = Array.from({ length: 8 }, () =>
      dispatcher.dispatch(makeAction(), policy, 5000),
    );
    expect((await dispatcher.dispatch(makeAction(), policy, 5000)).ok).toBe(false);
    dispatcher.handleClientMessage(socket, { type: "status", paused: true });
    expect((await Promise.all(inflight)).every((o) => !o.ok)).toBe(true);

    dispatcher.handleClientMessage(socket, { type: "status", paused: false });
    const p5 = dispatcher.dispatch(makeAction(), policy, 5000);
    dispatcher.revokeAll("owner revoked");
    expect((await p5).ok).toBe(false);

    const p6 = dispatcher.dispatch(makeAction(), policy, 5000);
    socket.emit("close");
    expect((await p6).ok).toBe(false);

    const broken = makeFakeSocket(true);
    dispatcher.registerSocket(broken.socket, "ext-broken");
    dispatcher.handleClientMessage(broken.socket, { type: "hello", paused: false });
    expect((await dispatcher.dispatch(makeAction(), policy, 5000)).ok).toBe(false);

    await expect(executeBrowserAction(makeAction(), 10, undefined)).rejects.toMatchObject({
      code: "UNSUPPORTED_PLATFORM",
    });
    await expect(
      executeBrowserAction(makeAction(), 10, async () => ({
        ok: false,
        error: { code: "POLICY_DENIED", message: "denied" },
      })),
    ).rejects.toMatchObject({ code: "POLICY_DENIED" });
    await expect(
      executeBrowserAction(makeAction(), 10, async () => ({
        ok: true,
        result: { blob: "a".repeat(950_000) },
      })),
    ).rejects.toMatchObject({ code: "OUTPUT_TRUNCATED" });
    const okExec = await executeBrowserAction(makeAction(), 10, async () => ({
      ok: true,
      result: { title: "Hello" },
    }));
    expect(okExec.stdout).toBe('{"title":"Hello"}');
  });
});
