/** Device hierarchy (computer → browser profiles) and compact owner account detail. */
export const HIERARCHY_STYLES = `
/* Device hierarchy: a computer owns its browser profiles. Profiles sit on a rail under the computer,
   as smaller cards, with their own header and an obvious "Add browser" button. */
.linked-browsers{display:grid;gap:12px;margin:0 24px 20px 46px;padding:2px 0 0 20px;border-left:2px solid #25324a}
.linked-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.linked-title{display:inline-flex;align-items:center;gap:8px;color:#9fb2cc;font-size:12px;font-weight:700;letter-spacing:.07em;text-transform:uppercase}
.linked-count{display:inline-grid;place-items:center;min-width:20px;height:20px;padding:0 6px;border-radius:999px;background:#1a2438;color:#b7d4ff;font-size:11px;letter-spacing:0}
.linked-actions{display:inline-flex;gap:8px;align-items:center;flex-wrap:wrap}
.linked-actions a.btn{display:inline-flex;align-items:center;text-decoration:none}
.linked-empty{margin:0;color:#8ea0b8;font-size:13px}
.linked-list{display:grid;gap:8px}
.linked-browsers .device-entry{border:1px solid #1e2738;border-radius:12px;background:#0e131c}
.linked-browsers .device-entry:last-child{border-bottom:1px solid #1e2738}
.linked-browsers .device-entry::before{content:"";position:absolute;left:-22px;top:28px;width:20px;border-top:2px solid #25324a}
.linked-browsers .device-controls>summary.device-row{min-height:56px;padding:12px 16px}
.linked-browsers .device-icon{width:36px;height:36px;font-size:15px;border-radius:10px}
.linked-browsers .device-name{font-size:14px}
.device-entry.is-browser .device-icon{color:#8bd0b0;border-color:#244036;background:#101d1a}
.device-icon svg{width:22px;height:22px;display:block}
.linked-browsers .device-icon svg{width:19px;height:19px}
.device-icon{background:linear-gradient(160deg,#18233a,#121a2b);border-color:#243453;color:#8ebdff}
.device-entry.is-browser .device-icon{background:linear-gradient(160deg,#14271f,#0f1d18);border-color:#244036;color:#7fd4aa}
.btn-quiet-danger{background:transparent;border:1px solid transparent;color:#ff9aab}
.btn-quiet-danger:hover{background:#2a1219;border-color:#6b2636;color:#ffc2cd}
.device-entry > details.device-offline-tip{background:#0f141d;border-top:1px solid #1e2738;color:#b9c6d9}
.device-entry > details.device-offline-tip > summary{color:#9fb2cc;font-size:12px}
@media(max-width:640px){.linked-browsers{margin:0 12px 16px 22px;padding-left:12px}.linked-browsers .device-entry::before{left:-14px;width:12px}}

/* Owner account detail: compact summary first, long tables and the danger zone behind disclosures. */
.admin-detail{padding:16px 20px;margin-bottom:16px}
.admin-detail-head{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap}
.admin-detail-head h3{margin:0 0 4px;font-size:17px}
.admin-detail-facts{display:flex;flex-wrap:wrap;gap:8px 22px;margin:12px 0 4px;padding:0;list-style:none}
.admin-detail-facts li{display:grid;gap:2px;font-size:12px;color:var(--text-secondary)}
.admin-detail-facts strong{color:#f1f5f9;font-size:16px;font-variant-numeric:tabular-nums}
.admin-detail details{border-top:1px solid #1e2430;margin-top:10px;padding-top:6px}
.admin-detail details>summary{cursor:pointer;min-height:36px;display:flex;align-items:center;color:#cbd5e1;font-weight:650;font-size:13px}
.admin-detail details.danger>summary{color:#ff9aab}

`;
