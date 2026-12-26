/**
 * Plan card on the Account page. It stays hidden unless the server reports a plan.
 * Keep it free of template literals: it is embedded in a template string.
 */
export const DASHBOARD_PLAN_SCRIPT = String.raw`
    let accountPlan = null;
    let planNotice = '';
    let planBusy = false;

    function renderPlanCard() {
      if (!accountPlan) return '';
      const pro = accountPlan.tier === 'pro';
      const devices = n => n + ' device' + (n === 1 ? '' : 's');
      const until = pro && accountPlan.expiresAt ? new Date(accountPlan.expiresAt) : null;
      const button = (kind, label, style) => '<button type="button" class="btn ' + style + '" onclick="openPaymentPage(\'' + kind + '\')"' + (planBusy ? ' disabled' : '') + '>' + label + '</button>';
      return '<section class="card" style="margin-bottom:18px" aria-labelledby="planHeading">' +
        '<h2 id="planHeading">' + (pro ? 'Pro plan' : 'Free plan') + '</h2>' +
        '<p>' + accountPlan.devicesUsed + ' of ' + devices(accountPlan.deviceLimit) + ' used.' +
        (until && !Number.isNaN(until.getTime()) ? ' Current period ends ' + escapeHtml(until.toLocaleDateString()) + '.' : '') + '</p>' +
        (accountPlan.devicesUsed > accountPlan.deviceLimit ? '<p class="device-scope-note">Your devices stay connected. Remove some before you add a new one.</p>' : '') +
        (accountPlan.upgradeLimit ? '<p class="device-scope-note">Pro allows up to ' + devices(accountPlan.upgradeLimit) + '. You choose monthly or yearly billing and see the price before you pay.</p>' : '') +
        (planNotice ? '<p class="device-scope-note" role="alert">' + escapeHtml(planNotice) + '</p>' : '') +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">' +
        (accountPlan.upgradeLimit ? button('checkout', 'Upgrade to Pro', 'btn-primary') : '') +
        button('portal', pro ? 'Manage or cancel' : 'Billing history', 'btn-outline') +
        '</div></section>';
    }

    function renderPlanDeletionNote() {
      return accountPlan && accountPlan.tier === 'pro' && accountPlan.expiresAt
        ? '<p class="device-scope-note"><strong>Cancel your subscription first.</strong> Deleting this account does not stop payments.</p>'
        : '';
    }

    async function loadPlan() {
      try {
        const res = await fetch('/api/dashboard/plan', { cache: 'no-store' });
        accountPlan = res.ok ? (await res.json()).plan : null;
      } catch {
        accountPlan = null;
      }
    }

    async function openPaymentPage(kind) {
      if (planBusy) return;
      const show = () => {
        const target = document.getElementById('tabContent');
        if (activeTab === 'usage' && target) target.innerHTML = renderUsagePanel();
      };
      planBusy = true;
      planNotice = '';
      show();
      try {
        const res = await fetch('/api/dashboard/plan/' + kind, {
          method: 'POST', cache: 'no-store', headers: { 'X-SSH-MCP-Dashboard': '1' }
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || typeof body.url !== 'string') throw new Error(typeof body.error === 'string' ? body.error : '');
        window.location.assign(body.url);
      } catch (error) {
        planNotice = (error && error.message) || 'Billing is not available right now. Try again later.';
      }
      planBusy = false;
      show();
    }
`;
