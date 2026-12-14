/**
 * One-shot, locally rendered page summary for explicit experimental user
 * invocation. No network, storage, native host or remote client entrypoint.
 *
 * The function is self-contained so MV3 scripting.executeScript can serialize
 * it into the isolated world of the approved active tab.
 */
export function extractLocalPageSummary() {
  try {
    const current = globalThis.location;
    const document = globalThis.document;
    if (!document || !current) return { ok: false, reason: "UNAVAILABLE" };

    const validHttp =
      current.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(current.hostname);
    if (!validHttp && current.protocol !== "https:") {
      return { ok: false, reason: "UNSUPPORTED_ORIGIN" };
    }

    // Refuse the entire document if any credential, OTP or payment input is
    // present; do not attempt to reconstruct potentially sensitive layouts.
    const sensitiveSelector = [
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
    if (document.querySelector(sensitiveSelector)) {
      return { ok: false, reason: "SENSITIVE_PAGE" };
    }

    const entries = [];
    const maxEntries = 12;
    let length = 0;
    let truncated = false;
    // No form/control/hidden content, links, cookies, storage, HTML or script
    // bodies are collected. Only bounded rendered text from named elements.
    const candidates = document.querySelectorAll(
      "main h1, main h2, main h3, main p, article h1, article h2, article h3, article p",
    );
    let inspected = 0;
    for (const element of candidates) {
      if (++inspected > 128) {
        truncated = true;
        break;
      }
      if (
        element.closest(
          'form, input, textarea, select, button, [contenteditable], [data-sensitive], [data-private], [hidden], [aria-hidden="true"]',
        ) ||
        element.querySelector?.(
          'input, textarea, select, button, [contenteditable], [data-sensitive], [data-private], [hidden], [aria-hidden="true"]',
        ) ||
        element.getClientRects().length === 0
      )
        continue;
      const value = String(element.innerText ?? "")
        .replace(/\s+/gu, " ")
        .trim();
      if (
        !value ||
        /(?:password|one[- ]time|otp|secret|token|cvv|security code|credit card|card number|verification code)/iu.test(
          value,
        ) ||
        /\b\d{12,19}\b/u.test(value)
      )
        continue;
      if (entries.length >= maxEntries || length + value.length > 2200) {
        truncated = true;
        break;
      }
      entries.push(value.slice(0, 280));
      length += Math.min(value.length, 280);
      if (value.length > 280) truncated = true;
    }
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
