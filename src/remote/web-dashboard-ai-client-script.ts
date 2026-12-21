export const DASHBOARD_AI_CLIENT_SCRIPT = `    function renderAiConnectionCards() {
      // Sort labels for discovery, but never equate self-reported names with identity.
      const renewable = aiConnectionsList.filter(connection =>
        connection.status === 'active' && Number(connection.renewableGrants) > 0)
        .sort((a, b) => a.clientName.localeCompare(b.clientName));
      const needsAttention = aiConnectionsList.filter(connection =>
        connection.status === 'active' && !(Number(connection.renewableGrants) > 0));
      const disconnected = aiConnectionsList.filter(connection => connection.status === 'revoked');
      const cards = renewable.length
        ? '<section aria-label="Active AI connections" class="ai-provider-list">' +
          renderAiProviderGroups(renewable) + '</section>'
        : '<section class="card ai-clients-empty"><h3>No renewable AI connections</h3>' +
          '<p>Finish authorization in your AI app or reconnect an existing integration. ' +
          'Previously issued short-lived access tokens may remain valid until expiry.</p></section>';
      return cards + (needsAttention.length ? renderAiConnectionsNeedingAttention(needsAttention) : '') +
        (disconnected.length ? renderDisconnectedAiConnections(disconnected) : '');
    }

    function renderAiProviderGroups(connections) {
      const groups = new Map();
      for (const connection of connections) {
        let name;
        switch (connection.providerGroup) {
          case 'chatgpt': name = 'ChatGPT'; break;
          case 'claude': name = 'Claude'; break;
          case 'google': name = 'Google'; break;
          default: name = connection.clientName;
        }
        const key = ['chatgpt', 'claude', 'google'].includes(connection.providerGroup)
          ? connection.providerGroup : 'connection:' + connection.id;
        if (!groups.has(key)) groups.set(key, { name, provider: connection.providerGroup, connections: [] });
        groups.get(key).connections.push(connection);
      }
      return Array.from(groups.values()).sort((a, b) => a.name.localeCompare(b.name)).map(group => {
        const count = group.connections.length;
        const renewable = group.connections.filter(c => Number(c.renewableGrants) > 0).length;
        const browserControl = group.connections.filter(c =>
          Array.isArray(c.scopes) && c.scopes.includes('browser:read') && c.scopes.includes('browser:control')).length;
        const browserReadOnly = group.connections.filter(c =>
          Array.isArray(c.scopes) && c.scopes.includes('browser:read') && !c.scopes.includes('browser:control')).length;
        const ofConnections = n => n === count ? (count === 1 ? '' : ' · all ' + count) : ' · ' + n + ' of ' + count + ' connections';
        const readinessLabel = browserControl > 0
          ? 'Browser read & control' + ofConnections(browserControl)
          : browserReadOnly > 0
            ? 'Browser read only' + ofConnections(browserReadOnly)
            : 'Device access only · no browser read scope';
        return '<details class="card ai-provider-group"><summary><span><strong>' +
          escapeHtml(group.name) + '</strong><small>' + count + (count === 1 ? ' connection' : ' connections') +
          ' · ' + renewable + ' renewable · ' + readinessLabel + '</small></span></summary>' +
          '<p class="ai-profile-note">Connections are grouped by recognized callback provider. Separate integrations, OAuth clients, and permissions remain independent and are never merged or auto-switched.</p>' +
          renderAiProviderDeviceControls(group) +
          '<div class="ai-connection-grid">' + group.connections.map(renderActiveAiConnection).join('') +
          '</div></details>';
      }).join('');
    }

    function renderAiProviderDeviceControls(group) {
      if (!['chatgpt', 'claude', 'google'].includes(group.provider) || group.connections.length < 2 ||
          group.connections.some(c => c.profileId) || devicesError) return '';
      const provider = group.provider;
      const all = group.connections.every(c => c.allDevices === true);
      const devices = devicesList.filter(d => d.status !== 'revoked');
      const choices = devices.map(d => {
        const checked = group.connections.every(c => c.allDevices === true || (c.deviceIds || []).includes(d.id));
        return '<label class="ai-device-choice"><input type="checkbox" data-group-device="' + provider + '" value="' +
          escapeHtml(d.id) + '"' + (checked ? ' checked' : '') + (all ? ' disabled' : '') +
          '><span><strong>' + escapeHtml(d.alias) + '</strong></span></label>';
      }).join('');
      return '<details class="ai-connection-history"><summary>Manage device access for all ' + group.connections.length +
        ' connections</summary><p>Only devices shared by every connection are initially selected. Saving replaces each connection’s device list. Independent tokens and scopes stay separate.</p>' +
        '<fieldset class="ai-device-fieldset"><legend>Shared device selection</legend>' +
        '<label class="ai-device-choice"><input type="checkbox" data-group-all="' + provider + '"' +
        (all ? ' checked' : '') + ' onchange="toggleProviderAllDevices(this.dataset.groupAll,this.checked)">' +
        '<span><strong>All my devices</strong><small>Includes future devices</small></span></label>' + choices +
        '</fieldset><button class="btn btn-primary btn-sm" type="button" data-provider="' + provider +
        '" onclick="saveProviderDevices(this.dataset.provider)">Apply to these connections</button></details>';
    }

    function toggleProviderAllDevices(provider, checked) {
      if (!['chatgpt', 'claude', 'google'].includes(provider)) return;
      document.querySelectorAll('[data-group-device="' + provider + '"]').forEach(input => { input.disabled = checked; });
    }

    async function saveProviderDevices(provider) {
      if (!['chatgpt', 'claude', 'google'].includes(provider) || devicesError) return;
      const connections = aiConnectionsList.filter(c => c.status === 'active' && Number(c.renewableGrants) > 0 && c.providerGroup === provider);
      if (connections.length < 2 || connections.some(c => c.profileId)) return;
      const all = document.querySelector('[data-group-all="' + provider + '"]')?.checked === true;
      const deviceIds = [...document.querySelectorAll('[data-group-device="' + provider + '"]:checked')].map(input => input.value);
      if (!window.confirm('Replace device access for these ' + connections.length + ' connections? This may grant access to additional devices' +
          (all ? ', including future devices' : '') + '. Older unbound sessions may need to reconnect.')) return;
      try {
        const res = await fetch('/api/dashboard/ai-provider-devices', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify({ provider, connectionIds: connections.map(c => c.id), ...(all ? {allDevices:true} : {deviceIds}) })
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || result.updated !== true || result.connectionCount !== connections.length) throw new Error('Update not confirmed');
        aiClientNotice = 'Device access saved for ' + connections.length + ' connections.';
      } catch {
        aiClientNotice = 'Could not confirm group update. Refresh and retry.';
      }
      await loadAiClients();
    }

    function renderAiConnectionsNeedingAttention(connections) {
      return '<details class="card ai-connection-history" id="aiConnectionAttention"><summary>' +
        'Connections needing attention (' + connections.length + ')</summary>' +
        '<p>Authorization may still be pending or an earlier grant may need renewal. ' +
        'These entries are not counted as renewable connections. Short-lived access tokens ' +
        'may remain valid until expiry. Disconnect an entry only if you no longer use it.</p>' +
        connections.map(connection => {
          const i = aiConnectionsList.indexOf(connection);
          const pending = Number(connection.pendingAuthorizations) > 0;
          const state = pending ? 'Authorization not yet completed' :
            connection.lastTokenAt ? 'Reconnect needed' : 'Setup never completed';
          return '<article class="ai-disconnected-row"><div class="ai-disconnected-info"><h3>' +
            escapeHtml(connection.clientName) + '</h3>' + renderAiHosts(connection) +
            '<small>' + escapeHtml(state) + ' · Connection ' +
            escapeHtml(connection.id.slice(-8)) + '</small></div>' +
            '<button type="button" class="btn btn-outline btn-sm" onclick="disconnectAiConnection(' +
            i + ')">Disconnect this entry</button></article>';
        }).join('') + '</details>';
    }

    function renderAiHosts(connection) {
      const hosts = connection.redirectHosts || [];
      if (!hosts.length) return '<small>Unverified client</small>';
      if (hosts.length === 1) return '<small class="ai-host-label">' + escapeHtml(hosts[0]) + '</small>';
      return '<details class="ai-host-details"><summary>Redirect hosts (' + hosts.length +
        ')</summary><ul>' + hosts.map(host => '<li>' + escapeHtml(host) + '</li>').join('') +
        '</ul></details>';
    }

    function renderActiveAiConnection(connection) {
      const i = aiConnectionsList.indexOf(connection);
      const selected = new Set(connection.deviceIds || []);
      const allDevices = connection.allDevices === true;
      const sameRegistration = typeof connection.clientId === 'string' && connection.clientId.length > 0
        ? aiConnectionsList.filter(other => other.status === 'active' &&
          Number(other.renewableGrants) > 0 && other.clientId === connection.clientId).length : 0;
      const allChoiceId = 'ai-connection-' + i + '-all';
      const allChoice = devicesError ? '' : '<label class="ai-device-choice ai-device-all" for="' + allChoiceId + '">' +
        '<input id="' + allChoiceId + '" type="checkbox" data-ai-all="' + i + '" ' + (allDevices ? 'checked ' : '') +
        'onchange="toggleAiAllDevices(' + i + ', this.checked)">' +
        '<span><strong>All my devices</strong><small>Includes devices you add later</small></span></label>';
      const choices = devicesError ? '<p role="alert">Devices unavailable. Refresh to retry.</p>' :
        devicesList.filter(device => device.status !== 'revoked').map(device => {
          const choiceId = 'ai-connection-' + i + '-' + device.id;
          return '<label class="ai-device-choice" for="' + escapeHtml(choiceId) + '">' +
            '<input id="' + escapeHtml(choiceId) + '" type="checkbox" data-ai-index="' + i +
            '" value="' + escapeHtml(device.id) + '" ' + (selected.has(device.id) ? 'checked ' : '') +
            (allDevices ? 'disabled ' : '') + '>' +
            '<span><strong>' + escapeHtml(device.alias) + '</strong><small>' +
            (device.isLiveConnected ? 'Online' : 'Offline') + ' · ' +
            escapeHtml(device.profile || 'Device') + '</small></span></label>';
        }).join('');
      const profilesList = typeof aiProfilesList !== 'undefined' && Array.isArray(aiProfilesList) ? aiProfilesList : [];
      const assignedProfile = connection.profileId
        ? profilesList.find(profile => profile.id === connection.profileId) : null;
      const profileSelect = profilesList.length
        ? '<label class="ai-profile-assign"><span>Shared profile</span><select aria-label="Shared profile for ' +
          escapeHtml(connection.clientName) + '" onchange="assignAiConnectionProfile(' + i + ', this.value || null)">' +
          '<option value="">Standalone (custom device list)</option>' +
          profilesList.map(p => '<option value="' + escapeHtml(p.id) + '"' +
            (connection.profileId === p.id ? ' selected' : '') + '>' + escapeHtml(p.name) + '</option>').join('') +
          '</select></label>' : '';
      const deviceControlsHtml = assignedProfile
        ? '<p class="ai-profile-managed">Managed by shared profile <strong>' + escapeHtml(assignedProfile.name) +
          '</strong>. Edit devices in the shared profile under Advanced, or switch back to Standalone.</p>'
        : '<fieldset class="ai-device-fieldset"><legend>Devices this AI can access</legend>' + allChoice +
          (choices || (allDevices ? '' : '<p>No devices available. Connect a device first.</p>')) + '</fieldset>';
      const saveBtn = assignedProfile ? '' : '<button class="btn btn-primary btn-sm" type="button" ' +
        'onclick="saveAiConnectionDevices(' + i + ')"' + (devicesError ? ' disabled' : '') + '>Save device access</button>';
      const scopes = Array.isArray(connection.scopes) ? connection.scopes : [];
      const hasBrowserRead = scopes.includes('browser:read');
      const hasBrowserControl = hasBrowserRead && scopes.includes('browser:control');
      const controlWithoutRead = !hasBrowserRead && scopes.includes('browser:control');
      const hasSharedBrowserProfile = allDevices ||
        devicesList.some(d => d.status !== 'revoked' && (d.id.startsWith('agt_browser_') || d.browser?.read) && selected.has(d.id));
      const isRestoredLabel = connection.clientName === 'Restored ChatGPT Connector';
      const displayName = isRestoredLabel ? 'ChatGPT connection' : connection.clientName;
      const scopeSummary = scopes.length === 0
        ? 'Scopes recorded on next refresh'
        : hasBrowserControl
          ? (hasSharedBrowserProfile ? 'Browser read & control' : 'Browser scopes granted · share a browser profile')
          : hasBrowserRead
            ? (hasSharedBrowserProfile ? 'Browser read only · cannot open new tabs' : 'Browser read scope · share a browser profile')
            : controlWithoutRead
              ? 'Browser read scope missing · reconnect to enable browser tools'
              : 'Device read only · browser permission missing';
      return '<article class="card ai-connection-card"><div class="ai-connection-top"><div><h3>' +
        escapeHtml(displayName) + '</h3>' + renderAiHosts(connection) +
        '</div><span class="status-pill' + (Number(connection.renewableGrants) > 0 ? ' online' : '') + '">' +
        (Number(connection.renewableGrants) > 0 ? 'Connected' : Number(connection.pendingAuthorizations) > 0
          ? 'Authorization pending' : 'No renewable grant') + '</span></div>' +
        '<p class="ai-connection-id">' + escapeHtml(scopeSummary) + ' · ' +
        (allDevices ? 'All devices allowed (includes new browser profiles)' : selected.size + ' device(s) allowed') +
        (sameRegistration > 1 ? ' · ' + sameRegistration + ' connections using this registration' : '') + '</p>' +
        (!hasBrowserRead && scopes.length > 0
          ? '<p class="ai-profile-note">' + (controlWithoutRead
            ? 'This connection has browser:control without browser:read, so no browser tools are listed. Reconnect with both scopes.'
            : 'This connection only has device scopes (' + escapeHtml(scopes.join(', ')) + '). It cannot use browser tabs unless authorized with browser:read and browser:control.') + '</p>'
          : hasBrowserRead && !hasBrowserControl
            ? '<p class="ai-profile-note">Read-only browser access: can read eligible tabs, but cannot open new tabs or interact without browser:control.</p>'
            : '') +
        '<details class="ai-connection-history"><summary>Technical details · Connection ' + escapeHtml(connection.id.slice(-8)) + '</summary>' +
        '<p class="ai-profile-note">' + (isRestoredLabel ? 'Technical client record: Restored ChatGPT Connector (recovered OAuth registration; does not mean a second account sign-in).<br>' : '') +
        'Scopes: ' + escapeHtml(scopes.length ? scopes.join(' · ') : 'Not reported') +
        '<br>Created: ' + escapeHtml(connection.createdAt ? new Date(connection.createdAt).toLocaleString() : 'Not recorded') +
        '<br>Last refresh credential issued: ' + escapeHtml(connection.lastTokenAt ? new Date(connection.lastTokenAt).toLocaleString() : 'Not recorded') +
        '<br>Last tool activity: Not recorded</p></details>' +
        profileSelect + deviceControlsHtml +
        '<div class="ai-client-actions">' + saveBtn + '<button class="btn btn-outline btn-sm" type="button" ' +
        'onclick="disconnectAiConnection(' + i + ')">Disconnect this AI</button></div></article>';
    }

    function renderDisconnectedAiConnections(connections) {
      return '<details class="card ai-connection-history" id="aiConnectionHistory"' +
        (aiHistoryOpen ? ' open' : '') + ' ontoggle="aiHistoryOpen=this.open">' +
        '<summary>Disconnected connections (' + connections.length + ')</summary>' +
        '<p>These connections have no device access. Remove old records without affecting your devices.</p>' +
        connections.map(connection => '<article class="ai-disconnected-row"><div class="ai-disconnected-info"><h3>' +
          escapeHtml(connection.clientName) + '</h3>' + renderAiHosts(connection) +
          '<small>Connection ' + escapeHtml(connection.id.slice(-8)) + ' · No device access</small></div>' +
          '<button type="button" class="btn btn-outline btn-sm ai-remove-btn" data-connection-id="' +
          escapeHtml(connection.id) + '" onclick="openAiRemoveDialog(this.dataset.connectionId)">Remove connection</button></article>').join('') +
        '</details>';
    }

    function toggleAiAllDevices(i, checked) {
      document.querySelectorAll('[data-ai-index="' + i + '"]').forEach(input => { input.disabled = checked; });
    }

    async function saveAiConnectionDevices(i) {
      const connection = aiConnectionsList[i];
      if (!connection || connection.status !== 'active' || devicesError) return;
      const allDevices = document.querySelector('[data-ai-all="' + i + '"]')?.checked === true;
      const deviceIds = [...document.querySelectorAll('[data-ai-index="' + i + '"]:checked')]
        .map(input => input.value);
      if (!strictVisibilityEnabled &&
          !window.confirm('Enabling device controls requires older unbound AI sessions to reconnect. Continue?')) return;
      try {
        const response = await fetch('/api/dashboard/ai-connections/' +
          encodeURIComponent(connection.id) + '/devices', {
          method: 'PUT', headers: {
            'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1'
          }, body: JSON.stringify(allDevices ? { allDevices: true } : { deviceIds })
        });
        if (!response.ok) throw new Error('Update not confirmed');
        aiClientNotice = 'Device access saved. New AI requests follow these permissions immediately.';
        await loadAiClients();
      } catch {
        aiClientNotice = 'Could not confirm device access changes. Refresh and retry.';
        if (activeTab === 'ai-clients') document.getElementById('tabContent').innerHTML = renderAiClientsPanel();
      }
    }

    async function disconnectAiConnection(i) {
      const connection = aiConnectionsList[i];
      if (!connection || connection.status !== 'active') return;
      const incomplete = !(Number(connection.renewableGrants) > 0);
      const question = incomplete
        ? 'Disconnect this unfinished or non-renewable entry? Pending authorization will be cancelled. Previously issued access tokens may remain valid until expiry. Your devices stay connected.'
        : 'Disconnect this AI? Its new requests will be denied; devices stay connected.';
      if (!window.confirm(question)) return;
      try {
        const response = await fetch('/api/dashboard/ai-connections/' +
          encodeURIComponent(connection.id) + '/disconnect', {
          method: 'POST', headers: { 'X-SSH-MCP-Dashboard': '1' }
        });
        if (!response.ok) throw new Error('Disconnection not confirmed');
        aiClientNotice = 'AI connection disconnected. Your devices are unchanged. You can remove the record under Disconnected connections.';
        await loadAiClients();
      } catch {
        aiClientNotice = 'Could not confirm disconnection. Refresh and retry.';
        if (activeTab === 'ai-clients') document.getElementById('tabContent').innerHTML = renderAiClientsPanel();
      }
    }

    function renderAiClientsPanel() {
      if (!aiClientsLoaded) return '<div class="card device-loading" role="status">Loading AI clients…</div>';
      if (aiClientsError) return '<div class="card feedback-error" role="alert"><h2>AI clients unavailable</h2><p>Your permissions have not changed.</p><button class="btn btn-primary" onclick="loadAiClients()">Retry</button></div>';
      const heading = '<div class="ai-clients-intro"><div><span class="eyebrow">ACCOUNT ACCESS</span><h2>Authorized AI clients</h2><p>Assistants with renewable OAuth grants for this ' + escapeHtml(currentUser.provider === 'google' ? 'Google' : 'GitHub') + ' account.</p></div><button class="btn btn-outline btn-sm" onclick="loadAiClients()">Refresh</button></div>';
      const notice = aiClientNotice ? '<p id="aiClientNotice" tabindex="-1" class="ai-client-notice" role="status">' + escapeHtml(aiClientNotice) + '</p>' : '';
      const profilesHtml = typeof renderAiProfilesSection === 'function' ? renderAiProfilesSection() : '';
      const deviceControls = renderAiConnectionCards() + renderShellToolsCard() +
        (profilesHtml ? '<details class="card ai-connection-history"><summary>Advanced · shared device profiles</summary>' +
          profilesHtml + '</details>' : '');
      if (!aiClientsList.length) return heading + notice + deviceControls;
      const retained = aiClientsList.filter(c => c.canRemove !== true);
      const inactive = aiClientsList.filter(c => c.canRemove === true);
      const rows = retained.map(c => {
        const i = aiClientsList.indexOf(c);
        const active = Number(c.activeGrants) > 0;
        const scopes = Array.isArray(c.scopes) ? c.scopes : [];
        const permissions = !active ? 'Authorization retained' : scopes.some(s => /:write|:manage|:exec|admin/.test(s)) ? 'Elevated scopes' : 'Read scopes';
        const when = c.lastTokenAt ? new Date(c.lastTokenAt).toLocaleString() : 'Not recorded';
        const created = c.registeredAt ? new Date(c.registeredAt).toLocaleString() : 'Not recorded';
        const hosts = renderAiHosts(c);
        const detail = 'ai-client-detail-' + i;
        return '<tr><td data-label="Client"><strong>' + escapeHtml(c.clientName) + '</strong><small class="ai-client-id">' + escapeHtml(c.clientId) + '</small></td>' +
          '<td data-label="Redirect host">' + hosts + '</td><td data-label="Created">' + escapeHtml(created) + '</td><td data-label="Last renewal">' + escapeHtml(when) + '</td>' +
          '<td data-label="Active grants"><span class="ai-client-grant ' + (active ? 'is-active' : '') + '">' + Number(c.activeGrants || 0) + '</span></td>' +
          '<td data-label="Permissions">' + escapeHtml(permissions) + '</td><td data-label="Actions"><div class="ai-client-actions">' +
          '<button type="button" class="btn btn-outline btn-sm" aria-controls="' + detail + '" aria-expanded="false" onclick="toggleAiClientDetails(' + i + ', this)">Manage access</button>' +
          '<button type="button" class="btn btn-danger btn-sm" onclick="revokeAiClient(' + i + ')">Revoke</button></div></td></tr>' +
          '<tr class="ai-client-details-row" id="' + detail + '" hidden><td colspan="7"><div class="ai-client-details"><strong>Granted OAuth scopes</strong><p>' +
          escapeHtml(scopes.length ? scopes.join(' · ') : 'No active renewable scopes') + '</p><small>Registered ' + escapeHtml(created) + '. To change OAuth scopes, revoke the grant and reconnect. Device policy is enforced separately.</small></div></td></tr>';
      }).join('');
      const table = retained.length ? '<div class="ai-clients-table-wrap"><table class="ai-clients-table"><thead><tr><th>Client</th><th>Redirect host</th><th>Created</th><th>Last renewal</th><th>Active grants</th><th>Permissions</th><th>Actions</th></tr></thead><tbody>' +
        rows + '</tbody></table></div>' : '<p>No active or pending OAuth grants.</p>';
      const history = inactive.length ? '<details class="ai-connection-history" id="aiOAuthHistory"' +
        (aiOAuthHistoryOpen ? ' open' : '') + ' ontoggle="aiOAuthHistoryOpen=this.open"><summary>Inactive OAuth history (' +
        inactive.length + ')</summary><p>Remove unused authorization records without affecting devices or other accounts.</p>' +
        inactive.map(c => '<article class="ai-disconnected-row"><div class="ai-disconnected-info"><h3>' + escapeHtml(c.clientName) +
          '</h3>' + renderAiHosts(c) + '<small>Client ' + escapeHtml(c.clientId.slice(-8)) + ' · No renewable grants</small></div>' +
          '<button type="button" class="btn btn-outline btn-sm ai-remove-btn" data-client-id="' + escapeHtml(c.clientId) +
          '" onclick="openOAuthRemoveDialog(this.dataset.clientId)">Remove history</button></article>').join('') + '</details>' : '';
      return heading + notice + deviceControls + '<details class="card ai-connection-history ai-oauth-details"' +
        (aiOAuthOpen ? ' open' : '') + ' ontoggle="aiOAuthOpen=this.open"><summary>Advanced · OAuth client grants (' + aiClientsList.length + ')</summary>' +
        table + history + '<p class="ai-client-footnote">Shows renewable OAuth grants for this account, not all registered clients. Revocation disables future refreshes, without changing other users or shared registrations. Previously issued access tokens may remain valid until expiry before device restrictions are enabled. Device-scoped connections are checked on each request. Older unbound connections need to reconnect after device controls are enabled. Local stdio MCP has separate permissions.</p></details>';
    }

    function renderShellToolsCard() {
      const state = shellToolsEnabled
        ? 'AI connections that were granted shell access can run commands on your shared devices, limited by each device\u2019s permission profile.'
        : 'Hidden from every AI connection. Status, logs, files and desktop tools keep working.';
      return '<section class="card shell-tools-card" aria-labelledby="shellToolsTitle"><div class="shell-tools-copy"><span class="eyebrow">COMMAND TOOLS</span>' +
        '<h3 id="shellToolsTitle">Shell commands for AI</h3><p>' + escapeHtml(state) + '</p><small>Covers run_shell, managed processes and run_shell_as_root.</small></div>' +
        '<label class="shell-tools-switch"><input type="checkbox" role="switch" ' + (shellToolsEnabled ? 'checked ' : '') +
        'onchange="changeShellTools(this)" aria-label="Shell commands for AI"><span>' + (shellToolsEnabled ? 'On' : 'Off') + '</span></label></section>';
    }

    async function changeShellTools(input) {
      const enabled = input.checked;
      if (enabled && !window.confirm('Allow AI connections with shell access to run commands on your devices? Each device\u2019s permission profile still applies.')) {
        input.checked = false;
        return;
      }
      input.disabled = true;
      try {
        const response = await fetch('/api/dashboard/settings/shell-tools', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify({ enabled }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.shellTools !== enabled) throw new Error('Setting not saved');
        shellToolsEnabled = enabled;
        aiClientNotice = enabled ? 'Shell commands are on for your AI connections.' : 'Shell commands are off for your AI connections.';
      } catch (error) {
        aiClientNotice = 'The shell command setting was not changed. Try again.';
      }
      const target = document.getElementById('tabContent');
      if (activeTab === 'ai-clients' && target) target.innerHTML = renderAiClientsPanel();
    }

    function toggleAiClientDetails(i, button) {
      const details = document.getElementById('ai-client-detail-' + i);
      if (!details) return;
      details.hidden = !details.hidden;
      button.setAttribute('aria-expanded', String(!details.hidden));
    }

    async function loadAiClients() {
      const generation = ++aiLoadGeneration;
      try {
        const response = await fetch('/api/dashboard/ai-clients', { cache: 'no-store' });
        if (!response.ok) throw new Error('AI clients API unavailable');
        const data = await response.json();
        if (!Array.isArray(data.clients) || !Array.isArray(data.connections)) throw new Error('Invalid AI inventory');
        if (generation !== aiLoadGeneration) return false;
        aiClientsList = data.clients;
        aiConnectionsList = data.connections;
        if (typeof aiProfilesList !== 'undefined') {
          aiProfilesList = Array.isArray(data.profiles) ? data.profiles : [];
        }
        strictVisibilityEnabled = data.strictVisibility === true;
        shellToolsEnabled = data.shellTools === true;
        await loadDevices();
        if (generation !== aiLoadGeneration) return false;
        aiClientsError = '';
        return true;
      } catch (error) {
        if (generation !== aiLoadGeneration) return false;
        aiClientsError = 'unavailable';
        console.error('AI clients request failed', error);
        return false;
      } finally {
        if (generation === aiLoadGeneration) {
          aiClientsLoaded = true;
          const target = document.getElementById('tabContent');
          if (activeTab === 'ai-clients' && target) target.innerHTML = renderAiClientsPanel();
        }
      }
    }

    async function revokeAiClient(i) {
      const client = aiClientsList[i];
      if (!client || client.canRemove === true) return;
      if (!window.confirm('Revoke ' + client.clientName + ' refresh access for your account? Existing access tokens can remain valid until they expire.')) return;
      try {
        const response = await fetch('/api/dashboard/ai-clients/' + encodeURIComponent(client.clientId) + '/revoke', {
          method: 'POST', headers: { 'X-SSH-MCP-Dashboard': '1' },
        });
        if (!response.ok) throw new Error('Could not revoke client');
        aiClientNotice = 'Renewable access revoked for ' + client.clientName + '.';
        await loadAiClients();
      } catch (error) {
        aiClientNotice = 'Revocation not confirmed. Retry if needed.';
        const target = document.getElementById('tabContent');
        if (activeTab === 'ai-clients' && target) target.innerHTML = renderAiClientsPanel();
      }
    }

`;
