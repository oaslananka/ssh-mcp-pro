import { BROWSER_PROTOCOL_VERSION, type BrowserRequestMessage } from "./browser-protocol.js";
import type {
  BrowserReadPolicy,
  BrowserReadSession,
  ReadTicket,
  SharedBrowserDocument,
} from "./browser-read-session.js";

type BaseRequest = { type: "request"; protocol: typeof BROWSER_PROTOCOL_VERSION; id: string };
export type BrowserReadRequest = BrowserRequestMessage;

function jsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function validTabId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647;
}

/**
 * Parse a decoded JSON request, never an authority assertion. The authenticated
 * transport must supply connection identity and verified policy separately.
 * This initial contract deliberately excludes all screenshots and input.
 */
export function parseBrowserReadRequest(value: unknown): BrowserReadRequest | undefined {
  if (
    !jsonObject(value) ||
    !exactKeys(value, ["type", "protocol", "id", "op", "args"]) ||
    value.type !== "request" ||
    value.protocol !== BROWSER_PROTOCOL_VERSION ||
    typeof value.id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(value.id) ||
    !jsonObject(value.args)
  )
    return undefined;
  const base: BaseRequest = { type: "request", protocol: BROWSER_PROTOCOL_VERSION, id: value.id };
  if (value.op === "tabs.list" && exactKeys(value.args, [])) {
    return { ...base, op: "tabs.list", args: {} };
  }
  if (value.op !== "page.read" || !exactKeys(value.args, ["tab_id"])) return undefined;
  const tabId = value.args.tab_id;
  if (!validTabId(tabId)) {
    return undefined;
  }
  return { ...base, op: "page.read", args: { tab_id: tabId } };
}

/**
 * Compose input validation with local read authorization. The selected
 * document and policy must originate from trusted adapters; callers must
 * revalidate the returned ticket before returning data. This function does
 * not authenticate a transport, read page contents, or grant a session.
 */
export function authorizeReadRequest(
  value: unknown,
  session: BrowserReadSession,
  document: SharedBrowserDocument,
  policy: BrowserReadPolicy,
): { request: BrowserReadRequest; ticket: ReadTicket } | undefined {
  const request = parseBrowserReadRequest(value);
  if (!request || (request.op === "page.read" && request.args.tab_id !== document.tabId)) {
    return undefined;
  }
  const ticket = session.authorize(request.op, document, policy);
  return ticket ? { request, ticket } : undefined;
}
