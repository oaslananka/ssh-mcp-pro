import type { IncomingMessage, ServerResponse } from "node:http";
import { POST_LOGIN_CSS } from "./oauth-post-login-consent.js";
import { el, text } from "./web-markup.js";

/** Pages a person can land on while signing in, by who sent them there. */
const WORKSPACE_PATHS = new Set(["/auth/callback/github", "/auth/callback/google"]);
const AI_APP_PATHS = new Set([
  "/oauth/approve",
  "/oauth/callback/github",
  "/oauth/callback/google",
  "/oauth/confirm-devices",
  "/oauth/setup",
]);

/** Wording that marks an account as refused, not a sign-in that ran out. */
const REFUSALS = ["not allowed", "suspended"];

const LINK_CSS =
  "a.submit-btn{text-align:center;text-decoration:none;}.other-way{font-size:13px;margin:16px 0 0;text-align:center;}.other-way a{color:#60a5fa;}";

interface SignInError {
  message: string;
  status: number;
}

function asSignInError(error: unknown): SignInError | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { message, status } = error as Partial<SignInError>;
  return typeof message === "string" && typeof status === "number" && status < 500
    ? { message, status }
    : undefined;
}

/** Both flows share the Google callback; the workspace flow marks its state. */
function isWorkspaceSignIn(req: IncomingMessage, pathname: string): boolean {
  if (WORKSPACE_PATHS.has(pathname)) return true;
  const state = new URL(req.url ?? "/", "http://localhost").searchParams.get("state");
  return state?.startsWith("webauth_") ?? false;
}

function describe(error: SignInError, workspace: boolean): { title: string; detail: string } {
  // Refusals carry a reason the person needs; everything else is a stale link.
  if (REFUSALS.some((refusal) => error.message.includes(refusal))) {
    return { title: "You can't sign in with this account", detail: `${error.message}.` };
  }
  const reason = "It was cancelled, already used, or left open for too long.";
  return workspace
    ? { title: "This sign-in has ended", detail: `${reason} Sign in again to continue.` }
    : {
        title: "This sign-in has ended",
        detail: `${reason} If your AI app does not show SSH MCP Pro as connected, go back to it and connect again.`,
      };
}

/**
 * Answer a failed sign-in step with a page that says what to do next. Returns
 * false for API callers and unrelated paths, whose error stays as it was.
 */
export function renderSignInProblem(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  error: unknown,
): boolean {
  const problem = asSignInError(error);
  if (
    !problem ||
    res.headersSent ||
    !(WORKSPACE_PATHS.has(pathname) || AI_APP_PATHS.has(pathname)) ||
    !(req.headers.accept ?? "").includes("text/html")
  ) {
    return false;
  }
  const workspace = isWorkspaceSignIn(req, pathname);
  const { title, detail } = describe(problem, workspace);
  const action = workspace
    ? el("a", { class: "submit-btn", href: "/dashboard" }, ["Sign in again"])
    : el("p", { class: "other-way" }, [
        el("a", { href: "/dashboard" }, ["Open your SSH MCP Pro workspace"]),
      ]);
  const page = el("html", { lang: "en" }, [
    el("head", {}, [
      el("meta", { charset: "utf-8" }),
      el("title", {}, [text(`${title} · SSH MCP Pro`)]),
      el("meta", { name: "viewport", content: "width=device-width, initial-scale=1" }),
      el("style", {}, [POST_LOGIN_CSS, LINK_CSS]),
    ]),
    el("body", {}, [
      el("main", { class: "card" }, [
        el("h1", {}, [text(title)]),
        el("p", {}, [text(detail)]),
        action,
      ]),
    ]),
  ]);
  res.writeHead(problem.status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end("<!doctype html>" + page);
  return true;
}
