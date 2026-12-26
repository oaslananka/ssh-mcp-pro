export const BRAND_STYLES = `
:root{--bg:#090a0d;--card-bg:#12151b;--card-border:#1f2532;--text-main:#ffffff;--text-muted:#8e9bb0;--primary:#0084ff;--primary-hover:#0070d9;--blue:#0084ff;--blue-bg:#132035;--red:#f43f5e}
html{scroll-behavior:smooth}
body{background:#090a0d;color:var(--text-main);font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:14px;line-height:1.6;padding-bottom:0;-webkit-font-smoothing:antialiased}
.public-header{position:relative;top:auto;padding:17px clamp(20px,5vw,72px);background:#0d0f14;border-bottom:1px solid #1a202c}
.logo-area{display:flex;align-items:center;gap:13px;text-decoration:none;color:inherit}
.brand-mark{width:46px;height:46px;object-fit:contain;flex-shrink:0;border-radius:9px;box-shadow:0 4px 15px #0006}
.brand-title{display:block;color:#ffffff;font-weight:790;letter-spacing:-.035em;font-size:17px;line-height:1.2}
.brand-sub{display:block;margin-top:4px;color:#8e9bb0;font-size:11px}
.container{max-width:1280px;margin:0 auto;padding:0 clamp(18px,3vw,36px)}
.btn{border-radius:8px;font-size:13px;min-height:40px;padding:9px 16px;justify-content:center;transition:background .16s ease,border-color .16s ease,transform .16s ease}
.btn:hover{transform:translateY(-1px)}
.btn-primary{background:#0084ff;color:#ffffff;border:1px solid #2694ff;font-weight:680}
.btn-primary:hover{background:#0070d9;color:#ffffff}
.btn-outline{background:#161a22;border:1px solid #283244;color:#e2e8f0}
.btn-outline:hover{background:#202634;border-color:#3f4f6b}
.btn-danger{background:#38161f;color:#ff859b;border:1px solid #6b2636}
.btn-danger:hover{background:#541e2c;color:#fff}
.btn-soft{background:#172235;border-color:#2a3d5e;color:#8ac0ff}
.btn-soft:hover{background:#20314d}
.btn-sm{min-height:34px;padding:6px 12px;border-radius:6px}
.card{background:#12151b;border:1px solid #1f2532;border-radius:14px;box-shadow:0 10px 30px #0004;padding:clamp(20px,2.6vw,30px)}
.card:hover{border-color:#2f3a4e}
.card a:where(:not(.btn)){color:#389bff}
.code-box{border:1px solid #232b3b;border-radius:8px;background:#090b10;color:#cbd5e1}
.copy-btn{border-radius:6px;background:#1e2636;border-color:#313f57;color:#f1f5f9}
.eyebrow{display:block;font-size:10px;letter-spacing:.14em;font-weight:800;color:#389bff;text-transform:uppercase;margin-bottom:12px}
.mini-spark,.live-indicator{display:inline-block;height:8px;width:8px;border-radius:50%;background:#10b981;box-shadow:0 0 0 4px #10b98126;flex-shrink:0}
.mini-spark{margin-right:8px}
/* Landing: explain actual user tasks; the diagram is illustrative, not fake live data. */
.landing-shell{padding:0 0 76px}
.landing-hero{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(330px,.9fr);align-items:center;gap:clamp(35px,5vw,74px);padding:clamp(48px,7vw,92px) 0 68px}
.landing-copy h1{font-size:clamp(38px,5.1vw,66px);line-height:1.09;letter-spacing:-.057em;font-weight:820;max-width:750px;margin-bottom:25px}
.landing-copy h1 em{color:#7bd9d4;font-style:normal}
.landing-copy>p{color:#baccce;font-size:clamp(15px,1.6vw,17px);line-height:1.77;margin-bottom:26px;max-width:615px}
.landing-copy .landing-small-note{font-size:12px;color:#a3babb;margin-top:18px}
.auth-buttons{display:flex;gap:11px;justify-content:flex-start;flex-wrap:wrap}
.auth-btn{border-radius:10px;display:inline-flex;align-items:center;gap:10px;padding:13px 19px;min-height:52px;font-size:14px}
.auth-btn-google{background:#f4fbf9;color:#182d32;border-color:#f4fbf9}
.auth-btn-github{background:#2b3a40;border-color:#63868b;color:#f4fbf9}
.google-icon{font-weight:900;font-size:18px;color:#4587ed}
.github-icon{font-size:20px}
.landing-illustration{position:relative;isolation:isolate;border:1px solid #568182;border-radius:24px;padding:clamp(24px,4vw,42px);background:radial-gradient(circle at 40% 0%,#306468,transparent 62%),linear-gradient(160deg,#20373d,#142528);box-shadow:0 26px 60px #0004}
.landing-illustration:before{content:"";position:absolute;inset:10px;border:1px solid #ffffff0d;border-radius:18px;pointer-events:none}
.flow-card{position:relative;border:1px solid #537379;background:#1a2d31;border-radius:14px;padding:19px 22px;display:flex;flex-direction:column;gap:4px}
.flow-card strong{font-size:16px;letter-spacing:-.025em}
.flow-card strong span{color:#87dbd8}
.flow-card small{font-size:12px;color:#b4cbcd}
.flow-overline{font-size:10px;letter-spacing:.15em;color:#91e2dc;font-weight:780}
.flow-gateway,.flow-computer{flex-direction:row;align-items:center;gap:17px}
.flow-gateway{background:#295154;border-color:#74c9c3}
.flow-gateway img{border-radius:9px}
.flow-gateway>div strong,.flow-gateway>div small,.flow-computer>div strong,.flow-computer>div small{display:block;line-height:1.4}
.flow-line{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;height:50px;color:#a0f0e3}
.flow-line span{width:1px;height:9px;background:#76b9bb}
.flow-flow-icon{line-height:1}
.flow-computer-icon{display:grid;place-items:center;border:1px solid #668e94;border-radius:11px;background:#304c52;color:#c6e8fa;font-size:25px;width:45px;height:45px;flex:0 0 auto}
.flow-caption{font-size:10px;text-align:center;color:#b2dbd9;margin-top:23px;letter-spacing:.12em;font-weight:760}
.onboarding-section{border-top:1px solid #314a4e;padding:46px 0 40px}
.onboarding-section-head h2{font-size:clamp(28px,3vw,38px);letter-spacing:-.045em}
.onboarding-section-head>p:last-child{color:#b8caca;margin-top:8px}
.onboarding-steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-top:28px}
.onboarding-steps article{background:#1c282b;border:1px solid #365359;border-radius:15px;padding:26px}
.step-number{display:grid;place-items:center;width:43px;height:43px;border-radius:12px;background:#315e62;color:#bcfff4;font-size:14px;font-weight:800;margin-bottom:18px}
.onboarding-steps h3{font-size:19px;letter-spacing:-.02em;margin-bottom:8px}
.onboarding-steps p{color:#b9cdce;font-size:13px}
.landing-local{display:flex;justify-content:space-between;align-items:center;gap:20px;border:1px solid #3c6064;background:#213439;border-radius:16px;padding:26px}
.landing-local>div{display:flex;align-items:center;gap:17px}
.landing-local-symbol{display:grid;place-items:center;width:48px;height:48px;border-radius:12px;background:#356367;color:#dbfaf4;font-size:26px;flex-shrink:0}
.landing-local h2{font-size:16px}
.landing-local p{font-size:13px;color:#b1c8c9;margin-top:4px}
.landing-local code{white-space:nowrap;background:#15272b;border:1px solid #537a7e;color:#bdf7ed;padding:12px 16px;border-radius:10px}
.site-footer{max-width:1280px;margin:auto;padding:29px clamp(18px,3vw,36px) 40px;border-top:1px solid #30474a;display:flex;justify-content:space-between;gap:15px;flex-wrap:wrap;font-size:12px;color:#a3babc}
.site-footer a{color:#acdddd}
/* Signed in: permanent navigation, progress and a working device list. */
.workspace-active .public-header,.workspace-active .site-footer{display:none}
.workspace-active .container{max-width:none;margin:0;padding:0}
.workspace-shell{display:grid;grid-template-columns:252px minmax(0,1fr);min-height:100vh}
.workspace-sidebar{position:sticky;top:0;height:100vh;min-height:550px;padding:28px 18px 20px;background:#151f23;border-right:1px solid #31484b;display:flex;flex-direction:column;gap:4px;z-index:25}
.sidebar-brand{padding:1px 7px 36px;display:flex;align-items:center;gap:12px;color:#fff;text-decoration:none}
.sidebar-brand strong{display:block;font-size:16px;letter-spacing:-.04em;white-space:nowrap}
.sidebar-brand small{display:block;color:#a7c0c1;margin-top:4px;font-size:11px}
.sidebar-label{padding:0 12px;margin-bottom:10px;color:#94aeb2;font-size:10px;letter-spacing:.14em;font-weight:800}
.workspace-nav{display:flex;flex-direction:column;gap:4px}
.workspace-nav-item{display:flex;align-items:center;gap:12px;border:1px solid transparent;border-radius:11px;background:transparent;color:#c0d3d3;min-height:46px;padding:11px 12px;width:100%;text-align:left;font-size:13px;font-weight:680;cursor:pointer}
.workspace-nav-item:hover{background:#263b40;color:#f5ffff}
.workspace-nav-item.active{background:#2e5153;border-color:#518482;color:#e5fffd}
.workspace-nav-icon{display:grid;place-items:center;border-radius:7px;width:26px;height:26px;background:#2b4b4f;color:#a2e9e6;flex-shrink:0;font-size:17px}
.workspace-nav-item.active .workspace-nav-icon{background:#498688;color:#fff}
.sidebar-bottom{margin-top:auto;padding:0 3px}
.sidebar-help{display:flex;align-items:center;gap:9px;padding:14px 8px;color:#b8d3cf;border-bottom:1px solid #375053;font-size:12px}
.sidebar-account{display:flex;align-items:center;gap:10px;padding:18px 3px 15px}
.account-avatar{width:37px;height:37px;border-radius:11px;background:#396e70;color:#e4fff8;display:grid;place-items:center;font-weight:800;font-size:15px;flex-shrink:0}
.sidebar-account-text{flex:1;min-width:0}
.sidebar-account-text strong{display:block;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sidebar-account-text small{display:block;color:#a5bdc0;font-size:11px}
.sidebar-signout{font-size:11px;font-weight:700;color:#b5d2d0;text-decoration:none;padding:6px 4px;white-space:nowrap}
.sidebar-links{display:flex;gap:17px;font-size:11px;padding:12px 6px}
.sidebar-links a{color:#a2bcbc;text-decoration:none}
.workspace-main{margin:0 auto;width:100%;max-width:1530px;min-width:0;padding:0 clamp(20px,4vw,74px) 70px}
.workspace-topbar{border-bottom:1px solid #33474b;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:13px;padding:24px 0}
.workspace-breadcrumb,.workspace-top-status{font-size:12px;color:#a9c1c0}
.workspace-breadcrumb span{color:#749194;padding:0 8px}
.workspace-top-status{display:flex;align-items:center;gap:10px}
.workspace-page-heading{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;flex-wrap:wrap;margin:42px 0 30px}
.workspace-page-heading .eyebrow{font-size:10px;margin-bottom:7px}
.workspace-page-heading h1{font-size:clamp(30px,3.3vw,43px);letter-spacing:-.052em;line-height:1.16}
.workspace-page-heading p:last-child{color:#b7cacc;font-size:14px;max-width:650px;margin-top:8px}
.connection-summary{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:19px;border:1px solid #242e42;border-radius:14px;background:linear-gradient(135deg,#131926,#10141d);padding:19px 22px;margin-bottom:22px}
.connection-summary-primary{display:flex;align-items:center;gap:15px}
.summary-pulse{display:grid;place-items:center;background:rgba(16,185,129,.14);border:1px solid rgba(16,185,129,.28);border-radius:12px;width:46px;height:46px;flex-shrink:0}
.summary-pulse:after{content:"●";color:#10b981;font-size:16px}
.connection-summary strong{display:block;font-weight:760;font-size:15px;color:#f8fafc}
.connection-summary-primary span:last-child{display:block;color:#94a3b8;font-size:12px;margin-top:4px}
.device-scope-note{color:#94a3b8;font-size:12px;margin:13px 0 18px}
.device-list-card{padding:0;overflow:visible}
.device-list-heading{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:22px 25px;border-bottom:1px solid #1e2430}
.device-list-heading h2{font-size:17px;letter-spacing:-.028em;color:#f8fafc}
.device-list-tools{display:flex;gap:9px;align-items:center;flex-wrap:wrap}
.device-list-heading p{font-size:12px;color:#94a3b8;margin-top:4px}
.device-entry{border-bottom:1px solid #1e2430;position:relative}
.device-entry:last-child{border-bottom:0}
.device-share-notice{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin:12px 14px 0;padding:10px 12px;border:1px solid #4a3a17;border-radius:10px;background:#1b1608;color:#f5d98a;font-size:13px}
.device-row{padding:22px 25px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.device-info{display:flex;align-items:center;gap:16px;min-width:0}
.device-icon{display:grid;place-items:center;width:48px;height:48px;border:1px solid #263145;border-radius:12px;background:#171d2b;color:#60a5fa;font-size:22px;flex-shrink:0}
.device-ident{min-width:0}
.device-name{font-size:15px;font-weight:760;letter-spacing:-.02em;color:#f8fafc;overflow-wrap:anywhere}
.device-meta{font-size:11px;color:#8e9bb0;line-height:1.6;margin-top:5px;overflow-wrap:anywhere}
.device-row-status{display:flex;gap:14px;align-items:center;margin-left:auto}
.status-pill{display:inline-flex;align-items:center;gap:7px;padding:6px 11px;border-radius:999px;background:#1b2230;border:1px solid #2b3548;color:#94a3b8;font-size:11px;font-weight:700;white-space:nowrap}
.status-pill>span{height:7px;width:7px;border-radius:50%;background:#64748b}
.status-pill.online{background:rgba(16,185,129,.14);border-color:rgba(16,185,129,.32);color:#6ee7b7}
.status-pill.online>span{background:#10b981}
.device-controls{position:relative}
.device-controls summary{list-style:none;display:inline-flex;align-items:center;gap:9px;border:1px solid #263145;border-radius:8px;background:#161b26;color:#e2e8f0;padding:8px 13px;min-height:38px;cursor:pointer;font-size:12px;font-weight:650}
.device-controls summary::-webkit-details-marker{display:none}
.device-control-panel{position:absolute;top:calc(100% + 10px);right:0;z-index:50;width:min(350px,90vw);padding:22px;border:1px solid #2b3548;border-radius:14px;background:#121722;box-shadow:0 18px 54px rgba(0,0,0,.6)}
.device-control-panel h3{font-size:15px;margin-bottom:7px;color:#f8fafc}
.device-control-panel p{font-size:12px;color:#94a3b8;margin-bottom:15px}
.device-control-panel label{display:block;font-size:12px;font-weight:700;margin-bottom:9px;color:#e2e8f0}
.device-control-panel select{display:block;width:100%;margin-bottom:14px}
.device-control-actions{display:flex;gap:9px;flex-wrap:wrap}
.device-offline-tip{padding:12px 25px;background:#10141e;color:#cbd5e1;border-top:1px solid #1e2430;font-size:12px}
.device-offline-tip a{color:#60a5fa}
.device-offline-tip summary{cursor:pointer;font-weight:650;min-height:24px;padding:4px 0;color:#cbd5e1}
.device-offline-tip p{margin:12px 0;line-height:1.6}
.device-offline-tip code{display:block;overflow-wrap:anywhere;white-space:pre-wrap}
.feedback-error{padding:28px;border-color:rgba(244,63,94,.38);background:linear-gradient(135deg,#1f1218,#12151c)}
.feedback-error h2{font-size:21px;letter-spacing:-.03em;margin-bottom:8px;color:#ffe4e6}
.feedback-error p{color:#fecdd3;font-size:13px;margin-bottom:20px;max-width:650px}
.device-loading{min-height:123px;display:grid;place-items:center;color:#94a3b8}
.onboarding-empty{padding:55px 20px;text-align:center}
.onboarding-empty h2{font-size:25px;letter-spacing:-.03em;margin-bottom:12px;color:#f8fafc}
.onboarding-empty p{color:#94a3b8;max-width:480px;margin:0 auto 26px;font-size:14px}
.empty-art{position:relative;width:78px;height:75px;display:grid;place-items:center;font-size:34px;border-radius:18px;background:#152036;border:1px solid #263d66;color:#60a5fa;margin:0 auto 25px}
.empty-plus{position:absolute;right:-10px;bottom:-9px;width:32px;height:32px;border:3px solid #12151c;border-radius:10px;background:#0084ff;color:#ffffff;font-size:19px;font-weight:800;display:grid;place-items:center}
.empty-next-step{color:#8e9bb0;font-size:12px;margin-top:21px}
.usage-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:13px;margin-bottom:21px}
.usage-stat{background:#171b24;border:1px solid #1e2430;border-radius:14px;padding:22px 18px}
.usage-stat strong{font-size:clamp(26px,3vw,36px);margin:10px 0 7px;display:block;letter-spacing:-.05em}
.stat-label{color:#94a3b8}
.usage-stat small{color:#8e9bb0}
.usage-table th{color:#8e9bb0;border-bottom-color:#1e2430}
.usage-table td{border-bottom-color:#1a202c}
.grid-2{grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:17px}
input,select{color-scheme:dark}
:focus-visible{outline:2px solid #389bff;outline-offset:2px}
[hidden]{display:none !important}
@media(max-width:1080px){.landing-hero{grid-template-columns:1fr;max-width:910px;margin:auto}.landing-illustration{max-width:620px;width:100%;margin:auto}.usage-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width: 860px){.workspace-shell{display:block}.workspace-sidebar{position:relative;height:auto;min-height:0;padding:15px 20px;border-right:0;border-bottom:1px solid #3b5357;display:block}.sidebar-brand{padding:0 0 15px}.sidebar-label,.sidebar-bottom{display:none}.workspace-nav{flex-direction:row;overflow-x:auto;gap:5px;scrollbar-width:thin}.workspace-nav-item{min-width:max-content;width:auto;padding:9px 12px;min-height:44px;white-space:nowrap}.workspace-main{padding:0 22px 55px}.workspace-topbar{padding:17px 0}.workspace-page-heading{margin-top:30px}}
@media(max-width:640px){.public-header{padding:14px 17px}.brand-sub{display:none}.landing-hero{padding:40px 0;gap:30px}.landing-copy h1{font-size:clamp(35px,9vw,47px)}.landing-illustration{padding:23px 19px}.auth-buttons{flex-direction:column;align-items:stretch}.auth-btn{justify-content:center}.onboarding-steps{grid-template-columns:1fr}.landing-local{flex-direction:column;align-items:stretch}.landing-local code{text-align:center;white-space:normal;overflow-wrap:anywhere}.workspace-main{padding:0 16px 46px}.workspace-page-heading{flex-direction:column;align-items:stretch}.workspace-page-heading>.btn{width:100%}.connection-summary{flex-direction:column;align-items:stretch;padding:18px}.connection-summary>.btn{width:100%}.device-row{padding:19px 16px}.device-row-status{width:100%;justify-content:space-between;margin:4px 0 0}.device-list-heading{padding:18px 16px}.usage-grid{gap:10px}.usage-stat{padding:15px 12px}.site-footer{padding-inline:18px}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{transition:none !important;animation:none !important}}

/* Device setup: steps stay in view while details remain progressive. */

.os-chooser{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:13px;margin-bottom:23px}
.os-chooser>span{font-size:13px;color:#e2e8f0;font-weight:650}
.os-chooser-options{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.os-choice{min-height:38px;padding:8px 14px;border-radius:8px;border:1px solid #1e2430;background:#12151c;color:#8e9bb0;font-size:12px;font-weight:650;cursor:pointer}
.os-choice.active,.os-choice[aria-pressed="true"]{border-color:#0084ff;background:rgba(0,132,255,0.12);color:#ffffff}
.os-choice:hover{border-color:#2b3548;color:#ffffff}
.setup-intro{padding:24px 26px;margin-bottom:20px;background:#12151c;border-radius:14px;border:1px solid #1e2430}
.setup-intro h2{font-size:20px;letter-spacing:-.03em;color:#ffffff}
.setup-intro>p:not(.eyebrow){color:#8e9bb0;font-size:13px;margin-top:6px;max-width:640px}
.setup-steps{display:flex;flex-wrap:wrap;gap:10px;margin-top:24px}
.setup-steps span{display:inline-flex;align-items:center;gap:8px;padding:8px 12px;border-radius:8px;border:1px solid #1e2430;background:#090a0d;color:#cbd5e1;font-size:12px}
.setup-steps strong{display:grid;place-items:center;background:#0084ff;border-radius:6px;width:26px;height:26px;color:#ffffff;font-size:11px}
.setup-main-card{background:#12151c;border:1px solid #1e2430}
.setup-main-card h2{letter-spacing:-.025em;color:#ffffff}
.setup-main-card input,.setup-main-card select{min-height:42px;border-radius:8px!important;border:1px solid #1e2430!important;background:#090a0d!important;color:#ffffff!important;padding:10px 14px!important}
.setup-main-card .code-box{border-color:#1e2430;background:#090a0d}
.setup-main-card #enrollOutput{padding-top:20px;border-top:1px solid #1e2430}
/* AI connections: one shared endpoint first, platform-specific examples second. */
.integration-feature{padding:28px 32px;background:linear-gradient(135deg,#12151c 0%,#161a24 100%);border:1px solid #1e2430;border-radius:16px;margin-bottom:20px;box-shadow:0 8px 30px #0004}
.integration-feature h2{font-size:22px;letter-spacing:-.03em;line-height:1.25;color:#ffffff}
.integration-feature>p:not(.eyebrow){font-size:13px;color:#8e9bb0;max-width:650px;margin:8px 0 20px;line-height:1.6}
.connection-url{max-width:900px;font-size:14px;overflow-wrap:anywhere;padding:16px 108px 16px 16px;background:#090a0d!important;border:1px solid #1e2430!important;border-radius:8px}
.platform-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin:0 0 20px}
.platform-card{padding:24px;border:1px solid #1e2430;border-radius:14px;background:#12151c;min-height:220px;display:flex;flex-direction:column;transition:border-color .18s ease,transform .18s ease,box-shadow .18s ease}
.platform-card:hover{border-color:#2e384b;transform:translateY(-2px);box-shadow:0 8px 24px #0005}
.platform-card h3{font-size:17px;font-weight:700;color:#ffffff;margin:14px 0 8px;letter-spacing:-.02em}
.platform-card p{font-size:13px;color:#8e9bb0;line-height:1.6;flex:1}
.platform-card small{display:block;margin-top:16px;color:#647083;font-size:11px;font-weight:500}
.platform-symbol{display:grid;place-items:center;width:42px;height:42px;border-radius:10px;font-size:20px;background:rgba(16,185,129,0.12);color:#10b981;border:1px solid rgba(16,185,129,0.25)}
.platform-symbol.claude{background:rgba(217,119,87,0.12);color:#d97757;border-color:rgba(217,119,87,0.25)}
.platform-symbol.gemini{background:rgba(56,189,248,0.12);color:#38bdf8;border-color:rgba(56,189,248,0.25)}
.integration-next{display:flex;align-items:center;gap:12px;background:rgba(0,132,255,0.06);border:1px solid rgba(0,132,255,0.18);border-radius:12px;padding:14px 18px;margin:0 0 22px}
.integration-next .live-indicator{margin-top:0}
.integration-next p{font-size:13px;color:#cbd5e1;margin:0}
.advanced-integrations{background:#12151c;border:1px solid #1e2430;border-radius:14px;overflow:hidden;margin-bottom:24px}
.advanced-integrations>summary{list-style:none;cursor:pointer;font-weight:650;font-size:13px;padding:16px 20px;display:flex;align-items:center;justify-content:space-between;gap:14px;color:#ffffff}
.advanced-integrations>summary::-webkit-details-marker{display:none}
.advanced-integrations>summary:hover{background:#161a23}
.advanced-integrations[open]>summary{border-bottom:1px solid #1e2430}
.advanced-integrations>.grid-2{padding:18px;gap:16px}
.advanced-integrations .card{background:#090a0d;border:1px solid #1e2430;border-radius:10px}
.device-list-tools{display:flex;gap:9px;flex-wrap:wrap}
@media(max-width:930px){.platform-grid{grid-template-columns:1fr}.platform-card{min-height:0}}
@media(max-width:640px){.setup-intro,.integration-feature{padding:20px 16px}.connection-url{font-size:12px;padding-right:98px}.advanced-integrations>.grid-2{padding:12px}}
`;
