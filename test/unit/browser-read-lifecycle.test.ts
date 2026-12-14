import { describe, expect, test, vi } from "vitest";
import { runReadLifecycle } from "../../src/remote/browser-read-lifecycle.js";
import { BrowserReadSession } from "../../src/remote/browser-read-session.js";

const document = {
  tabId: 7,
  documentId: "fixture-doc",
  url: "https://example.test/fixture",
  incognito: false,
};
const binding = {
  connectionId: "fixture-connection",
  grantRevision: 1,
  policyVersion: 1,
  transportId: "fixture-transport",
};
const policy = { ...binding, canRead: true, allowedOrigins: ["https://example.test"] };
const request = {
  type: "request",
  protocol: 1,
  id: "fixture",
  op: "page.read",
  args: { tab_id: 7 },
};

function fixture() {
  const session = new BrowserReadSession(() => 0);
  session.share({ ...binding, document, ttlMs: 60_000 });
  let current: { document: typeof document; policy: typeof policy } | undefined = {
    document,
    policy,
  };
  return {
    session,
    context: () => current,
    change: (next: typeof current) => {
      current = next;
    },
  };
}

describe("local read completion guard with synthetic data", () => {
  test("returns the fixture result only with current local authority", async () => {
    const f = fixture();
    expect(
      await runReadLifecycle(f.session, request, f.context, async () => "fixture", 1000),
    ).toEqual({ kind: "completed", value: "fixture" });
  });

  test("does not start an invalid or unauthorized operation", async () => {
    const f = fixture();
    const work = vi.fn(async () => "fixture");
    expect(
      await runReadLifecycle(f.session, { ...request, op: "page.click" }, f.context, work, 1000),
    ).toEqual({ kind: "denied" });
    f.session.stop();
    expect(await runReadLifecycle(f.session, request, f.context, work, 1000)).toEqual({
      kind: "denied",
    });
    expect(work).not.toHaveBeenCalled();
  });

  test("revocation immediately rejects pending completion even when work ignores cancellation", async () => {
    const f = fixture();
    let complete!: (value: string) => void;
    let signal: AbortSignal | undefined;
    const pending = runReadLifecycle(
      f.session,
      request,
      f.context,
      (_request, s) => {
        signal = s;
        return new Promise<string>((resolve) => {
          complete = resolve;
        });
      },
      1000,
    );
    f.session.stop();
    expect(await pending).toEqual({ kind: "denied" });
    expect(signal?.aborted).toBe(true);
    complete("late fixture");
  });

  test("rechecks current snapshot before returning and denies changed or absent authority", async () => {
    for (const changed of [
      undefined,
      { document, policy: { ...policy, grantRevision: 2 } },
      { document: { ...document, documentId: "new-doc" }, policy },
    ]) {
      const f = fixture();
      const result = await runReadLifecycle(
        f.session,
        request,
        f.context,
        async () => {
          f.change(changed);
          return "fixture";
        },
        1000,
      );
      expect(result).toEqual({ kind: "denied" });
    }
  });

  test("bounds a stalled operation and never returns its late result", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      let complete!: (value: string) => void;
      let signal: AbortSignal | undefined;
      const pending = runReadLifecycle(
        f.session,
        request,
        f.context,
        (_request, s) => {
          signal = s;
          return new Promise<string>((resolve) => {
            complete = resolve;
          });
        },
        100,
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toEqual({ kind: "timeout" });
      expect(signal?.aborted).toBe(true);
      complete("late fixture");
    } finally {
      vi.useRealTimers();
    }
  });

  test("contains synchronous adapter failures without leaking raw errors", async () => {
    const f = fixture();
    const work = vi.fn(() => {
      throw new Error("private synchronous fixture");
    });
    expect(await runReadLifecycle(f.session, request, f.context, work, 1000)).toEqual({
      kind: "failed",
    });
    expect(work).toHaveBeenCalledTimes(1);
  });

  test("does not expose raw adapter errors or accept invalid deadlines", async () => {
    const f = fixture();
    const work = vi.fn(async () => {
      throw new Error("private fixture");
    });
    expect(await runReadLifecycle(f.session, request, f.context, work, 1000)).toEqual({
      kind: "failed",
    });
    work.mockClear();
    expect(await runReadLifecycle(f.session, request, f.context, work, 0)).toEqual({
      kind: "denied",
    });
    expect(await runReadLifecycle(f.session, request, f.context, work, Number.NaN)).toEqual({
      kind: "denied",
    });
    expect(work).not.toHaveBeenCalled();
  });
});
