export const LANDING_STYLES = `
/* Landing page: example conversation and example requests. */
.chat-line{font:500 14px/1.5 Inter,ui-sans-serif,system-ui,sans-serif;padding:10px 13px;border-radius:12px;margin:0 0 10px;width:fit-content;max-width:88%}
.chat-you{background:#12305a;color:#e6f0ff;margin-left:auto;border-bottom-right-radius:4px}
.chat-ai{background:#171d29;color:#e2e8f0;border-bottom-left-radius:4px}
.ask-grid{list-style:none;padding:0;margin:26px 0 0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:14px}
.ask-grid li{display:flex;flex-direction:column;justify-content:space-between;gap:12px;background:#11141b;border:1px solid #1e2430;border-radius:14px;padding:20px}
.ask-grid q{color:#f1f5f9;font-size:15px;line-height:1.5;font-weight:600}
.ask-grid small{color:#8e9bb0;font-size:12px}
.auth-btn svg{width:20px;height:20px;flex:none}
.onboarding-steps{list-style:none;padding:0}
.onboarding-steps li{background:#11141b;border:1px solid #1e2430;border-radius:14px;padding:24px}
.onboarding-steps .bs-number{display:inline-grid;place-items:center;width:28px;height:28px;border-radius:50%;background:#0084ff;color:#fff;font-size:14px;font-weight:700}
.onboarding-steps h3{margin:16px 0 6px}
.onboarding-steps p,.onboarding-section-head>p:last-child{color:#a3b1c6;font-size:15px}
/* Questions open one at a time instead of a wall of text. */
.faq{border-top:1px solid #1e2430}
.faq details{border-bottom:1px solid #1e2430}
.public-header{padding-inline:max(clamp(18px,3vw,36px),calc((100% - 1280px)/2 + clamp(18px,3vw,36px)))}
.faq summary{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:18px 0;color:#f1f5f9;font-size:17px;font-weight:600;cursor:pointer;list-style:none}
.faq summary:hover{color:#fff}
.faq summary::-webkit-details-marker{display:none}
.faq summary::after{content:"";flex:none;width:9px;height:9px;margin-right:6px;border:solid #7ebbff;border-width:0 2px 2px 0;transform:rotate(45deg)}
.faq summary:hover::after{border-color:#fff}
.faq details[open] summary::after{transform:rotate(-135deg)}
.faq summary h3{margin:0;font:inherit;letter-spacing:-.01em}
.faq details>div{max-width:720px;padding:0 0 20px}
.faq p{margin:0 0 12px;color:#a3b1c6;font-size:15px;line-height:1.7;overflow-wrap:anywhere}
.faq a{color:#7ebbff;text-underline-offset:3px;padding:3px 0}
.links a,.bs-stores a{display:inline-block;padding:4px 0}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.public-nav,.site-footer nav{display:flex;align-items:center;flex-wrap:wrap;gap:8px 22px}
.public-nav a:not(.btn){color:#c5d0e0;font-size:15px;text-decoration:none;padding:6px 0}
.public-nav a:not(.btn):hover,.public-nav a[aria-current="page"]{color:#fff}
.public-nav a[aria-current="page"]{font-weight:600}
.site-footer{color:#8e9bb0;font-size:13px}.site-footer nav a{color:#a3b1c6;text-decoration:none;padding:4px 0}.site-footer nav a:hover{color:#fff}
@media(max-width:640px){.public-header{padding-inline:18px}.public-nav{gap:14px}.public-nav a:not(.btn){font-size:14px}.public-nav .btn{display:none}}
`;
