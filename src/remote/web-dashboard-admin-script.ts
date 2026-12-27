/**
 * Owner-only account administration panel. The server enforces owner access on
 * every /api/dashboard/admin route; this script only renders what it returns.
 * Keep it free of template literals: it is embedded in a template string.
 */
export const DASHBOARD_ADMIN_SCRIPT = `
    let adminOverview = null;
    let adminUsers = [];
    let adminTotal = 0;
    let adminOffset = 0;
    let adminQuery = '';
    let adminLoaded = false;
    let adminError = '';
    let adminDetail = null;
    let adminNotice = '';
    let adminBusy = false;
    let adminSearchTimer = 0;
    let adminListBusy = false;
    let adminRequestSeq = 0;
    let adminCheckedAt = '';
    const ADMIN_PAGE_SIZE = 25;

    function adminDate(value) {
      if (!value) return 'Never';
      try { return new Date(value).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }); } catch (e) { return String(value); }
    }

    function adminProvider(provider) {
      return provider === 'github' ? 'GitHub' : provider === 'google' ? 'Google' : String(provider || '');
    }

    function adminDay(value) {
      if (!value) return 'Never';
      try { return new Date(value).toLocaleDateString('en-GB', { dateStyle: 'medium' }); } catch (e) { return String(value); }
    }

    function adminRequest(url, method, body) {
      const headers = { 'X-SSH-MCP-Dashboard': '1' };
      const init = { method: method || 'GET', cache: 'no-store', headers: headers };
      if (body) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
      return fetch(url, init).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) throw new Error(data.error || 'Request failed');
          return data;
        });
      });
    }

    function setAdminListBusy(on) {
      adminListBusy = on;
      const box = document.getElementById('adminAccounts');
      if (!box) return;
      box.style.opacity = on ? '0.55' : '';
      box.style.pointerEvents = on ? 'none' : '';
      box.setAttribute('aria-busy', String(on));
    }

    // The account list is requested on every page or search change; the service
    // totals only on the first load and on Refresh, so paging stays fast.
    function loadAdmin(withOverview) {
      if (!currentUser || !currentUser.serviceOwner) return Promise.resolve();
      adminError = '';
      const seq = ++adminRequestSeq;
      const query = '?query=' + encodeURIComponent(adminQuery) + '&limit=' + ADMIN_PAGE_SIZE + '&offset=' + adminOffset;
      const jobs = [adminRequest('/api/dashboard/admin/users' + query)];
      if (withOverview === true || !adminOverview) jobs.push(adminRequest('/api/dashboard/usage'));
      if (adminLoaded) setAdminListBusy(true);
      return Promise.all(jobs).then(function (results) {
        if (seq !== adminRequestSeq) return;
        adminUsers = results[0].users || [];
        adminTotal = results[0].total || 0;
        if (results[1]) {
          adminOverview = results[1];
          adminCheckedAt = new Date().toLocaleTimeString();
        }
        adminLoaded = true;
        adminListBusy = false;
        refreshAdminPanel();
      }).catch(function (error) {
        if (seq !== adminRequestSeq) return;
        adminListBusy = false;
        adminError = error.message || 'Could not load accounts';
        refreshAdminPanel();
      });
    }

    function refreshAdmin(button) {
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = 'Checking…';
      loadAdmin(true);
    }

    function refreshAdminPanel() {
      const target = document.getElementById('tabContent');
      if (activeTab === 'admin' && target) target.innerHTML = renderAdminPanel();
    }

    function adminSearchInput(value) {
      adminQuery = value;
      adminOffset = 0;
      clearTimeout(adminSearchTimer);
      adminSearchTimer = setTimeout(function () {
        loadAdmin().then(function () {
          const input = document.getElementById('adminSearch');
          if (input) { input.focus(); input.setSelectionRange(value.length, value.length); }
        });
      }, 300);
    }

    function adminPage(delta) {
      if (adminListBusy) return;
      const next = Math.max(0, adminOffset + delta * ADMIN_PAGE_SIZE);
      if (next === adminOffset || next >= Math.max(adminTotal, 1)) return;
      adminOffset = next;
      loadAdmin().then(function () {
        const box = document.getElementById('adminAccounts');
        if (box && box.scrollIntoView) box.scrollIntoView({ block: 'start' });
      });
    }

    function openAdminUser(id, keepNotice) {
      if (!keepNotice) adminNotice = '';
      adminRequest('/api/dashboard/admin/users/' + encodeURIComponent(id)).then(function (detail) {
        adminDetail = detail;
      }).catch(function (error) {
        adminNotice = error.message;
      }).then(function () {
        refreshAdminPanel();
        const card = document.getElementById('adminDetail');
        if (card && card.scrollIntoView) card.scrollIntoView({ block: 'nearest' });
      });
    }

    function closeAdminUser() {
      adminDetail = null;
      adminNotice = '';
      refreshAdminPanel();
    }

    function adminAction(action) {
      if (!adminDetail || adminBusy) return;
      const body = {};
      if (action === 'suspend') {
        const reason = document.getElementById('adminReason');
        body.reason = reason ? reason.value : '';
      }
      if (action === 'delete') {
        const confirmInput = document.getElementById('adminConfirm');
        body.confirm = confirmInput ? confirmInput.value : '';
        if (body.confirm !== adminDetail.label) {
          adminNotice = 'Type the account name exactly to confirm deletion.';
          refreshAdminPanel();
          return;
        }
      }
      adminBusy = true;
      const id = adminDetail.id;
      adminRequest('/api/dashboard/admin/users/' + encodeURIComponent(id) + '/' + action, 'POST', body).then(function () {
        adminNotice = action === 'delete' ? 'Account and its data were deleted.' : action === 'suspend' ? 'Account suspended. Sign-in and API access are blocked.' : 'Account restored.';
        if (action === 'delete') adminDetail = null;
        adminBusy = false;
        return loadAdmin().then(function () {
          if (action !== 'delete') openAdminUser(id, true);
        });
      }).catch(function (error) {
        adminBusy = false;
        adminNotice = error.message;
        refreshAdminPanel();
      });
    }

    function renderAdminDetail() {
      const d = adminDetail;
      if (!d) return adminNotice ? '<p class="device-scope-note" role="status">' + escapeHtml(adminNotice) + '</p>' : '';
      const suspended = !!d.suspendedAt;
      const isSelf = currentUser && d.id === currentUser.id;
      const rows = (d.deviceList || []).map(function (device) {
        return '<tr><td class="acct" data-label="Device">' + escapeHtml(device.alias) + '</td><td data-label="Status">' + escapeHtml(device.status) + '</td><td data-label="Profile">' + escapeHtml(device.profile) + '</td><td class="nowrap" data-label="Last seen">' + escapeHtml(adminDate(device.lastSeenAt)) + '</td></tr>';
      }).join('') || '<tr><td colspan="4">No devices</td></tr>';
      const events = (d.recentEvents || []).map(function (event) {
        const cls = event.severity === 'warn' ? 'badge-warn' : event.severity === 'error' ? 'badge-danger' : 'badge-blue';
        return '<tr><td class="nowrap" data-label="When">' + escapeHtml(adminDate(event.createdAt)) + '</td><td class="acct" data-label="Event">' + escapeHtml(String(event.eventType).replace(/_/g, ' ')) + '</td><td data-label="Severity"><span class="badge ' + cls + '">' + escapeHtml(event.severity) + '</span></td></tr>';
      }).join('') || '<tr><td colspan="3">No activity</td></tr>';
      const controls = isSelf
        ? '<p class="device-scope-note">This is your own account. It cannot be suspended or deleted here.</p>'
        : '<div style="display:grid;gap:14px;margin-top:18px">' +
          (suspended
            ? '<div><button type="button" class="btn btn-primary btn-sm" onclick="adminAction(\\'unsuspend\\')"' + (adminBusy ? ' disabled' : '') + '>Restore access</button></div>'
            : '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><input id="adminReason" class="input" style="min-width:240px;flex:1" maxlength="200" placeholder="Reason (optional, visible only to you)" aria-label="Suspension reason"><button type="button" class="btn btn-outline btn-sm" onclick="adminAction(\\'suspend\\')"' + (adminBusy ? ' disabled' : '') + '>Suspend account</button></div>') +
          '<div style="border-top:1px solid #1e2430;padding-top:14px"><strong>Delete account and data</strong><p class="device-scope-note" style="margin:6px 0 10px">Permanently removes this account, its devices, AI connections and activity. This cannot be undone. Type <code>' + escapeHtml(d.label) + '</code> to confirm.</p>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><input id="adminConfirm" class="input" style="min-width:240px;flex:1" autocomplete="off" aria-label="Type the account name to confirm" placeholder="' + escapeHtml(d.label) + '"><button type="button" class="btn btn-danger btn-sm" onclick="adminAction(\\'delete\\')"' + (adminBusy ? ' disabled' : '') + '>Delete permanently</button></div></div></div>';
      const dangerZone = isSelf ? controls : '<details class="danger"><summary>Suspend or delete this account</summary>' + controls + '</details>';
      return '<section class="card admin-detail" id="adminDetail">' +
        '<div class="admin-detail-head"><div><h3>' + escapeHtml(d.label) + '</h3>' +
        '<p class="device-scope-note" style="margin:0">' + escapeHtml(adminProvider(d.provider)) + ' · joined ' + escapeHtml(adminDate(d.createdAt)) + ' · last sign-in ' + escapeHtml(adminDate(d.lastLoginAt)) + '</p></div>' +
        '<div style="display:flex;gap:8px;align-items:center">' + (suspended ? '<span class="badge badge-warn">Suspended</span>' : '<span class="badge badge-blue">Active</span>') + '<button type="button" class="btn btn-outline btn-sm" onclick="closeAdminUser()">Close</button></div></div>' +
        (suspended ? '<p class="device-scope-note">Suspended ' + escapeHtml(adminDate(d.suspendedAt)) + (d.suspendedReason ? ' · ' + escapeHtml(d.suspendedReason) : '') + '</p>' : '') +
        (adminNotice ? '<p class="device-scope-note" role="status">' + escapeHtml(adminNotice) + '</p>' : '') +
        '<ul class="admin-detail-facts"><li>Devices<strong>' + d.devices + '</strong></li>' +
        '<li>Connected AI apps<strong>' + d.activeAiConnections + '</strong></li>' +
        '<li>Tool calls · 30 days<strong>' + d.actionsLast30Days + '</strong></li>' +
        '<li>All time<strong>' + d.actions + '</strong></li>' +
        '<li>Last action<strong style="font-size:14px">' + escapeHtml(adminDate(d.lastActionAt)) + '</strong></li></ul>' +
        '<details><summary>Devices (' + (d.deviceList || []).length + ')</summary><div class="usage-table-wrap"><table class="usage-table admin-table"><thead><tr><th>Device</th><th>Status</th><th>Profile</th><th>Last seen</th></tr></thead><tbody>' + rows + '</tbody></table></div></details>' +
        '<details><summary>Recent activity (' + (d.recentEvents || []).length + ')</summary><div class="usage-table-wrap"><table class="usage-table admin-table"><thead><tr><th>When</th><th>Event</th><th>Severity</th></tr></thead><tbody>' + events + '</tbody></table></div></details>' +
        dangerZone + '</section>';
    }

    const ADMIN_SETUP_STEPS = [
      ['step_shown', 'Asked to add a computer'],
      ['step_skipped', 'Skipped that step'],
      ['step_connected', 'Continued with a computer'],
      ['installer_windows', 'Downloaded the installer: Windows'],
      ['installer_unix', 'Downloaded the installer: Linux or macOS'],
      ['approval_opened', 'Opened the approval page'],
      ['approved', 'Approved a computer or created a command'],
      ['connected', 'Computer set up']
    ];
    const ADMIN_SETUP_PROBLEMS = [
      ['folder_permissions', 'folder open to other accounts'],
      ['folder_create', 'folder could not be written'],
      ['folder_timeout', 'folder check timed out'],
      ['service_unreachable', 'no connection to the service'],
      ['service_refused', 'refused by the service'],
      ['approval_expired', 'approval expired'],
      ['agent_unreachable', 'browser could not reach the agent'],
      ['agent_timeout', 'agent did not answer'],
      ['browser_blocked', 'blocked by the browser'],
      ['unknown', 'other reason']
    ];

    function renderAdminSetup(setup, n) {
      if (!setup) return '';
      const row = function (key, label) {
        return '<tr><td class="acct" data-label="Step">' + escapeHtml(label) + '</td><td class="num" data-label="7 days">' + n(setup.last7Days[key]) + '</td><td class="num" data-label="30 days">' + n(setup.last30Days[key]) + '</td></tr>';
      };
      const problems = ADMIN_SETUP_PROBLEMS.filter(function (item) { return setup.last30Days['failed_' + item[0]]; });
      return '<section class="card" style="margin-top:16px"><h3 style="margin:0">Adding a computer</h3>' +
        '<p class="device-scope-note" style="margin:6px 0 0">Daily totals without accounts. One person can count more than once.</p>' +
        '<div class="usage-table-wrap"><table class="usage-table admin-table"><thead><tr><th>Step</th><th class="num">7 days</th><th class="num">30 days</th></tr></thead><tbody>' +
        ADMIN_SETUP_STEPS.map(function (item) { return row(item[0], item[1]); }).join('') +
        problems.map(function (item) { return row('failed_' + item[0], 'Stopped: ' + item[1]); }).join('') +
        '</tbody></table></div></section>';
    }

    function renderAdminPanel() {
      if (!currentUser || !currentUser.serviceOwner) return '<div class="card" role="alert">Owner access required.</div>';
      if (adminError) return '<div class="card feedback-error" role="alert"><h2>Could not load accounts</h2><p>' + escapeHtml(adminError) + '</p><button type="button" class="btn btn-primary" onclick="loadAdmin(true)">Retry</button></div>';
      if (!adminLoaded) return '<div class="card" role="status">Loading accounts…</div>';
      const n = function (value) { return new Intl.NumberFormat('en-US').format(Number(value || 0)); };
      const su = adminOverview || {};
      const stats = [
        ['Registered accounts', su.registeredUsers, 'Accounts are not unique people'],
        ['Enrolled devices', su.registeredAgents, 'Online and offline agents'],
        ['Tool calls · 7 days', su.actionsLast7Days, 'Recorded agent actions'],
        ['Tool calls · on record', su.totalActions, 'Not OAuth clients or login events']
      ].map(function (item) {
        return '<div class="usage-stat"><div class="stat-label">' + escapeHtml(item[0]) + '</div><strong>' + n(item[1]) + '</strong><small>' + escapeHtml(item[2]) + '</small></div>';
      }).join('');
      const rows = adminUsers.map(function (user) {
        const status = user.suspendedAt ? '<span class="badge badge-warn">Suspended</span>' : '<span class="badge badge-blue">Active</span>';
        return '<tr tabindex="0" title="Open account" onclick="openAdminUser(\\'' + escapeHtml(user.id) + '\\')" onkeydown="if(event.key===\\'Enter\\')openAdminUser(\\'' + escapeHtml(user.id) + '\\')">' +
          '<td class="acct" data-label="Account">' + escapeHtml(user.label) + '<small>' + escapeHtml(adminProvider(user.provider)) + '</small></td><td data-label="Status">' + status + '</td><td class="num" data-label="Devices">' + n(user.devices) + '</td><td class="num" data-label="Tool calls">' + n(user.actions) + '</td><td class="nowrap" data-label="Last sign-in">' + escapeHtml(adminDay(user.lastLoginAt)) + '</td><td class="nowrap" data-label="Joined">' + escapeHtml(adminDay(user.createdAt)) + '</td></tr>';
      }).join('') || '<tr><td colspan="6">No accounts match your search.</td></tr>';
      const first = adminTotal === 0 ? 0 : adminOffset + 1;
      const last = Math.min(adminTotal, adminOffset + adminUsers.length);
      return '<section class="usage-head"><p class="device-scope-note" style="margin:0">Command output and file contents are never shown.</p>' +
        '<div class="refresh-group"><span role="status">' + (adminCheckedAt ? 'Checked at ' + escapeHtml(adminCheckedAt) : '') + '</span><button class="btn btn-outline btn-sm" type="button" onclick="refreshAdmin(this)">Refresh</button></div></section>' +
        '<div class="usage-grid">' + stats + '</div>' + renderAdminDetail() +
        '<section class="card" id="adminAccounts" style="margin-top:16px"><div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center"><h3 style="margin:0">Accounts</h3>' +
        '<input id="adminSearch" class="input" type="search" style="flex:0 1 260px;min-width:min(260px,100%)" placeholder="Search by email, name or ID" aria-label="Search accounts" value="' + escapeHtml(adminQuery) + '" oninput="adminSearchInput(this.value)"></div>' +
        '<div class="usage-table-wrap"><table class="usage-table admin-table"><thead><tr><th>Account</th><th>Status</th><th class="num">Devices</th><th class="num">Tool calls</th><th>Last sign-in</th><th>Joined</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-top:12px"><span class="device-scope-note" style="margin:0">' + first + '–' + last + ' of ' + n(adminTotal) + '</span>' +
        '<span><button type="button" class="btn btn-outline btn-sm" onclick="adminPage(-1)"' + (adminOffset === 0 ? ' disabled' : '') + '>Previous</button> <button type="button" class="btn btn-outline btn-sm" onclick="adminPage(1)"' + (adminOffset + ADMIN_PAGE_SIZE >= adminTotal ? ' disabled' : '') + '>Next</button></span></div></section>' + renderAdminSetup(su.setup, n);
    }
`;
