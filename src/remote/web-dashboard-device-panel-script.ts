/**
 * The "Manage" panel of one device: what the AI may do first, then status,
 * then technical details. Keep it free of template literals: it is embedded in
 * a template string.
 */
export const DASHBOARD_DEVICE_PANEL_SCRIPT = `
    function deviceSetting(id, label, help, control) {
      return '<div class="device-setting"><div><label for="' + id + '">' + label + '</label>' +
        '<p id="' + id + '-help">' + help + '</p></div>' + control + '</div>';
    }

    function deviceSelect(dev, id, name, handler, disabled, options) {
      return '<select id="' + id + '" aria-label="' + name + ' for ' + escapeHtml(dev.alias) + '" aria-describedby="' + id + '-help"' +
        ' class="btn btn-outline btn-sm" onchange="' + handler + '(this.dataset.deviceId, this.value)" data-device-id="' + escapeHtml(dev.id) + '"' +
        (disabled ? ' disabled' : '') + '>' +
        options.map(option => '<option value="' + option[0] + '"' + (option[2] ? ' selected' : '') + '>' + option[1] + '</option>').join('') + '</select>';
    }

    function renderProfileSetting(dev) {
      const id = 'profile-' + escapeHtml(dev.id);
      const help = {
        'read-only': 'It can look at status, logs and files. It cannot change anything.',
        operations: 'It can look at everything, restart services, use Docker and run safe commands.',
        'full-admin': 'It can do everything, including changing files and running commands as root.'
      }[dev.profile] || 'This device uses its own set of permissions. Choosing a level here replaces it.';
      const levels = [['read-only', 'Read only'], ['operations', 'Operations'], ['full-admin', 'Full admin']]
        .map(level => [level[0], level[1], dev.profile === level[0]]);
      if (!levels.some(level => level[2])) levels.unshift(['custom', 'Custom', true]);
      return deviceSetting(id, 'Permissions', help,
        deviceSelect(dev, id, 'Permissions', 'changePolicy', dev.status === 'revoked', levels));
    }

    function renderDesktopSetting(dev) {
      const id = 'desktop-' + escapeHtml(dev.id);
      const desktop = dev.desktop || {};
      const help = desktop.supported
        ? 'Lets your AI see this screen and, if you allow it, use the mouse and keyboard.'
        : 'Update the agent on this device to use this.';
      return deviceSetting(id, 'Screen', help,
        deviceSelect(dev, id, 'Screen access', 'changeDesktopAccess', dev.status === 'revoked' || !desktop.supported, [
          ['off', 'Off', !desktop.view],
          ['view', 'View only', desktop.view && !desktop.control],
          ['control', 'View and control', desktop.control]
        ]));
    }

    function renderBrowserSetting(dev) {
      const id = 'browser-' + escapeHtml(dev.id);
      const browser = dev.browser || {};
      const profile = isPairedBrowser(dev);
      const help = profile
        ? 'New agent tabs use the accounts you are signed in to, on sites you allow. Pause or remove access in the extension.'
        : browser.supported ? 'Your AI can only use a tab after you share it in the extension.' : 'Update the agent on this device to use this.';
      const options = [['off', 'Off', !browser.read]];
      if (!profile) options.push(['read', 'Read shared tabs', browser.read && !browser.control]);
      options.push(['control', profile ? 'Open and control agent tabs' : 'Read and control shared tabs', browser.control]);
      return deviceSetting(id, 'Browser', help,
        deviceSelect(dev, id, 'Browser access', 'changeBrowserAccess', dev.status === 'revoked' || !browser.supported, options)) +
        renderBrowserSites(dev);
    }

    // Site rules only matter while browser access is on, so they stay out of the way until then.
    function renderBrowserSites(dev) {
      const browser = dev.browser || {};
      if (!browser.read || dev.status === 'revoked') return '';
      if (!browser.supports_shared_tabs && isPairedBrowser(dev)) return '';
      const id = escapeHtml(dev.id);
      const sites = browser.allowed_origins || [];
      const anyShared = sites.length === 1 && sites[0] === 'shared-tabs';
      const mode = browser.supports_shared_tabs
        ? deviceSetting('browser-site-mode-' + id, 'Sites', 'Which sites your AI may use in the tabs you share.',
            deviceSelect(dev, 'browser-site-mode-' + id, 'Sites', 'changeBrowserSiteMode', false, [
              ['shared', 'Any site I share', anyShared],
              ['restricted', 'Only sites I list', !anyShared]
            ]))
        : '<p class="device-setting-note">Update the agent on this device to allow any tab you share. Until then, list the sites here.</p>';
      return mode + '<div class="device-sites" id="browser-advanced-' + id + '"' + (browser.supports_shared_tabs && anyShared ? ' hidden' : '') + '>' +
        '<label for="browser-origins-' + id + '">Allowed sites, one per line</label>' +
        '<textarea id="browser-origins-' + id + '" rows="3" class="input" placeholder="https://example.com">' +
        escapeHtml(sites.filter(site => site !== 'shared-tabs').join(String.fromCodePoint(10))) + '</textarea>' +
        '<button class="btn btn-outline btn-sm" type="button" onclick="saveBrowserOrigins(this.dataset.deviceId)" data-device-id="' + id + '">Save sites</button></div>';
    }

    function policyStateText(dev) {
      if (dev.policy_application_state === 'applied') return 'Applied on the device (version ' + (dev.applied_policy_version ?? '—') + ')';
      if (dev.policy_application_state === 'pending') return 'Saved, not applied yet (device has version ' + (dev.applied_policy_version ?? '—') + ')';
      if (dev.status === 'revoked') return 'Unknown (access revoked)';
      return dev.isLiveConnected ? 'Unknown (update the agent to see this)' : 'Unknown until the device reconnects';
    }

    function renderTechnicalDetails(dev) {
      const facts = [
        ['Agent version', dev.agent_version && dev.agent_version !== 'unknown' ? dev.agent_version : 'Not reported'],
        ['Server version', dev.server_version || 'Not reported'],
        ['Host name', dev.host_metadata?.hostname || 'Not reported'],
        ['System', [dev.host_metadata?.os, dev.host_metadata?.arch, dev.host_metadata?.platform].filter(Boolean).join(' · ') || 'Not reported'],
        ['Permission version', dev.policy_version ?? 'Not reported'],
        ['Permission state', policyStateText(dev)]
      ];
      return '<details class="device-more" data-keep="technical-' + escapeHtml(dev.id) + '"><summary>Technical details</summary>' +
        '<dl class="device-facts">' + facts.map(fact => '<div><dt>' + fact[0] + '</dt><dd>' + escapeHtml(String(fact[1])) + '</dd></div>').join('') + '</dl>' +
        '<p>Agent updates come from signed <a href="https://github.com/oaslananka/ssh-mcp-pro/releases/latest" target="_blank" rel="noopener noreferrer">GitHub releases</a>. ' +
        'Browser extensions update through the Chrome and Firefox stores. To turn screen access off on the device itself, set <code>SSH_MCP_AGENT_DESKTOP=off</code> there.</p></details>';
    }

    function renderDevicePanel(dev) {
      const profile = isPairedBrowser(dev);
      const id = escapeHtml(dev.id);
      const revoked = dev.status === 'revoked';
      return '<div class="device-control-panel">' +
        (profile ? '' : renderDeviceRepair(dev)) +
        '<section class="device-group"><h3>What your AI may do here</h3>' +
        (profile ? '' : renderProfileSetting(dev) + renderDesktopSetting(dev)) + renderBrowserSetting(dev) + '</section>' +
        (profile ? renderBrowserProfile(dev) : '<section class="device-group"><h3>Status</h3>' + renderDeviceHealthGrid(dev) + renderAutoUpdateHint(dev) + '</section>' + renderTechnicalDetails(dev)) +
        '<div class="device-control-actions"><button class="btn btn-outline btn-sm" type="button" onclick="revokeDevice(this.dataset.deviceId)" data-device-id="' + id + '"' + (revoked ? ' disabled' : '') + '>' + (revoked ? 'Revoked' : 'Revoke access') + '</button>' +
        '<button class="btn btn-danger btn-sm" type="button" onclick="removeDevice(this.dataset.deviceId)" data-device-id="' + id + '">Remove device</button></div></div>';
    }
`;
