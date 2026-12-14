/**
 * Self-contained isolated-world helpers injected on demand via MV3
 * chrome.scripting.executeScript({ func, args }).
 *
 * Every exported function MUST be self-contained because executeScript
 * serializes only the target function body.
 */

export function extractPageSnapshot(documentToken, maxChars = 16_000, maxRefs = 64) {
  const SENSITIVE_AUTOCOMPLETE = /password|one-time-code|cc-number|cc-csc|cc-exp|webauthn/iu;
  const SENSITIVE_NAME = /passw|pwd|secret|token|otp|totp|cvv|cvc|card.?num|ssn/iu;

  const isSensitiveElement = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "password" || type === "hidden") return true;
    }
    const ac = el.getAttribute("autocomplete") || "";
    const name = `${el.getAttribute("name") || ""} ${el.getAttribute("id") || ""} ${el.getAttribute("aria-label") || ""}`;
    return SENSITIVE_AUTOCOMPLETE.test(ac) || SENSITIVE_NAME.test(name);
  };

  const isVisible = (el) => {
    const style = globalThis.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  document.documentElement.dataset.sshMcpDocToken = String(documentToken);

  const interactiveSelector =
    "a[href], button, input, textarea, select, [role='button'], [role='link'], [role='tab'], [role='menuitem']";
  const nodes = Array.from(document.querySelectorAll(interactiveSelector));
  const elements = [];
  let sensitiveCount = 0;

  for (const el of nodes) {
    if (!(el instanceof HTMLElement)) continue;
    if (isSensitiveElement(el)) {
      sensitiveCount++;
      continue;
    }
    if (!isVisible(el)) continue;
    if (elements.length >= maxRefs) break;
    const ref = `e${elements.length + 1}`;
    el.dataset.sshMcpRef = ref;
    el.dataset.sshMcpDocToken = String(documentToken);
    const label = (
      el.getAttribute("aria-label") ||
      el.innerText ||
      el.getAttribute("placeholder") ||
      el.getAttribute("title") ||
      el.getAttribute("name") ||
      ""
    )
      .replaceAll(/\s+/gu, " ")
      .trim()
      .slice(0, 120);
    elements.push({
      ref,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute("role") || undefined,
      type: el.getAttribute("type") || undefined,
      label,
      disabled: Boolean("disabled" in el && el.disabled),
    });
  }

  const rawText = (document.body?.innerText || "").replaceAll(/\s+/gu, " ").trim();
  const text = rawText.slice(0, maxChars);

  return {
    title: String(document.title || "").slice(0, 200),
    url: globalThis.location.href,
    origin: globalThis.location.origin,
    documentToken: String(documentToken),
    text,
    truncated: rawText.length > maxChars,
    sensitiveFieldsHidden: sensitiveCount,
    elements,
  };
}

export function detectSensitivePageState() {
  const SENSITIVE_AUTOCOMPLETE = /password|one-time-code|cc-number|cc-csc|cc-exp|webauthn/iu;
  const SENSITIVE_NAME = /passw|pwd|secret|otp|totp|cvv|cvc|card.?num|credit.?card/iu;
  const inputs = Array.from(document.querySelectorAll("input, textarea"));
  let sensitiveVisible = false;
  for (const el of inputs) {
    if (!(el instanceof HTMLElement)) continue;
    const style = globalThis.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const type = (el.getAttribute("type") || "").toLowerCase();
    const ac = el.getAttribute("autocomplete") || "";
    const meta = `${el.getAttribute("name") || ""} ${el.getAttribute("id") || ""} ${el.getAttribute("aria-label") || ""}`;
    if (type === "password" || SENSITIVE_AUTOCOMPLETE.test(ac) || SENSITIVE_NAME.test(meta)) {
      sensitiveVisible = true;
      break;
    }
  }
  return { sensitiveVisible };
}

export function inspectOrClickElement(ref, documentToken, performClick) {
  if (document.documentElement.dataset.sshMcpDocToken !== String(documentToken)) {
    return { ok: false, code: "STALE_REF", message: "Page changed; read the page again before clicking" };
  }
  const target = Array.from(document.querySelectorAll("[data-ssh-mcp-ref]")).find(
    (el) =>
      el instanceof HTMLElement &&
      el.dataset.sshMcpRef === String(ref) &&
      el.dataset.sshMcpDocToken === String(documentToken),
  );
  if (!target || !(target instanceof HTMLElement)) {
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
  const consequentialPattern =
    /\b(submit|pay|purchase|checkout|buy|order|delete|remove|destroy|transfer|send|confirm|approve|authorize|grant|revoke|sign.?out|log.?out|reset|save|apply|publish|deploy)\b/iu;
  const isConsequential =
    type === "submit" ||
    (tag === "button" && target.closest("form") !== null && type !== "button") ||
    consequentialPattern.test(text);

  if (isConsequential && !performClick) {
    return {
      ok: true,
      requiresConfirmation: true,
      summary: `Click ${tag}${text ? ` "${text}"` : ` (${ref})`}`,
    };
  }
  target.scrollIntoView({ block: "center", inline: "nearest" });
  target.focus();
  target.click();
  return { ok: true, requiresConfirmation: false, clicked: ref, label: text };
}

export function typeIntoElement(ref, documentToken, text) {
  const SENSITIVE_AUTOCOMPLETE = /password|one-time-code|cc-number|cc-csc|cc-exp|webauthn/iu;
  const SENSITIVE_NAME = /passw|pwd|secret|token|otp|totp|cvv|cvc|card.?num|ssn/iu;

  if (document.documentElement.dataset.sshMcpDocToken !== String(documentToken)) {
    return { ok: false, code: "STALE_REF", message: "Page changed; read the page again before typing" };
  }
  const target = Array.from(document.querySelectorAll("[data-ssh-mcp-ref]")).find(
    (el) =>
      el instanceof HTMLElement &&
      el.dataset.sshMcpRef === String(ref) &&
      el.dataset.sshMcpDocToken === String(documentToken),
  );
  if (!target || !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
    return { ok: false, code: "STALE_REF", message: `Input ${ref} is stale or not editable` };
  }
  const type = (target.getAttribute("type") || "text").toLowerCase();
  const ac = target.getAttribute("autocomplete") || "";
  const meta = `${target.getAttribute("name") || ""} ${target.getAttribute("id") || ""} ${target.getAttribute("aria-label") || ""}`;
  if (
    type === "password" ||
    type === "hidden" ||
    type === "file" ||
    SENSITIVE_AUTOCOMPLETE.test(ac) ||
    SENSITIVE_NAME.test(meta)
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
