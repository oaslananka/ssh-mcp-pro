/**
 * One-shot, locally rendered page summary for explicit experimental user
 * invocation. No network, storage, native host or remote client entrypoint.
 *
 * All helpers are nested to keep the injected MV3 function self-contained.
 */
export function extractLocalPageSummary() {
  function permittedLocation(location) {
    return (
      location.protocol === "https:" ||
      (location.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname))
    );
  }

  function containsSensitiveFields(document) {
    const selectors = [
      'input[type="password"]',
      'input[autocomplete="one-time-code"]',
      'input[autocomplete="current-password"]',
      'input[autocomplete="new-password"]',
      'input[autocomplete^="cc-"]',
      'input[name*="token" i]',
      'input[name*="secret" i]',
      'input[name*="otp" i]',
      'input[name*="card" i]',
      "[data-sensitive]",
      "[data-private]",
    ].join(",");
    return Boolean(document.querySelector(selectors));
  }

  function eligibleText(element) {
    const protectedAncestor =
      'form, input, textarea, select, button, [contenteditable], [data-sensitive], [data-private], [hidden], [aria-hidden="true"]';
    const protectedDescendant =
      'input, textarea, select, button, [contenteditable], [data-sensitive], [data-private], [hidden], [aria-hidden="true"]';
    if (
      element.closest(protectedAncestor) ||
      element.querySelector?.(protectedDescendant) ||
      element.getClientRects().length === 0
    )
      return undefined;

    const value = String(element.innerText ?? "")
      .replace(/\s+/gu, " ")
      .trim();
    const suspicious =
      /(?:password|one[- ]time|otp|secret|token|cvv|security code|credit card|card number|verification code)/iu;
    if (!value || suspicious.test(value) || /\b\d{12,19}\b/u.test(value)) return undefined;
    return value;
  }

  function collectRenderedText(document) {
    const entries = [];
    let length = 0;
    let inspected = 0;
    let truncated = false;
    const candidates = document.querySelectorAll(
      "main h1, main h2, main h3, main p, article h1, article h2, article h3, article p",
    );
    for (const element of candidates) {
      if (++inspected > 128) {
        truncated = true;
        break;
      }
      const value = eligibleText(element);
      if (!value) continue;
      if (entries.length >= 12 || length + value.length > 2200) {
        truncated = true;
        break;
      }
      entries.push(value.slice(0, 280));
      length += Math.min(value.length, 280);
      if (value.length > 280) truncated = true;
    }
    return { entries, truncated };
  }

  try {
    const current = globalThis.location;
    const document = globalThis.document;
    if (!current || !document) return { ok: false, reason: "UNAVAILABLE" };
    if (!permittedLocation(current)) return { ok: false, reason: "UNSUPPORTED_ORIGIN" };
    // Credential, OTP, or payment inputs disable the entire local read.
    if (containsSensitiveFields(document)) return { ok: false, reason: "SENSITIVE_PAGE" };
    const { entries, truncated } = collectRenderedText(document);
    return {
      ok: true,
      origin: current.origin,
      title: String(document.title || "").slice(0, 160),
      entries,
      truncated,
    };
  } catch {
    return { ok: false, reason: "UNAVAILABLE" };
  }
}
