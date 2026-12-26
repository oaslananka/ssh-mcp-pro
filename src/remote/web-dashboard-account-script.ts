/**
 * Signed-in account deletion controls. The server re-checks the session and
 * typed confirmation; this script only collects that confirmation.
 * Keep it free of template literals: it is embedded in a template string.
 */
export const DASHBOARD_ACCOUNT_SCRIPT = `
    let accountDeleteBusy = false;
    let accountDeleteNotice = '';

    function accountConfirmLabel() {
      if (!currentUser) return '';
      return currentUser.accountLabel || currentUser.email || currentUser.displayName || '';
    }

    function renderAccountDeleteCard() {
      const label = accountConfirmLabel();
      const open = accountDeleteBusy || accountDeleteNotice;
      return '<details class="card account-delete" style="margin-top:18px"' + (open ? ' open' : '') + '>' +
        '<summary>Delete this account</summary>' +
        '<p class="device-scope-note">Removes this account, its devices, AI connections and activity for good. This cannot be undone. Type <code>' + escapeHtml(label) + '</code> to confirm.</p>' +
        renderPlanDeletionNote() +
        (accountDeleteNotice ? '<p class="device-scope-note" role="status">' + escapeHtml(accountDeleteNotice) + '</p>' : '') +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
        '<input id="accountDeleteConfirm" class="input" style="min-width:240px;flex:1" autocomplete="off" aria-label="Type the account name to confirm" placeholder="' + escapeHtml(label) + '">' +
        '<button type="button" class="btn btn-danger btn-sm" onclick="deleteOwnAccount()"' + (accountDeleteBusy ? ' disabled' : '') + '>Delete permanently</button>' +
        '</div></details>';
    }

    function deleteOwnAccount() {
      if (accountDeleteBusy) return;
      const input = document.getElementById('accountDeleteConfirm');
      const confirm = input ? input.value : '';
      if (confirm !== accountConfirmLabel()) {
        accountDeleteNotice = 'Type the account name exactly to confirm deletion.';
        if (activeTab === 'usage') {
          const target = document.getElementById('tabContent');
          if (target) target.innerHTML = renderUsagePanel();
        }
        return;
      }
      accountDeleteBusy = true;
      accountDeleteNotice = '';
      fetch('/api/dashboard/account/delete', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
        body: JSON.stringify({ confirm: confirm })
      }).then(function (res) {
        return res.json().then(function (body) { return { ok: res.ok, body: body }; });
      }).then(function (result) {
        if (!result.ok) {
          accountDeleteBusy = false;
          accountDeleteNotice = (result.body && result.body.error) || 'Could not delete this account.';
          if (activeTab === 'usage') {
            const target = document.getElementById('tabContent');
            if (target) target.innerHTML = renderUsagePanel();
          }
          return;
        }
        window.location.assign('/');
      }).catch(function () {
        accountDeleteBusy = false;
        accountDeleteNotice = 'Could not delete this account.';
        if (activeTab === 'usage') {
          const target = document.getElementById('tabContent');
          if (target) target.innerHTML = renderUsagePanel();
        }
      });
    }
`;
