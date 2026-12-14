import { BrowserReadSession } from "./browser-read-session.js";
import { BrowserConsentController } from "./browser-consent.js";
import { mountConsentPanel } from "./consent-panel.js";

// This local preview has no authenticated transport or page access.
// Never provide a synthetic identity or authorize any browser operation.
const session = new BrowserReadSession();
const controller = new BrowserConsentController(session);
const panel = document.querySelector("#consent-panel");
panel.querySelector(".intro").textContent =
  "Local preview. Agent pairing is not available in this build.";
const view = mountConsentPanel(panel, controller, () => undefined);
window.addEventListener("pagehide", () => view.dispose(), { once: true });
