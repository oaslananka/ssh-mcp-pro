/**
 * Pure browser-side sharing session controller shared by the MV3 background
 * worker and unit tests. Enforces explicit tab/origin/document scoping,
 * pause/resume, TTL expiry, instant stop, and local consequential approval.
 */

export const MAX_DURATION_MS = 30 * 60 * 1000;
export const APPROVAL_TIMEOUT_MS = 30 * 1000;

const CONTROL_OPS = new Set([
  "tab.activate",
  "tab.navigate",
  "page.click",
  "page.type",
  "page.keys",
  "page.scroll",
]);

const RESTRICTED_HOSTS = new Set([
  "chromewebstore.google.com",
  "chrome.google.com",
  "addons.mozilla.org",
  "microsoftedge.microsoft.com",
]);

export function canonicalOrigin(rawUrl) {
  if (typeof rawUrl !== "string") return undefined;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  if (!parsed.hostname || RESTRICTED_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
  return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
}

export function originMatchesAllowlist(rawUrl, allowlist) {
  const origin = canonicalOrigin(rawUrl);
  if (!origin || !Array.isArray(allowlist) || allowlist.length === 0) return false;
  const parsed = new URL(origin);
  return allowlist.some((entry) => {
    if (typeof entry !== "string" || !entry.trim()) return false;
    const raw = entry.trim().toLowerCase().replace(/\/$/u, "");
    if (raw.includes("*") || raw.includes("?") || raw.includes("#")) return false;
    if (raw.startsWith("http://") || raw.startsWith("https://")) {
      return canonicalOrigin(raw) === origin;
    }
    const candidate = canonicalOrigin(`${parsed.protocol}//${raw}`);
    return candidate === origin;
  });
}

function makeToken(prefix) {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export class ExtensionSessionController {
  session = null;
  pendingApproval = null;

  constructor(nowFn = () => Date.now()) {
    this.now = nowFn;
  }

  getState() {
    this.expireIfNeeded();
    return {
      active: this.session !== null,
      paused: this.session ? this.session.paused : true,
      session: this.session
        ? {
            tabId: this.session.tabId,
            title: this.session.title,
            origin: this.session.origin,
            mode: this.session.mode,
            paused: this.session.paused,
            expiresAt: this.session.expiresAt,
            remainingMs: Math.max(0, this.session.expiresAt - this.now()),
            documentToken: this.session.documentToken,
          }
        : null,
      pendingApproval: this.pendingApproval
        ? {
            id: this.pendingApproval.id,
            op: this.pendingApproval.op,
            summary: this.pendingApproval.summary,
            origin: this.pendingApproval.origin,
            expiresAt: this.pendingApproval.expiresAt,
          }
        : null,
    };
  }

  startShare({ tabId, url, title, mode = "read", durationMs = 15 * 60 * 1000 }) {
    const origin = canonicalOrigin(url);
    if (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId < 0 || !origin) {
      throw new Error("Only normal http/https tabs can be shared");
    }
    const boundedDuration = Math.max(
      60_000,
      Math.min(Number(durationMs) || 900_000, MAX_DURATION_MS),
    );
    const safeMode = mode === "control" ? "control" : "read";
    this.clearPendingApproval("Session replaced");
    this.session = {
      tabId,
      origin,
      title: typeof title === "string" ? title.slice(0, 160) : origin,
      mode: safeMode,
      paused: false,
      expiresAt: this.now() + boundedDuration,
      documentToken: makeToken("doc"),
      boundConnectionId: null,
      boundGrantRevision: null,
    };
    return this.getState();
  }

  pause() {
    if (!this.session) return this.getState();
    this.session.paused = true;
    this.rotateDocumentToken();
    this.clearPendingApproval("Sharing paused locally");
    return this.getState();
  }

  resume() {
    this.expireIfNeeded();
    if (!this.session) return this.getState();
    this.session.paused = false;
    return this.getState();
  }

  stop(reason = "Sharing stopped locally") {
    this.session = null;
    this.clearPendingApproval(reason);
    return this.getState();
  }

  handleTabUpdated(tabId, newUrl, newTitle) {
    if (!this.session || this.session.tabId !== tabId) return false;
    if (typeof newTitle === "string" && newTitle.length > 0) {
      this.session.title = newTitle.slice(0, 160);
    }
    if (typeof newUrl === "string") {
      const nextOrigin = canonicalOrigin(newUrl);
      if (!nextOrigin || nextOrigin !== this.session.origin) {
        this.stop("Shared tab navigated to a different origin");
        return true;
      }
      // Same-origin navigation still invalidates prior element references.
      this.session.documentToken = makeToken("doc");
      this.clearPendingApproval("Tab navigated");
      return true;
    }
    return false;
  }

  handleTabRemoved(tabId) {
    if (this.session?.tabId === tabId) {
      this.stop("Shared tab closed");
      return true;
    }
    return false;
  }

  rotateDocumentToken() {
    if (this.session) {
      this.session.documentToken = makeToken("doc");
    }
  }

  expireIfNeeded() {
    if (this.session && this.now() >= this.session.expiresAt) {
      this.session = null;
      this.clearPendingApproval("Sharing session expired");
    }
    if (this.pendingApproval && this.now() >= this.pendingApproval.expiresAt) {
      this.clearPendingApproval("Local approval timed out");
    }
  }

  verifyConnectionBinding(authority) {
    if (!authority || typeof authority.connection_id !== "string" || !authority.connection_id) {
      return { ok: false, code: "POLICY_DENIED", message: "Missing AI connection authority" };
    }
    const revision = authority.grant_revision ?? 0;
    if (this.session.boundConnectionId === null) {
      return { ok: true };
    }
    if (
      this.session.boundConnectionId !== authority.connection_id ||
      this.session.boundGrantRevision !== revision
    ) {
      this.stop("AI authorization changed");
      return {
        ok: false,
        code: "POLICY_DENIED",
        message: "AI authorization changed; share the tab again",
      };
    }
    return { ok: true };
  }

  verifyTargetAndOrigin(op, authority, requestedTabId, currentTabUrl) {
    if (op === "tabs.list") {
      return originMatchesAllowlist(this.session.origin, authority.allowed_origins)
        ? { ok: true }
        : {
            ok: false,
            code: "POLICY_DENIED",
            message: `Origin ${this.session.origin} is not in the device's allowed browser sites`,
          };
    }
    if (requestedTabId !== undefined && requestedTabId !== this.session.tabId) {
      return {
        ok: false,
        code: "POLICY_DENIED",
        message: "Requested tab is not the locally shared tab",
      };
    }
    const liveOrigin = canonicalOrigin(currentTabUrl);
    if (!liveOrigin || liveOrigin !== this.session.origin) {
      this.stop("Shared tab origin no longer matches");
      return {
        ok: false,
        code: "POLICY_DENIED",
        message: "Shared tab origin changed; sharing stopped",
      };
    }
    if (!originMatchesAllowlist(liveOrigin, authority.allowed_origins)) {
      return {
        ok: false,
        code: "POLICY_DENIED",
        message: `Origin ${liveOrigin} is not in the device's allowed browser sites`,
      };
    }
    return { ok: true };
  }

  authorize(op, authority, requestedTabId, currentTabUrl) {
    this.expireIfNeeded();
    if (!this.session) {
      return { ok: false, code: "POLICY_DENIED", message: "No tab is currently shared locally" };
    }
    if (this.session.paused) {
      return { ok: false, code: "POLICY_DENIED", message: "Browser sharing is paused locally" };
    }
    const binding = this.verifyConnectionBinding(authority);
    if (!binding.ok) return binding;

    const needsControl = CONTROL_OPS.has(op);
    if (needsControl && (this.session.mode !== "control" || authority.can_control !== true)) {
      return {
        ok: false,
        code: "CAPABILITY_DENIED",
        message:
          "Control actions require both device browser control policy and local Control sharing",
      };
    }
    if (!needsControl && authority.can_read !== true) {
      return {
        ok: false,
        code: "CAPABILITY_DENIED",
        message: "Device policy does not allow browser reading",
      };
    }
    const originCheck = this.verifyTargetAndOrigin(op, authority, requestedTabId, currentTabUrl);
    if (!originCheck.ok) return originCheck;
    // An unauthorized request must not reserve a previously unbound session.
    if (this.session.boundConnectionId === null) {
      this.session.boundConnectionId = authority.connection_id;
      this.session.boundGrantRevision = authority.grant_revision ?? 0;
    }
    return { ok: true, session: this.session };
  }

  requestApproval({ op, summary, origin, timeoutMs = APPROVAL_TIMEOUT_MS }) {
    this.expireIfNeeded();
    if (!this.session || this.session.paused) {
      return Promise.resolve({ approved: false, reason: "Sharing is not active" });
    }
    if (this.pendingApproval) {
      return Promise.resolve({
        approved: false,
        reason: "Another action is awaiting local approval",
      });
    }
    const id = makeToken("apr");
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingApproval?.id === id) {
          this.pendingApproval = null;
          resolve({ approved: false, reason: "Local approval timed out" });
        }
      }, timeoutMs);
      this.pendingApproval = {
        id,
        op,
        summary: String(summary).slice(0, 180),
        origin,
        expiresAt: this.now() + timeoutMs,
        timer,
        resolve,
      };
    });
  }

  decideApproval(id, approved) {
    this.expireIfNeeded();
    if (!this.pendingApproval || this.pendingApproval.id !== id) return false;
    const item = this.pendingApproval;
    this.pendingApproval = null;
    clearTimeout(item.timer);
    item.resolve({
      approved: Boolean(approved),
      reason: approved ? "Approved locally" : "Denied by user",
    });
    return true;
  }

  clearPendingApproval(reason) {
    if (!this.pendingApproval) return;
    const item = this.pendingApproval;
    this.pendingApproval = null;
    clearTimeout(item.timer);
    item.resolve({ approved: false, reason });
  }
}
