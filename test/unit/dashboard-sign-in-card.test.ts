import { createContext, runInContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { DASHBOARD_SIGN_IN_SCRIPT } from "../../src/remote/web-dashboard-sign-in-script.js";

const GOOGLE = { provider: "google", label: "<b>one@example.test</b>", main: true };
const GITHUB = { provider: "github", label: "octo", main: false };

function page(signInMethods: unknown[], providers = { google: true, github: true }) {
  const target = { innerHTML: "" };
  const assign = vi.fn();
  const fetchMock = vi.fn();
  const context = createContext({
    AUTH_PROVIDERS: providers,
    currentUser: { provider: "google", signInMethods },
    activeTab: "usage",
    document: { getElementById: () => target },
    window: { location: { assign }, history: { replaceState: vi.fn() } },
    fetch: fetchMock,
    URLSearchParams,
    escapeHtml: (value: unknown) =>
      String(value).replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`),
  });
  runInContext(
    `${DASHBOARD_SIGN_IN_SCRIPT}\nfunction renderUsagePanel() { return renderSignInMethodsCard(); }`,
    context,
  );
  const run = (code: string): unknown => runInContext(code, context);
  const answer = (ok: boolean, body: unknown) =>
    fetchMock.mockResolvedValueOnce({ ok, json: async () => body });
  return { run, target, assign, answer };
}

describe("sign-in methods card", () => {
  test("offers the missing provider and escapes account labels", () => {
    const html = String(page([GOOGLE]).run("renderSignInMethodsCard()"));
    expect(html).toContain("Connect GitHub");
    expect(html).toContain("Main sign-in");
    expect(html).not.toContain("<b>one@");
    expect(html).not.toContain("Disconnect");
  });

  test("stays hidden when the installation has one provider", () => {
    const view = page([GOOGLE], { google: true, github: false });
    expect(view.run("renderSignInMethodsCard()")).toBe("");
    expect(view.run("renderDeviceAccountNote()")).not.toContain("GitHub");
  });

  test("asks for a fresh sign-in, then opens the provider", async () => {
    const view = page([GOOGLE]);
    view.answer(false, { code: "recent_sign_in_required", error: "Sign in again to continue" });
    await view.run("connectSignIn('github')");
    expect(view.target.innerHTML).toContain('href="/auth/login/google?next=account"');
    view.answer(true, { url: "https://github.com/login/oauth/authorize" });
    await view.run("connectSignIn('github')");
    expect(view.assign).toHaveBeenCalledWith("https://github.com/login/oauth/authorize");
  });

  test("disconnects only after a second click", async () => {
    const view = page([GOOGLE, GITHUB]);
    expect(view.run("renderDeviceAccountNote()")).toBe("");
    view.run("askDisconnectSignIn('github')");
    expect(view.target.innerHTML).toContain("Yes, disconnect");
    view.answer(true, { signInMethods: [GOOGLE] });
    await view.run("disconnectSignIn('github')");
    expect(view.target.innerHTML).toContain("GitHub was disconnected.");
    expect(view.target.innerHTML).toContain("Connect GitHub");
  });

  test("shows only known results from the address", () => {
    const view = page([GOOGLE]);
    view.run("readSignInResult('?sign_in=in-use')");
    expect(view.run("signInNotice")).toContain("already has its own account");
    view.run("readSignInResult('?sign_in=constructor')");
    expect(view.run("signInNotice")).toBe("");
  });
});
