export const LANDING_STYLES = `
/* Landing page: example conversation and example requests. */
.chat-line{font:500 14px/1.5 Inter,ui-sans-serif,system-ui,sans-serif;padding:10px 13px;border-radius:12px;margin:0 0 10px;width:fit-content;max-width:88%}
.chat-you{background:#12305a;color:#e6f0ff;margin-left:auto;border-bottom-right-radius:4px}
.chat-ai{background:#171d29;color:#e2e8f0;border-bottom-left-radius:4px}
.ask-grid{list-style:none;padding:0;margin:26px 0 0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:14px}
.ask-grid li{display:flex;flex-direction:column;justify-content:space-between;gap:12px;background:#11141b;border:1px solid #1e2430;border-radius:14px;padding:20px}
.ask-grid q{color:#f1f5f9;font-size:15px;line-height:1.5;font-weight:600}
.ask-grid small{color:#8e9bb0;font-size:12px}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
`;
