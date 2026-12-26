/** Workspace pages: first choice, guided setup steps, activity list and phone navigation. */
export const WORKSPACE_PAGE_STYLES = `
.workspace-page-heading{align-items:center;margin:40px 0 26px}
.workspace-page-heading h1{font-size:30px;line-height:1.2}
.workspace-page-heading p:last-child{margin-top:6px;font-size:15px;line-height:1.55;color:#a3b1c6}
.heading-actions{display:flex;flex-wrap:wrap;gap:10px}
.sidebar-label:first-child{margin-top:0}
.device-list-heading h2>span{color:#a3b1c6;font-weight:500}
#planHeading,#signInHeading{font-size:18px;letter-spacing:-.02em}
.account-delete summary{cursor:pointer;color:#a3b1c6;font-weight:600}
.account-delete[open] summary{margin-bottom:14px;color:#fff}
.enroll-fields{display:grid;gap:16px;margin:20px 0}
.enroll-fields label:not(.enroll-share){display:grid;gap:6px;color:#e2e8f0;font-size:14px;font-weight:600}
.enroll-share{display:flex;align-items:flex-start;gap:10px;color:#c5d0e0;font-size:14px}
.device-list-note{margin:14px 4px 0;color:#8e9bb0;font-size:13px}
.device-meta{font-weight:400;color:#a3b1c6}

/* First visit: two equal choices, each one large button. */
.choice-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;max-width:860px}
.choice-card{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:28px;border:1px solid #232c3d;border-radius:18px;background:linear-gradient(165deg,#151c2a,#10141c 70%);color:#a3b1c6;font:inherit;font-size:15px;line-height:1.6;text-align:left;cursor:pointer;transition:border-color .16s ease,transform .16s ease}
.choice-card:hover{border-color:#0084ff;transform:translateY(-2px)}
.choice-card>strong{color:#fff;font-size:21px;letter-spacing:-.03em}
.choice-icon{display:grid;place-items:center;width:56px;height:56px;margin-bottom:10px;border-radius:16px;background:#0084ff;color:#fff}
.choice-icon svg{width:28px;height:28px}
.choice-action{margin-top:auto;padding-top:14px;color:#7ebbff;font-weight:700}
.choice-note{margin:16px 4px 0;color:#8e9bb0;font-size:14px}

/* Guided setup: numbered steps with one thing to do in each. */
.device-wizard{max-width:760px;margin:0 0 20px;padding:28px}
.setup-steps{list-style:none;display:grid;gap:26px;margin:26px 0 0;padding:0}
.setup-steps>li{display:grid;grid-template-columns:26px minmax(0,1fr);gap:14px;align-items:start}
.setup-steps h2{margin:0 0 8px;color:#fff;font-size:17px;letter-spacing:-.02em;line-height:26px}
.setup-steps p,.setup-more p,.setup-more-inline p{margin:0 0 10px;color:#a3b1c6;font-size:14px;line-height:1.6}
.setup-steps .code-box{margin:0}
.setup-steps .btn{display:inline-flex;align-items:center;min-height:44px;font-size:14px;text-decoration:none}
.setup-list{display:grid;gap:8px;margin:0;padding-left:18px;color:#c5d0e0;font-size:14px;line-height:1.6}
.setup-note{margin:20px 0 0 40px;color:#8e9bb0;font-size:13px}
.setup-check-row{display:flex;align-items:flex-start;gap:10px;margin-top:12px;color:#e2e8f0;font-size:14px;cursor:pointer}
.setup-check-row input{width:18px;height:18px;margin:2px 0 0;accent-color:#0084ff}
.setup-check-row small{display:block;margin-top:2px;color:#8e9bb0;font-size:13px;line-height:1.5}
.setup-wait{display:flex;align-items:center;gap:12px;margin-top:24px;padding:14px 18px;border:1px solid #1f3a5f;border-radius:12px;background:#0f1a2a;color:#cfe3ff;font-size:14px}
.setup-wait p{margin:0}
.setup-wait .btn{margin-left:auto}
.setup-wait-dot{flex:none;width:10px;height:10px;border-radius:50%;background:#0084ff;animation:setup-wait 1.6s ease-in-out infinite}
@keyframes setup-wait{50%{opacity:.35;box-shadow:0 0 0 6px rgba(0,132,255,.18)}}
.setup-more>summary,.setup-more-inline>summary{cursor:pointer;color:#cbd5e1;font-size:14px;font-weight:600}
.setup-more{padding:18px 28px}
.setup-more[open]>summary{margin-bottom:16px}
.setup-more-inline{margin-top:18px}
.setup-more-inline[open]>summary{margin-bottom:12px}
.setup-more h3,.setup-more-inline h3{margin:22px 0 6px;color:#fff;font-size:15px}
.setup-more-inline a,.setup-steps p a,.setup-more a{color:#7ebbff}
.setup-error{margin-top:12px;color:#ffb5c1!important}
#enrollOutput{margin-top:20px}
.setup-done{display:flex;flex-direction:column;align-items:flex-start;gap:14px;max-width:760px}
.setup-done h2{color:#fff;font-size:22px;letter-spacing:-.03em}
.setup-done p{color:#a3b1c6;font-size:15px}
.setup-check{display:grid;place-items:center;width:52px;height:52px;border-radius:50%;background:rgba(16,185,129,.16);color:#34d399}
.setup-prompt{width:100%;margin:0;font-family:inherit;font-size:15px}

/* Activity: a readable list per day. */
.activity-filter{max-width:320px}
.activity-day{margin-top:24px}
.activity-day>h2{margin:0 4px 10px;color:#a3b1c6;font-size:14px;font-weight:600}
.activity-list{list-style:none;margin:0;padding:0 20px}
.activity-row{display:flex;align-items:center;gap:14px;padding:14px 0;border-top:1px solid #1a202c}
.activity-row:first-child{border-top:0}
.activity-icon{display:grid;place-items:center;flex:none;width:34px;height:34px;border-radius:50%;background:#182133;color:#8ebdff}
.activity-icon.is-done{background:rgba(16,185,129,.14);color:#34d399}
.activity-icon.is-failed{background:rgba(244,63,94,.14);color:#fb7185}
.activity-what{display:grid;gap:2px;flex:1;min-width:0;color:#a3b1c6;font-size:13px;overflow-wrap:anywhere}
.activity-what strong{color:#f1f5f9;font-size:15px;font-weight:600}
.activity-what small{color:#8e9bb0;font-size:13px;font-weight:400}
.activity-state{color:#8ebdff;font-size:13px}
.activity-state.is-failed{color:#fb7185}
.activity-row time{color:#8e9bb0;font-size:13px;font-variant-numeric:tabular-nums}

@media(max-width:860px){
  .workspace-page-heading{margin:26px 0 20px}
}
@media(max-width:640px){
  .choice-grid{grid-template-columns:minmax(0,1fr);gap:14px}
  .choice-card{padding:22px}
  .choice-icon{width:48px;height:48px;margin-bottom:4px}
  .device-wizard{padding:20px 16px}
  .setup-more{padding:16px}
  .setup-note{margin-left:0}
  .setup-wait:has(.btn){flex-wrap:wrap}
  .setup-wait>p,.setup-wait>span:not(.setup-wait-dot){flex:1;min-width:0}
  .setup-wait .btn{flex:1 1 100%;margin:0}
  .activity-list{padding:0 14px}
  .activity-row{gap:12px}
  .activity-state:not(.is-failed){display:none}
  .workspace-page-heading{justify-content:flex-start;gap:16px}
  .workspace-page-heading>div,.heading-actions .btn{flex:1 1 auto}
  .workspace-page-heading>div{width:100%}
  .heading-actions .heading-back{flex:none;min-height:0;padding:4px 0;border:0;background:none;color:#7ebbff}
  /* Every section stays visible: icon above label instead of a sideways scroll. */
  .workspace-nav{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:4px;overflow:visible;padding:0;-webkit-mask-image:none;mask-image:none}
  .workspace-nav-item{flex-direction:column;justify-content:center;gap:2px;min-width:0;padding:8px 2px;font-size:12px;text-align:center}
  .workspace-nav .sidebar-label{display:none}
}
`;
