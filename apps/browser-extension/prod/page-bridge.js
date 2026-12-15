/**
 * Self-contained isolated-world helpers injected on demand via MV3
 * chrome.scripting.executeScript({ func, args }).
 *
 * Every exported function MUST be self-contained because executeScript
 * serializes only the target function body.
 */

export function extractPageSnapshot(documentToken, maxChars = 16_000, maxRefs = 64) {
  const SENSITIVE_TERMS = [
    "password",
    "passw",
    "pwd",
    "one-time-code",
    "cc-number",
    "cc-csc",
    "cc-exp",
    "webauthn",
    "secret",
    "token",
    "otp",
    "totp",
    "cvv",
    "cvc",
    "ssn",
  ];
  const LABEL_ATTRS = ["aria-label", "placeholder", "title", "name"];

  const hasSensitiveHint = (node) => {
    const type = (node.getAttribute("type") ?? "text").toLowerCase();
    if (node.tagName === "INPUT" && ["password", "hidden", "file"].includes(type)) return true;
    const meta = ["autocomplete", "name", "id", "aria-label"]
      .map((attr) => node.getAttribute(attr) ?? "")
      .join(" ")
      .toLowerCase();
    return SENSITIVE_TERMS.some((term) => meta.includes(term));
  };

  const isVisible = (node) => {
    const style = globalThis.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return ![
      style.display === "none",
      style.visibility === "hidden",
      style.opacity === "0",
      rect.width <= 0,
      rect.height <= 0,
    ].some(Boolean);
  };

  const readLabel = (node) => {
    const candidates = [
      node.getAttribute("aria-label"),
      node.innerText,
      ...LABEL_ATTRS.map((a) => node.getAttribute(a)),
    ];
    const picked = candidates.find((v) => typeof v === "string" && v.trim().length > 0) ?? "";
    return picked.replaceAll(/\s+/gu, " ").trim().slice(0, 120);
  };

  // Keep reference bindings in the extension world, not page-controlled DOM attributes.
  const nonceBytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(nonceBytes);
  const nonce = Array.from(nonceBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const refs = new Map();
  globalThis.__sshMcpDocumentRefs = { document, token: String(documentToken), refs };

  const selector =
    "a[href], button, input, textarea, select, [role='button'], [role='link'], [role='tab'], [role='menuitem']";
  const elements = [];
  let sensitiveCount = 0;

  for (const node of document.querySelectorAll(selector)) {
    if (!(node instanceof HTMLElement)) continue;
    if (hasSensitiveHint(node)) {
      sensitiveCount++;
      continue;
    }
    if (!isVisible(node) || elements.length >= maxRefs) continue;
    const ref = "e" + (elements.length + 1) + "_" + nonce;
    refs.set(ref, node);
    elements.push({
      ref,
      tag: node.tagName.toLowerCase(),
      role: node.getAttribute("role") ?? undefined,
      type: node.getAttribute("type") ?? undefined,
      label: readLabel(node),
      disabled: Boolean("disabled" in node && node.disabled),
    });
  }

  const rawText = (document.body?.innerText ?? "").replaceAll(/\s+/gu, " ").trim();
  return {
    title: String(document.title ?? "").slice(0, 200),
    url: globalThis.location.href,
    origin: globalThis.location.origin,
    documentToken: String(documentToken),
    text: rawText.slice(0, maxChars),
    truncated: rawText.length > maxChars,
    sensitiveFieldsHidden: sensitiveCount,
    elements,
  };
}

export function detectSensitivePageState() {
  const SENSITIVE_TERMS = [
    "password",
    "passw",
    "pwd",
    "one-time-code",
    "cc-number",
    "cc-csc",
    "cc-exp",
    "webauthn",
    "secret",
    "otp",
    "totp",
    "cvv",
    "cvc",
    "credit",
  ];
  const inputs = Array.from(document.querySelectorAll("input, textarea"));
  let sensitiveVisible = false;
  for (const el of inputs) {
    if (!(el instanceof HTMLElement)) continue;
    const style = globalThis.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      rect.width <= 0 ||
      rect.height <= 0
    ) {
      continue;
    }
    const type = (el.getAttribute("type") || "").toLowerCase();
    const meta = [
      el.getAttribute("autocomplete") || "",
      el.getAttribute("name") || "",
      el.getAttribute("id") || "",
      el.getAttribute("aria-label") || "",
    ]
      .join(" ")
      .toLowerCase();
    if (type === "password" || SENSITIVE_TERMS.some((term) => meta.includes(term))) {
      sensitiveVisible = true;
      break;
    }
  }
  return { sensitiveVisible };
}

export function inspectOrClickElement(
  ref,
  documentToken,
  performClick,
  expectedFingerprint,
  approved = false,
) {
  const SENSITIVE_TERMS = [
    "password",
    "passw",
    "pwd",
    "one-time-code",
    "cc-number",
    "cc-csc",
    "cc-exp",
    "webauthn",
    "secret",
    "token",
    "otp",
    "totp",
    "cvv",
    "cvc",
    "ssn",
  ];
  const CONSEQUENTIAL_WORDS = new Set([
    "submit",
    "pay",
    "purchase",
    "checkout",
    "buy",
    "order",
    "delete",
    "remove",
    "destroy",
    "transfer",
    "send",
    "confirm",
    "approve",
    "authorize",
    "grant",
    "revoke",
    "signout",
    "logout",
    "reset",
    "save",
    "apply",
    "publish",
    "deploy",
  ]);
  const state = globalThis.__sshMcpDocumentRefs;
  if (state?.document !== document || state.token !== String(documentToken)) {
    return {
      ok: false,
      code: "STALE_REF",
      message: "Page changed; read the page again before clicking",
    };
  }
  const target = state.refs.get(String(ref));
  if (
    !(target instanceof HTMLElement) ||
    !target.isConnected ||
    target.ownerDocument !== document
  ) {
    return {
      ok: false,
      code: "STALE_REF",
      message: `Element ${ref} is stale or no longer present`,
    };
  }
  // Keep helpers inside the injected function: executeScript serializes its body.
  function readLabel(element) {
    return (
      element.getAttribute("aria-label") ||
      element.innerText ||
      element.getAttribute("value") ||
      element.getAttribute("title") ||
      ""
    )
      .replaceAll(/\s+/gu, " ")
      .trim()
      .slice(0, 120);
  }
  function needsConfirmation(element, tag, type, label) {
    const words = label.toLowerCase().split(/[^a-z0-9]+/u);
    return (
      type === "submit" ||
      (tag === "button" && element.closest("form") !== null && type !== "button") ||
      words.some((word) => CONSEQUENTIAL_WORDS.has(word))
    );
  }
  function isVisibleAndEnabled(element) {
    const style = globalThis.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return !(
      element.matches(":disabled") ||
      element.closest("[inert], [aria-disabled='true']") ||
      style.display === "none" ||
      style.visibility !== "visible" ||
      style.opacity === "0" ||
      rect.width <= 0 ||
      rect.height <= 0
    );
  }
  // A reference is not authority over a field whose attributes changed since
  // the snapshot or since the confirmation probe. Revalidate before reading
  // its label and again before the click (each invocation runs this guard).
  function isSensitiveTarget(element) {
    const currentType = (element.getAttribute("type") || "text").toLowerCase();
    const metadata = ["autocomplete", "name", "id", "aria-label"]
      .map((attribute) => element.getAttribute(attribute) ?? "")
      .join(" ")
      .toLowerCase();
    return (
      (element.tagName === "INPUT" && ["password", "hidden", "file"].includes(currentType)) ||
      SENSITIVE_TERMS.some((term) => metadata.includes(term))
    );
  }
  if (isSensitiveTarget(target)) {
    return { ok: false, code: "POLICY_DENIED", message: "Refusing to click a sensitive field" };
  }
  const text = readLabel(target);
  const tag = target.tagName.toLowerCase();
  const type = (target.getAttribute("type") || "").toLowerCase();
  const isConsequential = needsConfirmation(target, tag, type, text);
  if (!isVisibleAndEnabled(target)) {
    return { ok: false, code: "POLICY_DENIED", message: "Target is no longer visible and enabled" };
  }
  const form = target.closest("form");
  const fingerprint = JSON.stringify([
    tag,
    text,
    type,
    target.getAttribute("href"),
    target.getAttribute("formaction"),
    form?.action,
    form?.method,
    isConsequential,
  ]);
  if (!performClick) {
    const descriptor = text ? ' "' + text + '"' : " (" + ref + ")";
    return {
      ok: true,
      requiresConfirmation: isConsequential,
      summary: "Click " + tag + descriptor,
      fingerprint,
    };
  }
  if (fingerprint !== expectedFingerprint || (isConsequential && approved !== true)) {
    return {
      ok: false,
      code: "POLICY_DENIED",
      message: "Click target changed or needs approval; read again",
    };
  }
  // Do not invoke focus/scroll handlers between the final check and the click.
  target.click();
  return { ok: true, requiresConfirmation: false, clicked: ref, label: text };
}

export function typeIntoElement(ref, documentToken, text) {
  const SENSITIVE_TERMS = [
    "password",
    "passw",
    "pwd",
    "one-time-code",
    "cc-number",
    "cc-csc",
    "cc-exp",
    "webauthn",
    "secret",
    "token",
    "otp",
    "totp",
    "cvv",
    "cvc",
    "ssn",
  ];
  const state = globalThis.__sshMcpDocumentRefs;
  if (state?.document !== document || state.token !== String(documentToken)) {
    return {
      ok: false,
      code: "STALE_REF",
      message: "Page changed; read the page again before typing",
    };
  }
  const target = state.refs.get(String(ref));
  if (
    !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) ||
    !target.isConnected ||
    target.ownerDocument !== document
  ) {
    return { ok: false, code: "STALE_REF", message: `Input ${ref} is stale or not editable` };
  }
  const type = (target.getAttribute("type") || "text").toLowerCase();
  const meta = [
    target.getAttribute("autocomplete") || "",
    target.getAttribute("name") || "",
    target.getAttribute("id") || "",
    target.getAttribute("aria-label") || "",
  ]
    .join(" ")
    .toLowerCase();
  if (
    type === "password" ||
    type === "hidden" ||
    type === "file" ||
    SENSITIVE_TERMS.some((term) => meta.includes(term))
  ) {
    return { ok: false, code: "POLICY_DENIED", message: "Refusing to type into a sensitive field" };
  }
  const style = globalThis.getComputedStyle(target);
  const rect = target.getBoundingClientRect();
  const editableType =
    target.tagName === "TEXTAREA" ||
    ["text", "search", "email", "url", "tel", "number"].includes(target.type);
  if (
    !editableType ||
    target.readOnly ||
    target.matches(":disabled") ||
    target.closest("[inert], [aria-disabled='true'], [aria-readonly='true']") ||
    style.display === "none" ||
    style.visibility !== "visible" ||
    style.opacity === "0" ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return { ok: false, code: "POLICY_DENIED", message: "Target is not an editable visible field" };
  }
  const value = String(text).slice(0, 2000);
  target.value = value;
  target.dispatchEvent(new Event("input", { bubbles: true }));
  target.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, typedLength: value.length, ref };
}

export function pressAllowedKeys(documentToken, keys) {
  const ALLOWED = new Set([
    "Tab",
    "Escape",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "PageUp",
    "PageDown",
  ]);
  if (
    globalThis.__sshMcpDocumentRefs?.document !== document ||
    globalThis.__sshMcpDocumentRefs.token !== String(documentToken)
  ) {
    return { ok: false, code: "STALE_REF", message: "Page changed; read the page again" };
  }
  const list = Array.isArray(keys) ? keys : [keys];
  if (list.length === 0 || list.length > 16 || list.some((key) => !ALLOWED.has(key))) {
    return {
      ok: false,
      code: "POLICY_DENIED",
      message: "Only approved navigation keys are allowed",
    };
  }
  const target =
    document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
  const pressed = [];
  for (const key of list) {
    const domKey = key;
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: domKey, bubbles: true, cancelable: true }),
    );
    target.dispatchEvent(
      new KeyboardEvent("keyup", { key: domKey, bubbles: true, cancelable: true }),
    );
    pressed.push(key);
  }
  return { ok: true, keys: pressed };
}

export function scrollPageBounded(documentToken, dx, dy) {
  if (
    globalThis.__sshMcpDocumentRefs?.document !== document ||
    globalThis.__sshMcpDocumentRefs.token !== String(documentToken)
  ) {
    return { ok: false, code: "STALE_REF", message: "Page changed; read the page again" };
  }
  const clampedX = Math.max(-2000, Math.min(2000, Number(dx) || 0));
  const clampedY = Math.max(-2000, Math.min(2000, Number(dy) || 0));
  globalThis.scrollBy({ left: clampedX, top: clampedY, behavior: "instant" });
  return {
    ok: true,
    scrollX: Math.round(globalThis.scrollX),
    scrollY: Math.round(globalThis.scrollY),
  };
}
