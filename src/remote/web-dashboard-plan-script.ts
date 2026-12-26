/**
 * Plan card on the Account page. It stays hidden unless the server reports a plan.
 * Keep it free of template literals: it is embedded in a template string.
 */
export const DASHBOARD_PLAN_SCRIPT = String.raw`
    let accountPlan = null;
    let planNotice = '';
    let planBusy = false;

    /** Service owners get the same screens as everyone else plus this one line. */
    function planOwnerNote() {
      if (!accountPlan || !accountPlan.unlimited) return '';
      return '<p class="device-scope-note"><strong>You run this service, so the device limit does not apply to you.</strong> ' +
        (accountPlan.ownersOnly ? 'Other accounts do not see plans or payments yet.' : 'Other accounts see the same screen without this note.') + '</p>';
    }

    function renderPlanCard() {
      if (!accountPlan) return '';
      const pro = accountPlan.tier === 'pro';
      const devices = n => n + ' device' + (n === 1 ? '' : 's');
      const until = pro && accountPlan.expiresAt ? new Date(accountPlan.expiresAt) : null;
      const button = (kind, label, style) => '<button type="button" class="btn ' + style + '" onclick="openPaymentPage(\'' + kind + '\')"' + (planBusy ? ' disabled' : '') + '>' + label + '</button>';
      return '<section class="card" style="margin-bottom:18px" aria-labelledby="planHeading">' +
        '<h2 id="planHeading">' + (pro ? 'Pro plan' : 'Free plan') + '</h2>' +
        '<p>' + accountPlan.devicesUsed + ' of ' + devices(accountPlan.deviceLimit) + ' used.' +
        (until && !Number.isNaN(until.getTime()) ? (accountPlan.cancelled ? ' Cancelled: Pro stays active until ' : ' Current period ends ') + escapeHtml(until.toLocaleDateString()) + '.' : '') + '</p>' +
        (accountPlan.devicesUsed > accountPlan.deviceLimit ? '<p class="device-scope-note">Your devices stay connected. Remove some before you add a new one.</p>' : '') +
        (accountPlan.upgradeLimit ? '<p class="device-scope-note">Pro allows up to ' + devices(accountPlan.upgradeLimit) + '. You choose monthly or yearly billing and see the price before you pay.</p>' : '') +
        planOwnerNote() +
        (planNotice ? '<p class="device-scope-note" role="alert">' + escapeHtml(planNotice) + '</p>' : '') +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">' +
        (accountPlan.upgradeLimit ? button('checkout', 'Upgrade to Pro', 'btn-primary') : '') +
        button('portal', !pro ? 'Billing history' : accountPlan.cancelled ? 'Manage plan' : 'Manage or cancel', 'btn-outline') +
        '</div></section>';
    }

    function renderPlanDeletionNote() {
      return accountPlan && accountPlan.tier === 'pro' && accountPlan.expiresAt && !accountPlan.cancelled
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

    function showPlan() {
      const target = document.getElementById('tabContent');
      if (activeTab === 'usage' && target) target.innerHTML = renderUsagePanel();
    }

    /** Coming back proves nothing: wait until the billing service reports the purchase. */
    async function confirmPayment() {
      window.history?.replaceState?.(null, '', '/dashboard?setup=account');
      planBusy = true;
      planNotice = 'Confirming your payment…';
      for (let check = 0; check < 15; check++) {
        if (check) await new Promise(resolve => setTimeout(resolve, 4000));
        await loadPlan();
        if (accountPlan && accountPlan.tier === 'pro') break;
      }
      planBusy = false;
      planNotice = accountPlan && accountPlan.tier === 'pro'
        ? 'Pro is active. ' + (accountPlan.unlimited ? 'It allows up to ' : 'You can connect up to ') + accountPlan.deviceLimit + ' devices.'
        : 'Your payment is not confirmed yet. This can take a few minutes. Reload this page to check again before you pay a second time.';
      showPlan();
    }

    /** Says that the plan is full before someone installs the agent for nothing. */
    async function showDeviceLimit() {
      await loadPlan();
      const node = document.getElementById('deviceLimitNote');
      if (!node) return;
      const full = accountPlan && accountPlan.devicesUsed >= accountPlan.deviceLimit;
      node.innerHTML = !full ? '' : '<section class="card" style="max-width:620px;margin:0 auto 18px">' +
        '<h2>You have reached your device limit</h2>' +
        '<p>' + accountPlan.devicesUsed + ' of ' + accountPlan.deviceLimit + ' devices used. Remove one you no longer use before you connect another computer. Connecting a browser does not count.</p>' +
        planOwnerNote() +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">' +
        '<button type="button" class="btn btn-outline" onclick="switchTab(\'devices\')">Your devices</button>' +
        '<button type="button" class="btn btn-outline" onclick="switchTab(\'usage\')">See your plan</button></div></section>';
    }

    async function openPaymentPage(kind) {
      if (planBusy) return;
      planBusy = true;
      planNotice = '';
      showPlan();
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
      showPlan();
    }
`;
