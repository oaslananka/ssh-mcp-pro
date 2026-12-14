import { authorizeReadRequest, type BrowserReadRequest } from "./browser-read-request.js";
import type {
  BrowserReadSession,
  BrowserReadPolicy,
  SharedBrowserDocument,
} from "./browser-read-session.js";

interface ReadContext {
  document: SharedBrowserDocument;
  policy: BrowserReadPolicy;
}

type Outcome<T> = { kind: "completed"; value: T } | { kind: "denied" | "timeout" | "failed" };

const MAX_OPERATION_MS = 30_000;

/**
 * Local completion guard for synthetic read fixtures. No browser API, transport,
 * authentication or page reader is implemented here. The context provider must
 * be trusted, current and independent of the untrusted request.
 */
export async function runReadLifecycle<T>(
  session: BrowserReadSession,
  request: unknown,
  current: () => ReadContext | undefined,
  work: (request: BrowserReadRequest, signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<Outcome<T>> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_OPERATION_MS) {
    return { kind: "denied" };
  }

  function context(): ReadContext | undefined {
    try {
      const snapshot = current();
      if (!snapshot) session.stop();
      return snapshot;
    } catch {
      session.stop();
      return undefined;
    }
  }

  const initial = context();
  if (!initial) return { kind: "denied" };
  const authorized = authorizeReadRequest(request, session, initial.document, initial.policy);
  if (!authorized) return { kind: "denied" };
  const { ticket } = authorized;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel = () => {};
  try {
    const outcome = await new Promise<Outcome<T>>((resolve) => {
      cancel = () => {
        resolve({ kind: "denied" });
        controller.abort();
      };
      ticket.signal.addEventListener("abort", cancel, { once: true });
      if (ticket.signal.aborted) {
        cancel();
        return;
      }
      timer = setTimeout(() => {
        resolve({ kind: "timeout" });
        controller.abort();
      }, timeoutMs);
      // The async wrapper captures synchronous adapter throws and rejected
      // promises without deferring the start of an already authorized task.
      const complete = async () => {
        try {
          const value = await work(authorized.request, controller.signal);
          resolve({ kind: "completed", value });
        } catch {
          resolve({ kind: "failed" });
        }
      };
      void complete();
    });
    if (outcome.kind !== "completed") return outcome;
    const latest = context();
    if (!latest || !session.isCurrent(ticket, latest.document, latest.policy)) {
      controller.abort();
      return { kind: "denied" };
    }
    return outcome;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    ticket.signal.removeEventListener("abort", cancel);
  }
}
