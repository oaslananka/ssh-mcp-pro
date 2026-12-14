import { extractLocalPageSummary } from "./local-read-extract.js";

const api = globalThis.browser ?? globalThis.chrome;
const button = document.querySelector("#read");
const status = document.querySelector("#status");
let inFlight = false;

function eligibleTab(tab) {
  if (
    !tab ||
    !Number.isSafeInteger(tab.id) ||
    tab.id < 0 ||
    tab.active !== true ||
    tab.incognito !== false ||
    typeof tab.url !== "string" ||
    tab.url.length > 8192
  )
    return false;
  try {
    const url = new URL(tab.url);
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    );
  } catch {
    return false;
  }
}

function validSummary(value, origin) {
  return Boolean(
    value?.ok === true &&
    value.origin === origin &&
    typeof value.title === "string" &&
    value.title.length <= 160 &&
    typeof value.truncated === "boolean" &&
    Array.isArray(value.entries) &&
    value.entries.length <= 12 &&
    value.entries.every((text) => typeof text === "string" && text.length <= 280),
  );
}

async function readActiveTab() {
  if (inFlight) return;
  inFlight = true;
  button.disabled = true;
  status.textContent = "Checking the selected tab…";
  try {
    const candidates = await api.tabs.query({ active: true, currentWindow: true });
    if (!Array.isArray(candidates) || candidates.length !== 1 || !eligibleTab(candidates[0]))
      throw new Error("Selection not eligible");
    const original = candidates[0];
    const before = await api.tabs.get(original.id);
    if (!eligibleTab(before) || before.url !== original.url) {
      throw new Error("Selected tab changed");
    }
    const results = await api.scripting.executeScript({
      target: { tabId: original.id, allFrames: false },
      func: extractLocalPageSummary,
    });
    const after = await api.tabs.get(original.id);
    if (!eligibleTab(after) || after.url !== before.url) {
      throw new Error("Page navigation invalidated the local read");
    }
    const origin = new URL(before.url).origin;
    if (
      !Array.isArray(results) ||
      results.length !== 1 ||
      results[0]?.frameId !== 0 ||
      !validSummary(results[0].result, origin)
    ) {
      throw new Error("Browser denied or refused the page");
    }
    const snapshot = results[0].result;
    status.textContent = [
      "Local preview only — nothing shared.",
      "Site: " + snapshot.origin,
      "Title: " + snapshot.title,
      ...snapshot.entries,
      ...(snapshot.truncated ? ["(Preview shortened)"] : []),
    ].join("\n");
  } catch {
    // Never disclose a browser error, URL query string or page data in errors.
    status.textContent =
      "No local page preview. Open the extension from its toolbar icon on an eligible tab, or choose a different page.";
  } finally {
    button.disabled = false;
    inFlight = false;
  }
}

button.addEventListener("click", (event) => {
  if (event.isTrusted && !inFlight) void readActiveTab();
});
