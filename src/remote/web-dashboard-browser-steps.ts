import { CHROME_STORE_LISTING_URL, FIREFOX_STORE_LISTING_URL } from "./browser-store-listings.js";
import { DASHBOARD_BRAND_FINGERPRINT } from "./web-dashboard-brand.js";
import { element, text } from "./web-markup.js";

/**
 * "Connect a browser" in three pictures. The public setup page and the workspace
 * render the same markup, so nobody reads two versions of the same instructions.
 */
export type BrowserFamily = "chrome" | "edge" | "firefox" | "other";

export const BROWSER_STEPS = [
  { title: "Add the extension", text: "It is free and comes from your browser's official store." },
  { title: "Open it", text: "Click the puzzle icon in the toolbar, then SSH MCP Pro." },
  { title: "Press Connect browser", text: "Sign in if asked, then confirm. That is all." },
] as const;

/** The workspace detects the browser in its own script; the public page has no script. */
export function browserFamilyFromUserAgent(userAgent = ""): BrowserFamily {
  if (/android|iphone|ipad|mobile/iu.test(userAgent)) return "other";
  if (/firefox\//iu.test(userAgent)) return "firefox";
  if (/edg\//iu.test(userAgent)) return "edge";
  return /chrom(e|ium)\//iu.test(userAgent) ? "chrome" : "other";
}

const dot = element("i");
const icon = element("img", {
  src: "/brand/ssh-mcp-pro-icon.png?v=" + DASHBOARD_BRAND_FINGERPRINT,
  width: "32",
  height: "32",
  alt: "",
});
const puzzle = element(
  "svg",
  {
    viewBox: "0 0 24 24",
    width: "18",
    height: "18",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.8",
    "stroke-linejoin": "round",
  },
  element("path", {
    d: "M9 5a2 2 0 1 1 4 0v2h4v4h1a2 2 0 1 1 0 4h-1v4h-4v-1a2 2 0 1 0-4 0v1H5v-4h1a2 2 0 1 0 0-4H5V7h4V5Z",
  }),
);

const box = (className: string, ...children: string[]) =>
  element("span", { class: className }, ...children);
const picture = (windowClass: string, ...children: string[]) =>
  element(
    "div",
    { class: "bs-art", "aria-hidden": "true" },
    element("div", { class: windowClass }, ...children),
  );
const appRow = box("bs-row", icon, element("b", {}, "SSH MCP Pro"));
const textLines = box("bs-lines", dot, dot);

const PICTURES = [
  picture(
    "bs-window",
    box("bs-bar", dot, dot, dot),
    box("bs-row", icon, textLines, box("bs-chip", "Add")),
  ),
  picture(
    "bs-window",
    box("bs-bar", dot, dot, dot, box("bs-address"), box("bs-puzzle", puzzle)),
    box("bs-menu", appRow),
  ),
  picture("bs-window bs-popup", appRow, textLines, box("bs-chip bs-wide", "Connect browser")),
];

function storeLink(href: string, label: string, attributes: Record<string, string> = {}): string {
  return element("a", { ...attributes, href, target: "_blank", rel: "noopener noreferrer" }, label);
}

function installButton(family: BrowserFamily, href: string, label: string): string {
  return storeLink(href, label, { class: "btn btn-primary", "data-for": family });
}

const installActions = element(
  "div",
  { class: "bs-actions" },
  installButton("chrome", CHROME_STORE_LISTING_URL, "Add to Chrome"),
  installButton("edge", CHROME_STORE_LISTING_URL, "Add to Edge"),
  installButton("firefox", FIREFOX_STORE_LISTING_URL, "Add to Firefox"),
  element(
    "p",
    { class: "bs-hint", "data-for": "edge" },
    "Edge may ask you to allow extensions from other stores first.",
  ),
  element(
    "p",
    { class: "bs-hint bs-other" },
    "Open this page in Chrome, Edge or Firefox on a computer.",
  ),
);

const steps = BROWSER_STEPS.map((step, index) =>
  element(
    "li",
    { class: "bs-step", ...(index === 1 ? { id: "installed" } : {}) },
    PICTURES.at(index) ?? "",
    element("h2", {}, box("bs-number", String(index + 1)), text(step.title)),
    element("p", {}, text(step.text)),
    index === 0 ? installActions : "",
  ),
);

const otherStores = element(
  "p",
  { class: "bs-stores" },
  "Using another browser? ",
  storeLink(CHROME_STORE_LISTING_URL, "Chrome, Edge, Brave"),
  " · ",
  storeLink(FIREFOX_STORE_LISTING_URL, "Firefox"),
);

export function renderBrowserSteps(family: BrowserFamily): string {
  return element(
    "div",
    { class: "bs", "data-browser": family },
    element("ol", { class: "bs-steps" }, ...steps),
    otherStores,
  );
}

export const BROWSER_STEPS_STYLES = `
/* Connect a browser: three pictures, one button. */
.bs-steps{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px}
.bs-step{display:flex;flex-direction:column;min-width:0;padding:14px 14px 22px;border:1px solid #1e2430;border-radius:18px;background:#11141b;scroll-margin-top:24px}
.bs-step:target{border-color:#0084ff;box-shadow:0 0 0 4px rgba(0,132,255,.16)}
.bs-step>h2{display:flex;align-items:center;gap:10px;margin:20px 8px 6px;color:#fff;font-size:17px;font-weight:700;letter-spacing:-.02em;line-height:1.35}
.bs-step>p{margin:0 8px;color:#a3b1c6;font-size:14px;line-height:1.6}
.bs-number{display:grid;place-items:center;flex:none;width:26px;height:26px;border-radius:50%;background:#0084ff;color:#fff;font-size:13px;letter-spacing:0}
.bs-actions{margin:auto 8px 0;padding-top:16px}
.bs-actions .btn{display:none;width:100%;min-height:46px;font-size:15px;text-decoration:none;align-items:center;justify-content:center}
.bs-actions .bs-hint{display:none;margin:10px 0 0;color:#8e9bb0;font-size:12.5px;line-height:1.5}
.bs[data-browser=chrome] .btn[data-for=chrome],.bs[data-browser=edge] .btn[data-for=edge],.bs[data-browser=firefox] .btn[data-for=firefox]{display:flex}
.bs[data-browser=edge] .bs-hint[data-for=edge],.bs[data-browser=other] .bs-other{display:block}
.bs-stores{margin:16px 2px 0;color:#8e9bb0;font-size:13px}
.bs-stores a{color:#7ebbff;text-underline-offset:3px}
.bs-art{display:grid;place-items:center;height:176px;padding:18px;border-radius:12px;background:linear-gradient(160deg,#16263f,#0d121b 75%);overflow:hidden}
.bs-art img{width:32px;height:32px;border-radius:8px;flex:none}
.bs-window{position:relative;width:100%;max-width:250px;min-height:124px;border:1px solid #2c3a52;border-radius:11px;background:#0c1017;box-shadow:0 14px 34px rgba(0,0,0,.45)}
.bs-bar{display:flex;align-items:center;gap:5px;height:34px;padding:0 10px;border-bottom:1px solid #1d2737}
.bs-bar>i{width:7px;height:7px;border-radius:50%;background:#33425c}
.bs-address{flex:1;height:14px;margin:0 6px;border-radius:7px;background:#1a2333}
.bs-puzzle{display:grid;place-items:center;width:26px;height:26px;border-radius:8px;background:#0084ff;color:#fff;box-shadow:0 0 0 5px rgba(0,132,255,.25)}
.bs-row{display:flex;align-items:center;gap:10px;padding:16px 14px;color:#fff;font-size:13px;min-width:0}
.bs-row b{white-space:nowrap}
.bs-lines{display:grid;gap:7px;flex:1}
.bs-lines i{height:7px;border-radius:4px;background:#2a374d}
.bs-lines i:last-child{width:62%;background:#1f2a3c}
.bs-chip{padding:8px 13px;border-radius:8px;background:#0084ff;color:#fff;font-size:12px;font-weight:700;text-align:center;box-shadow:0 0 0 5px rgba(0,132,255,.25)}
.bs-menu{position:absolute;right:10px;top:42px;width:176px;border:1px solid #2c3a52;border-radius:10px;background:#151c29}
.bs-menu .bs-row{padding:11px 12px}
.bs-popup .bs-row{padding-bottom:10px}
.bs-popup .bs-lines{padding:0 14px 14px}
.bs-wide{display:block;margin:0 14px 16px}
@media(max-width:820px){
  .bs-steps{grid-template-columns:minmax(0,1fr);gap:14px}
  .bs-art{height:158px}
}
`;
