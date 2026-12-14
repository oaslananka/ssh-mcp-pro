import { browserUrlAllowed } from "./browser-origins.js";

export const MAX_READ_SHARE_MS = 30 * 60_000;

export interface SharedBrowserDocument {
  tabId: number;
  documentId: string;
  url: string;
  incognito: boolean;
}

/** Trusted adapter state, never supplied by browser request arguments. */
export interface BrowserReadBinding {
  connectionId: string;
  grantRevision: number;
  policyVersion: number;
  /** New local generation for each authenticated transport lifetime. */
  transportId: string;
}

export interface LocalReadGrant extends BrowserReadBinding {
  document: SharedBrowserDocument;
  ttlMs: number;
}

export interface BrowserReadPolicy extends BrowserReadBinding {
  allowedOrigins: readonly string[];
  canRead: boolean;
}

type ReadOperation = "tabs.list" | "page.read";

export interface ReadTicket {
  readonly op: ReadOperation;
  /** Local cancellation only; never serialize this object to the wire. */
  readonly signal: AbortSignal;
}

interface ActiveShare extends BrowserReadBinding {
  document: SharedBrowserDocument;
  expiresAt: number;
  cancellation: AbortController;
}

function validIdentifier(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.trim() === value &&
    !/[\r\n\t]/u.test(value)
  );
}

export function validBrowserReadBinding(binding: BrowserReadBinding): boolean {
  return (
    validIdentifier(binding.connectionId) &&
    Number.isSafeInteger(binding.grantRevision) &&
    binding.grantRevision >= 0 &&
    Number.isSafeInteger(binding.policyVersion) &&
    binding.policyVersion >= 1 &&
    typeof binding.transportId === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/u.test(binding.transportId)
  );
}

export function sameBrowserReadBinding(
  left: BrowserReadBinding,
  right: BrowserReadBinding,
): boolean {
  return (
    validBrowserReadBinding(right) &&
    left.connectionId === right.connectionId &&
    left.grantRevision === right.grantRevision &&
    left.policyVersion === right.policyVersion &&
    left.transportId === right.transportId
  );
}

export function isShareableBrowserDocument(document: SharedBrowserDocument): boolean {
  if (
    !Number.isSafeInteger(document.tabId) ||
    document.tabId < 0 ||
    !validIdentifier(document.documentId) ||
    document.incognito !== false ||
    typeof document.url !== "string" ||
    document.url.length > 8192
  )
    return false;
  try {
    return browserUrlAllowed(document.url, [new URL(document.url).origin]);
  } catch {
    return false;
  }
}

function sameDocument(left: SharedBrowserDocument, right: SharedBrowserDocument): boolean {
  return (
    left.tabId === right.tabId &&
    left.documentId === right.documentId &&
    left.url === right.url &&
    right.incognito === false
  );
}

function readOperation(op: string): op is ReadOperation {
  return op === "tabs.list" || op === "page.read";
}

/**
 * In-memory local read authorization. The future extension-owned UI is the
 * only caller of share(); native messages must never invoke it. Document and
 * policy snapshots must come from trusted adapters, not model arguments.
 *
 * Tickets are opaque to remote clients, scoped to one sharing generation, and
 * must be rechecked before returning any result. This is not a content
 * sanitizer, transport, or complete browser permission system. Screenshots
 * and all input remain denied until separate protections exist.
 */
export class BrowserReadSession {
  private active: ActiveShare | undefined;
  private tickets = new WeakSet<ReadTicket>();
  private lastNow = -1;

  constructor(private readonly now: () => number = () => performance.now()) {}

  private time(): number | undefined {
    const current = this.now();
    if (!Number.isFinite(current) || current < 0 || current < this.lastNow) {
      this.stop();
      return undefined;
    }
    this.lastNow = current;
    return current;
  }

  /** Call only in response to a real, local user selection. */
  share(grant: LocalReadGrant): boolean {
    this.stop();
    const start = this.time();
    if (
      start === undefined ||
      !validBrowserReadBinding(grant) ||
      !Number.isSafeInteger(grant.ttlMs) ||
      grant.ttlMs <= 0 ||
      grant.ttlMs > MAX_READ_SHARE_MS ||
      !isShareableBrowserDocument(grant.document)
    )
      return false;
    const expiresAt = start + grant.ttlMs;
    if (!Number.isFinite(expiresAt) || expiresAt <= start) return false;
    this.active = {
      connectionId: grant.connectionId,
      grantRevision: grant.grantRevision,
      policyVersion: grant.policyVersion,
      transportId: grant.transportId,
      document: { ...grant.document },
      expiresAt,
      cancellation: new AbortController(),
    };
    return true;
  }

  /** Pause, disconnect and close must all revoke the local grant. */
  stop(): void {
    const previous = this.active;
    this.active = undefined;
    this.tickets = new WeakSet<ReadTicket>();
    previous?.cancellation.abort();
  }

  /** A top-level navigation or tab closure revokes the selected document. */
  documentChanged(tabId: number): void {
    if (this.active?.document.tabId === tabId) this.stop();
  }

  private permits(document: SharedBrowserDocument, policy: BrowserReadPolicy): boolean {
    const now = this.time();
    const active = this.active;
    if (now === undefined || !active) return false;
    if (now >= active.expiresAt) {
      this.stop();
      return false;
    }
    if (policy.connectionId !== active.connectionId || document.tabId !== active.document.tabId) {
      return false;
    }
    if (
      policy.canRead !== true ||
      !sameBrowserReadBinding(active, policy) ||
      !sameDocument(active.document, document) ||
      !browserUrlAllowed(document.url, policy.allowedOrigins)
    ) {
      this.stop();
      return false;
    }
    return true;
  }

  authorize(
    op: string,
    document: SharedBrowserDocument,
    policy: BrowserReadPolicy,
  ): ReadTicket | undefined {
    if (!readOperation(op) || !this.permits(document, policy)) return undefined;
    const active = this.active;
    if (!active || active.cancellation.signal.aborted) return undefined;
    const ticket: ReadTicket = Object.freeze({ op, signal: active.cancellation.signal });
    this.tickets.add(ticket);
    return ticket;
  }

  isCurrent(
    ticket: ReadTicket,
    document: SharedBrowserDocument,
    policy: BrowserReadPolicy,
  ): boolean {
    return this.tickets.has(ticket) && !ticket.signal.aborted && this.permits(document, policy);
  }
}
