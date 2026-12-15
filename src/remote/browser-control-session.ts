import { browserUrlAllowed } from "./browser-origins.js";
import {
  isShareableBrowserDocument,
  MAX_READ_SHARE_MS,
  sameBrowserReadBinding,
  validBrowserReadBinding,
  type BrowserReadBinding,
  type SharedBrowserDocument,
} from "./browser-read-session.js";
import type { BrowserOp } from "./browser-protocol.js";

export type BrowserShareMode = "read" | "control";

export interface BrowserControlPolicy extends BrowserReadBinding {
  allowedOrigins: readonly string[];
  canRead: boolean;
  canControl: boolean;
}

export interface LocalControlGrant extends BrowserReadBinding {
  document: SharedBrowserDocument;
  mode: BrowserShareMode;
  ttlMs: number;
}

export interface ElementRefEntry {
  readonly ref: string;
  readonly tag: string;
  readonly label: string;
  readonly consequential: boolean;
  readonly sensitive: boolean;
}

export interface PendingActionApproval {
  readonly requestId: string;
  readonly op: BrowserOp;
  readonly summary: string;
  readonly origin: string;
  readonly expiresAt: number;
}

export interface BrowserSessionSnapshot {
  readonly active: boolean;
  readonly paused: boolean;
  readonly mode?: BrowserShareMode;
  readonly origin?: string;
  readonly tabId?: number;
  readonly remainingMs?: number;
  readonly pendingApproval?: PendingActionApproval;
}

const READ_OPS = new Set<BrowserOp>(["tabs.list", "page.read", "tab.screenshot"]);
const CONTROL_OPS = new Set<BrowserOp>([
  "tab.activate",
  "tab.navigate",
  "page.click",
  "page.type",
  "page.keys",
  "page.scroll",
]);
const APPROVAL_TTL_MS = 30_000;
const MAX_REFS_PER_DOCUMENT = 64;

interface ActiveControlShare extends BrowserReadBinding {
  document: SharedBrowserDocument;
  mode: BrowserShareMode;
  paused: boolean;
  expiresAt: number;
  cancellation: AbortController;
  refs: Map<string, ElementRefEntry>;
  refDocumentKey: string;
}

interface StoredApproval extends PendingActionApproval {
  readonly documentKey: string;
  readonly resolve: (approved: boolean) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function documentKey(doc: SharedBrowserDocument): string {
  return `${doc.tabId}:${doc.documentId}:${doc.url}`;
}

function sameDocument(left: SharedBrowserDocument, right: SharedBrowserDocument): boolean {
  return (
    left.tabId === right.tabId &&
    left.documentId === right.documentId &&
    left.url === right.url &&
    right.incognito === false
  );
}

/**
 * Local consent, pause/resume, document-scoped element ref registry, and
 * consequential-action approval gate for the shipped MV3 extension.
 *
 * Only trusted extension UI events may call share(), pause(), resume(), stop(),
 * or resolveActionApproval(). Remote/model messages must never invoke them.
 */
export class BrowserControlSession {
  private active: ActiveControlShare | undefined;
  private pendingApproval: StoredApproval | undefined;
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

  /** Start a bounded local sharing session from an explicit trusted user action. */
  share(grant: LocalControlGrant): boolean {
    this.stop();
    const start = this.time();
    if (
      start === undefined ||
      !validBrowserReadBinding(grant) ||
      !Number.isSafeInteger(grant.ttlMs) ||
      grant.ttlMs <= 0 ||
      grant.ttlMs > MAX_READ_SHARE_MS ||
      !isShareableBrowserDocument(grant.document)
    ) {
      return false;
    }
    const expiresAt = start + grant.ttlMs;
    if (!Number.isFinite(expiresAt) || expiresAt <= start) return false;
    this.active = {
      connectionId: grant.connectionId,
      grantRevision: grant.grantRevision,
      policyVersion: grant.policyVersion,
      transportId: grant.transportId,
      document: { ...grant.document },
      mode: grant.mode,
      paused: false,
      expiresAt,
      cancellation: new AbortController(),
      refs: new Map(),
      refDocumentKey: documentKey(grant.document),
    };
    return true;
  }

  pause(): boolean {
    if (!this.active) return false;
    this.active.paused = true;
    this.clearPendingApproval(false);
    return true;
  }

  resume(): boolean {
    const now = this.time();
    if (now === undefined || !this.active) return false;
    if (now >= this.active.expiresAt) {
      this.stop();
      return false;
    }
    this.active.paused = false;
    return true;
  }

  /** Immediately revoke sharing, clear document refs, and abort in-flight work. */
  stop(): void {
    const previous = this.active;
    this.active = undefined;
    this.clearPendingApproval(false);
    previous?.cancellation.abort();
  }

  /** Top-level navigation or tab close immediately invalidates refs and revokes sharing. */
  documentChanged(tabId: number): void {
    if (this.active?.document.tabId === tabId) this.stop();
  }

  /** Update approved document refs only for the exact currently shared document. */
  registerDocumentRefs(doc: SharedBrowserDocument, entries: readonly ElementRefEntry[]): boolean {
    const active = this.active;
    if (!active || active.paused || !sameDocument(active.document, doc)) return false;
    active.refs.clear();
    active.refDocumentKey = documentKey(doc);
    for (const entry of entries.slice(0, MAX_REFS_PER_DOCUMENT)) {
      if (/^e\d{1,3}$/u.test(entry.ref)) {
        active.refs.set(entry.ref, Object.freeze({ ...entry }));
      }
    }
    return true;
  }

  /** Resolve a ref only if it belongs to the exact current approved document. */
  resolveElementRef(doc: SharedBrowserDocument, ref: string): ElementRefEntry | undefined {
    const active = this.active;
    if (
      !active ||
      active.paused ||
      !sameDocument(active.document, doc) ||
      active.refDocumentKey !== documentKey(doc)
    ) {
      return undefined;
    }
    return active.refs.get(ref);
  }

  private matchesOpMode(
    op: BrowserOp,
    active: ActiveControlShare,
    policy: BrowserControlPolicy,
  ): boolean {
    const isControl = CONTROL_OPS.has(op);
    if (!READ_OPS.has(op) && !isControl) return false;
    return !isControl || (active.mode === "control" && policy.canControl);
  }

  private matchesBindingAndDocument(
    active: ActiveControlShare,
    doc: SharedBrowserDocument,
    policy: BrowserControlPolicy,
  ): boolean {
    return (
      policy.canRead &&
      sameBrowserReadBinding(active, policy) &&
      sameDocument(active.document, doc) &&
      browserUrlAllowed(doc.url, policy.allowedOrigins)
    );
  }

  /** Verify all 10 security invariants for an operation on the current document. */
  permits(op: BrowserOp, doc: SharedBrowserDocument, policy: BrowserControlPolicy): boolean {
    const now = this.time();
    const active = this.active;
    if (now === undefined || !active || active.paused) return false;
    if (now >= active.expiresAt) {
      this.stop();
      return false;
    }
    if (policy.connectionId !== active.connectionId || doc.tabId !== active.document.tabId) {
      return false;
    }
    if (!this.matchesOpMode(op, active, policy)) return false;
    if (!this.matchesBindingAndDocument(active, doc, policy)) {
      this.stop();
      return false;
    }
    return true;
  }

  /**
   * Request explicit local user confirmation for a consequential action
   * (such as navigation or submit/delete/payment clicks). Never auto-approves.
   */
  requestActionApproval(
    requestId: string,
    op: BrowserOp,
    summary: string,
    doc: SharedBrowserDocument,
  ): Promise<boolean> {
    const now = this.time();
    const active = this.active;
    if (
      now === undefined ||
      !active ||
      active.paused ||
      active.mode !== "control" ||
      !sameDocument(active.document, doc)
    ) {
      return Promise.resolve(false);
    }
    this.clearPendingApproval(false);
    const origin = new URL(doc.url).origin;
    const key = documentKey(doc);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingApproval?.requestId === requestId) {
          this.pendingApproval = undefined;
          resolve(false);
        }
      }, APPROVAL_TTL_MS);
      this.pendingApproval = {
        requestId,
        op,
        summary: summary.slice(0, 160),
        origin,
        expiresAt: now + APPROVAL_TTL_MS,
        documentKey: key,
        resolve,
        timer,
      };
    });
  }

  /** Called ONLY by a trusted local click in the extension popup UI. */
  resolveActionApproval(requestId: string, approved: boolean): boolean {
    const pending = this.pendingApproval;
    if (pending?.requestId !== requestId) return false;
    const active = this.active;
    const valid =
      approved &&
      active !== undefined &&
      !active.paused &&
      documentKey(active.document) === pending.documentKey;
    this.clearPendingApproval(valid);
    return valid;
  }

  private clearPendingApproval(result: boolean): void {
    const pending = this.pendingApproval;
    if (!pending) return;
    this.pendingApproval = undefined;
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  get signal(): AbortSignal | undefined {
    return this.active?.cancellation.signal;
  }

  snapshot(): BrowserSessionSnapshot {
    const now = this.time();
    const active = this.active;
    if (now === undefined || !active) return { active: false, paused: false };
    if (now >= active.expiresAt) {
      this.stop();
      return { active: false, paused: false };
    }
    return {
      active: true,
      paused: active.paused,
      mode: active.mode,
      origin: new URL(active.document.url).origin,
      tabId: active.document.tabId,
      remainingMs: Math.max(0, active.expiresAt - now),
      ...(this.pendingApproval
        ? {
            pendingApproval: {
              requestId: this.pendingApproval.requestId,
              op: this.pendingApproval.op,
              summary: this.pendingApproval.summary,
              origin: this.pendingApproval.origin,
              expiresAt: this.pendingApproval.expiresAt,
            },
          }
        : {}),
    };
  }
}
