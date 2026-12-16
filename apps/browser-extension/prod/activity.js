/** Ephemeral, bounded local activity. No URL, tab ID, connection ID,
 * input text, selectors, result or native error details are retained. */
const OPERATIONS = new Set([
  "tabs.list",
  "tab.activate",
  "page.read",
  "tab.screenshot",
  "tab.navigate",
  "page.click",
  "page.type",
  "page.keys",
  "page.scroll",
]);

export function createActivityLog() {
  const entries = [];
  return {
    record(operation, outcome) {
      if (!OPERATIONS.has(operation) || !["completed", "blocked"].includes(outcome)) return;
      entries.unshift({ time: Date.now(), operation, outcome });
      if (entries.length > 20) entries.pop();
    },
    list() {
      return entries.map((entry) => ({ ...entry }));
    },
    clear() {
      entries.length = 0;
    },
  };
}
