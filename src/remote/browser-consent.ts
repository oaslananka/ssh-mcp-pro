import { browserUrlAllowed } from "./browser-origins.js";
import {
  isShareableBrowserDocument,
  validBrowserReadBinding,
  sameBrowserReadBinding,
  type BrowserReadPolicy,
  type BrowserReadSession,
  type SharedBrowserDocument,
} from "./browser-read-session.js";

const DURATIONS = Object.freeze([5, 15, 30] as const);
const OFFER_TTL_MS = 60_000;

export interface ConsentCandidate {
  document: SharedBrowserDocument;
  policy: BrowserReadPolicy;
  connectionLabel: string;
}

export interface ConsentOffer {
  readonly origin: string;
  readonly connectionLabel: string;
  readonly durations: readonly number[];
}

export type ConsentStatus =
  | { kind: "unavailable" }
  | { kind: "ready"; offer: ConsentOffer }
  | { kind: "sharing"; offer: ConsentOffer; remainingMs: number };

interface Presentation {
  candidate: ConsentCandidate;
  offer: ConsentOffer;
  deadline: number;
  sharing: boolean;
}

function validCandidate(candidate: ConsentCandidate): boolean {
  return (
    validBrowserReadBinding(candidate.policy) &&
    /^con_[0-9a-f]{32}$/u.test(candidate.policy.connectionId) &&
    candidate.policy.canRead === true &&
    typeof candidate.connectionLabel === "string" &&
    candidate.connectionLabel.length > 0 &&
    candidate.connectionLabel.length <= 100 &&
    candidate.connectionLabel.trim() === candidate.connectionLabel &&
    !/[\p{Cc}\p{Cf}]/u.test(candidate.connectionLabel) &&
    isShareableBrowserDocument(candidate.document) &&
    browserUrlAllowed(candidate.document.url, candidate.policy.allowedOrigins)
  );
}

function sameCandidate(original: ConsentCandidate, current: ConsentCandidate): boolean {
  return (
    original.document.tabId === current.document.tabId &&
    original.document.documentId === current.document.documentId &&
    original.document.url === current.document.url &&
    original.document.incognito === current.document.incognito &&
    sameBrowserReadBinding(original.policy, current.policy) &&
    original.policy.canRead === current.policy.canRead &&
    original.connectionLabel === current.connectionLabel &&
    original.policy.allowedOrigins.length === current.policy.allowedOrigins.length &&
    original.policy.allowedOrigins.every((site, i) => site === current.policy.allowedOrigins.at(i))
  );
}

/**
 * Local consent presentation model. Its caller must be the extension-owned UI
 * with trusted adapter snapshots; it does not authenticate transport or local
 * user gestures itself. Neither native messages nor page scripts may call
 * present() or approve() in the shipped extension. No browser content is read.
 */
export class BrowserConsentController {
  private presentation: Presentation | undefined;
  private lastNow = -1;

  constructor(
    private readonly session: BrowserReadSession,
    private readonly now: () => number = () => performance.now(),
  ) {}

  private time(): number | undefined {
    const now = this.now();
    if (!Number.isFinite(now) || now < 0 || now < this.lastNow) {
      this.stop();
      return undefined;
    }
    this.lastNow = now;
    return now;
  }

  /** Prepare a fresh local selection, never grant automatically. */
  present(candidate: ConsentCandidate): ConsentOffer | undefined {
    this.stop();
    const now = this.time();
    if (now === undefined || !validCandidate(candidate)) return undefined;
    const offer: ConsentOffer = Object.freeze({
      origin: new URL(candidate.document.url).origin,
      connectionLabel: candidate.connectionLabel,
      durations: DURATIONS,
    });
    this.presentation = {
      candidate: {
        document: { ...candidate.document },
        policy: { ...candidate.policy, allowedOrigins: [...candidate.policy.allowedOrigins] },
        connectionLabel: candidate.connectionLabel,
      },
      offer,
      deadline: now + OFFER_TTL_MS,
      sharing: false,
    };
    return offer;
  }

  /** Called only from a real local UI approval, after a fresh adapter snapshot. */
  approve(offer: ConsentOffer, minutes: number, current: ConsentCandidate | undefined): boolean {
    const status = this.status(current);
    if (
      status.kind !== "ready" ||
      status.offer !== offer ||
      !DURATIONS.includes(minutes as (typeof DURATIONS)[number]) ||
      !current
    )
      return false;
    const now = this.time();
    const active = this.presentation;
    if (now === undefined || !active || now >= active.deadline) {
      this.stop();
      return false;
    }
    const ttlMs = minutes * 60_000;
    if (
      !this.session.share({
        connectionId: current.policy.connectionId,
        grantRevision: current.policy.grantRevision,
        policyVersion: current.policy.policyVersion,
        transportId: current.policy.transportId,
        document: current.document,
        ttlMs,
      })
    ) {
      this.stop();
      return false;
    }
    active.sharing = true;
    active.deadline = now + ttlMs;
    return true;
  }

  /** The UI must use the current trusted adapter snapshot on each refresh. */
  status(current: ConsentCandidate | undefined): ConsentStatus {
    const now = this.time();
    const active = this.presentation;
    if (
      now === undefined ||
      !active ||
      !current ||
      now >= active.deadline ||
      !validCandidate(current) ||
      !sameCandidate(active.candidate, current)
    ) {
      this.stop();
      return { kind: "unavailable" };
    }
    if (!active.sharing) return { kind: "ready", offer: active.offer };
    if (!this.session.authorize("tabs.list", current.document, current.policy)) {
      this.stop();
      return { kind: "unavailable" };
    }
    return { kind: "sharing", offer: active.offer, remainingMs: active.deadline - now };
  }

  /** Stop, navigation, disconnect or policy change requires a new selection. */
  stop(): void {
    this.presentation = undefined;
    this.session.stop();
  }
}
