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

  const hasSensitiveHint = (node) => {
    const tag = node.tagName.toLowerCase();
    const type = (node.getAttribute("type") || "text").toLowerCase();
    if (tag === "input" && (type === "password" || type === "hidden")) return true;
    const meta = [
      node.getAttribute("autocomplete") || "",
      node.getAttribute("name") || "",
      node.getAttribute("id") || "",
      node.getAttribute("aria-label") || "",
    ]
      .join(" ")
      .toLowerCase();
    return SENSITIVE_TERMS.some((term) => meta.includes(term));
  };

  const isVisible = (node) => {
    const style = globalThis.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.opacity !== "0" &&
      rect.width > 0 &&
      rect.height > 0
    );
  };

  document.documentElement.dataset.sshMcpDocToken = String(documentToken);

  const selector =
    "a[href], button, input, textarea, select, [role='button'], [role='link'], [role='tab'], [role='menuitem']";
  const nodes = Array.from(document.querySelectorAll(selector));
  const elements = [];
  let sensitiveCount = 0;

  for (const node of nodes) {
    if (!(node instanceof HTMLElement)) continue;
    if (hasSensitiveHint(node)) {
      sensitiveCount++;
      continue;
    }
    if (!isVisible(node) || elements.length >= maxRefs) continue;
    const ref = `e${elements.length + 1}`;
    node.dataset.sshMcpRef = ref;
    node.dataset.sshMcpDocToken = String(documentToken);
    const label = (
      node.getAttribute("aria-label") ||
      node.innerText ||
      node.getAttribute("placeholder") ||
      node.getAttribute("title") ||
      node.getAttribute("name") ||
      ""
    )
      .replaceAll(/\s+/gu, " ")
      .trim()
      .slice(0, 120);
    elements.push({
      ref,
      tag: node.tagName.toLowerCase(),
      role: node.getAttribute("role") || undefined,
      type: node.getAttribute("type") || undefined,
      label,
      disabled: Boolean("disabled" in node && node.disabled),
    });
  }

  const rawText = (document.body?.innerText || "").replaceAll(/\s+/gu, " ").trim();
  return {
    title: String(document.title || "").slice(0, 200),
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
    if (style.display === "none" || style.visibility === "hidden" || rect.width <= 0 || rect.height <= 0) {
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

export function inspectOrClickElement(ref, documentToken, performClick) {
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
  if (document.documentElement.dataset.sshMcpDocToken !== String(documentToken)) {
    return { ok: false, code: "STALE_REF", message: "Page changed; read the page again before clicking" };
  }
  const target = Array.from(document.querySelectorAll("[data-ssh-mcp-ref]")).find(
    (el) =>
      el instanceof HTMLElement &&
      el.dataset.sshMcpRef === String(ref) &&
      el.dataset.sshMcpDocToken === String(documentToken),
  );
  if (!(target instanceof HTMLElement)) {
    return { ok: false, code: "STALE_REF", message: `Element ${ref} is stale or no longer present` };
  }
  const text = (
    target.getAttribute("aria-label") ||
    target.innerText ||
    target.getAttribute("value") ||
    target.getAttribute("title") ||
    ""
  )
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 120);
  const tag = target.tagName.toLowerCase();
  const type = (target.getAttribute("type") || "").toLowerCase();
  const words = text.toLowerCase().split(/[^a-z0-9]+/u);
  const isConsequential =
    type === "submit" ||
    (tag === "button" && target.closest("form") !== null && type !== "button") ||
    words.some((word) => CONSEQUENTIAL_WORDS.has(word));

  if (isConsequential && !performClick) {
    const descriptor = text ? ` "${text}"` : ` (${ref})`;
    return { ok: true, requiresConfirmation: true, summary: `Click ${tag}${descriptor}` };
  }
  target.scrollIntoView({ block: "center", inline: "nearest" });
  target.focus();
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
  if (document.documentElement.dataset.sshMcpDocToken !== String(documentToken)) {
    return { ok: false, code: "STALE_REF", message: "Page changed; read the page again before typing" };
  }
  const target = Array.from(document.querySelectorAll("[data-ssh-mcp-ref]")).find(
    (el) =>
      el instanceof HTMLElement &&
      el.dataset.sshMcpRef === String(ref) &&
      el.dataset.sshMcpDocToken === String(documentToken),
  );
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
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
  const value = String(text).slice(0, 2000);
  target.focus();
  target.value = value;
  target.dispatchEvent(new Event("input", { bubbles: true }));
  target.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, typedLength: value.length, ref };
}

export function pressAllowedKeys(documentToken, keys) {
  const ALLOWED = new Set([
    "Enter",
    "Tab",
    "Escape",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "PageUp",
    "PageDown",
    "Home",
    "End",
    "Backspace",
    "Space",
  ]);
  if (document.documentElement.dataset.sshMcpDocToken !== String(documentToken)) {
    return { ok: false, code: "STALE_REF", message: "Page changed; read the page again" };
  }
  const list = Array.isArray(keys) ? keys.slice(0, 16) : [keys];
  const target = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
  const pressed = [];
  for (const raw of list) {
    const key = String(raw);
    if (!ALLOWED.has(key)) {
      return { ok: false, code: "POLICY_DENIED", message: `Key "${key}" is not allowed` };
    }
    const domKey = key === "Space" ? " " : key;
    target.dispatchEvent(new KeyboardEvent("keydown", { key: domKey, bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent("keyup", { key: domKey, bubbles: true, cancelable: true }));
    pressed.push(key);
  }
  return { ok: true, keys: pressed };
}

export function scrollPageBounded(documentToken, dx, dy) {
  if (document.documentElement.dataset.sshMcpDocToken !== String(documentToken)) {
    return { ok: false, code: "STALE_REF", message: "Page changed; read the page again" };
  }
  const clampedX = Math.max(-2000, Math.min(2000, Number(dx) || 0));
  const clampedY = Math.max(-2000, Math.min(2000, Number(dy) || 0));
  globalThis.scrollBy({ left: clampedX, top: clampedY, behavior: "instant" });
  return { ok: true, scrollX: Math.round(globalThis.scrollX), scrollY: Math.round(globalThis.scrollY) };
}
