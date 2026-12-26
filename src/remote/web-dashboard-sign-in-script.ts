/**
 * Sign-in methods card on the Account page. The server checks the session, its age
 * and the provider answer; this script only starts the change and shows the result.
 * Keep it free of template literals: it is embedded in a template string.
 */
export const DASHBOARD_SIGN_IN_SCRIPT = String.raw`
    const SIGN_IN_NAMES = { google: 'Google', github: 'GitHub' };
    const SIGN_IN_RESULTS = {
      connected: 'Sign-in connected. You can now use either one to open this account.',
      cancelled: 'Nothing was changed.',
      expired: 'Your session changed before this finished. Try again.',
      'in-use': 'That sign-in already has its own account with devices, AI connections or a paid plan. To use one account for both, sign in to the one you want to keep and connect the other from there. The other account must be empty: remove its devices and AI connections and cancel its plan first.',
      unavailable: 'That sign-in cannot be used here.',
      retry: 'We could not check that sign-in right now. Try again in a few minutes.',
      failed: 'Could not connect that sign-in. Try again.'
    };
    let signInNotice = '';
    let signInAgain = false;
    let signInBusy = false;
    let signInDisconnecting = '';

    function showSignInMethods() {
      const target = document.getElementById('tabContent');
      if (activeTab === 'usage' && target) target.innerHTML = renderUsagePanel();
    }

    function renderSignInMethodsCard() {
      const methods = (currentUser && currentUser.signInMethods) || [];
      const main = methods.find(method => method.main);
      const available = ['google', 'github'].filter(provider =>
        AUTH_PROVIDERS[provider] || methods.some(method => method.provider === provider));
      if (!main || available.length < 2) return '';
      const button = (action, provider, label, style) => '<button type="button" class="btn btn-sm ' + style + '" onclick="' + action + '(\'' + provider + '\')"' + (signInBusy ? ' disabled' : '') + '>' + label + '</button>';
      const rows = available.map(provider => {
        const method = methods.find(item => item.provider === provider);
        const name = SIGN_IN_NAMES[provider];
        let action = '';
        if (!method) action = button('connectSignIn', provider, 'Connect ' + name, 'btn-primary');
        else if (method.main) action = '<span class="device-scope-note" style="margin:0">Main sign-in</span>';
        else if (signInDisconnecting === provider) {
          action = button('disconnectSignIn', provider, 'Yes, disconnect', 'btn-danger') + button('askDisconnectSignIn', '', 'Cancel', 'btn-outline');
        } else action = button('askDisconnectSignIn', provider, 'Disconnect', 'btn-outline');
        const detail = !method ? 'Not connected'
          : signInDisconnecting === provider ? 'Signing in with ' + name + ' will no longer open this account.'
          : method.label || 'Connected';
        return '<li style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;justify-content:space-between;padding:12px 0;border-top:1px solid var(--border-soft)">' +
          '<span style="min-width:0;overflow-wrap:anywhere"><strong>' + name + '</strong><br><span class="device-scope-note" style="margin:0">' + escapeHtml(detail) + '</span></span>' +
          '<span style="display:flex;gap:8px;flex-wrap:wrap">' + action + '</span></li>';
      }).join('');
      const missing = available.some(provider => !methods.some(method => method.provider === provider));
      return '<section class="card" style="margin-bottom:18px" aria-labelledby="signInHeading">' +
        '<h2 id="signInHeading">Sign-in methods</h2>' +
        '<p class="device-scope-note">' + (missing
          ? 'Connect a second sign-in to reach the same devices and plan with either one. If it already has its own account here, that account must be empty and is removed.'
          : 'Both sign-ins open this account.') + '</p>' +
        (signInNotice ? '<p class="device-scope-note" role="status">' + escapeHtml(signInNotice) + '</p>' : '') +
        (signInAgain ? '<p><a class="btn btn-primary btn-sm" href="/auth/login/' + main.provider + '?next=account">Sign in with ' + SIGN_IN_NAMES[main.provider] + ' again</a></p>' : '') +
        '<ul style="list-style:none;margin:0;padding:0">' + rows + '</ul></section>';
    }

    function renderDeviceAccountNote() {
      const methods = currentUser.signInMethods || [];
      if (methods.length > 1) return '';
      const other = currentUser.provider === 'github' ? 'google' : 'github';
      return '<p class="device-scope-note" role="note">Showing devices for your ' + SIGN_IN_NAMES[currentUser.provider === 'github' ? 'github' : 'google'] + ' account.' +
        (AUTH_PROVIDERS[other] ? ' To use the same account with ' + SIGN_IN_NAMES[other] + ', connect it under <button type="button" style="background:none;border:0;padding:0;font:inherit;color:inherit;text-decoration:underline;cursor:pointer" onclick="switchTab(\'usage\')">Account</button>.' : '') + '</p>';
    }

    function askDisconnectSignIn(provider) {
      signInDisconnecting = provider;
      signInNotice = '';
      showSignInMethods();
    }

    async function changeSignIn(provider, method) {
      if (signInBusy) return;
      signInBusy = true;
      signInNotice = '';
      signInAgain = false;
      showSignInMethods();
      try {
        const res = await fetch('/api/dashboard/account/sign-in-methods/' + provider, {
          method: method, cache: 'no-store', headers: { 'X-SSH-MCP-Dashboard': '1' }
        });
        const body = await res.json().catch(() => ({}));
        if (body.code === 'recent_sign_in_required') {
          signInAgain = true;
          signInNotice = 'To protect your account, sign in again before you add another sign-in.';
        } else if (!res.ok) {
          signInNotice = typeof body.error === 'string' ? body.error : SIGN_IN_RESULTS.failed;
        } else if (method === 'POST') {
          window.location.assign(body.url);
          return;
        } else {
          currentUser.signInMethods = body.signInMethods;
          signInNotice = SIGN_IN_NAMES[provider] + ' was disconnected.';
        }
      } catch {
        signInNotice = 'Could not reach the service. Check your connection and try again.';
      }
      signInBusy = false;
      signInDisconnecting = '';
      showSignInMethods();
    }

    function connectSignIn(provider) { return changeSignIn(provider, 'POST'); }
    function disconnectSignIn(provider) { return changeSignIn(provider, 'DELETE'); }

    /** Show the result once and drop it from the address, so a reload does not repeat it. */
    function readSignInResult(search) {
      const result = new URLSearchParams(search).get('sign_in');
      if (!result) return;
      signInNotice = Object.hasOwn(SIGN_IN_RESULTS, result) ? SIGN_IN_RESULTS[result] : '';
      window.history?.replaceState?.(null, '', '/dashboard');
    }
`;
