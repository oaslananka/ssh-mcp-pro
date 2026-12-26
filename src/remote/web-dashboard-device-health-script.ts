/** Client-side helpers for structured device health, startup repair, and update channels. */
export const DASHBOARD_DEVICE_HEALTH_SCRIPT = `    function formatLastSeen(value) {
      if (!value) return 'Not recorded';
      try { return new Date(value).toLocaleString(); } catch { return String(value); }
    }

    function startupStatusLabel(health) {
      if (!health) return 'Unknown (check on device)';
      switch (health.startupState) {
        case 'verified': return 'Verified on sign-in';
        case 'configured_unverified': return 'Configured (verified after next sign-in)';
        case 'disabled': return 'Disabled (will not auto-start)';
        case 'recovery_required': return 'Repair needed';
        default: return 'Unknown (check on device)';
      }
    }

    function autoUpdateStatusLabel(health, dev) {
      if (!health || health.automaticUpdates === null || health.automaticUpdates === undefined) {
        return dev.agent_update_status === 'older_than_server' ? 'Manual · update available' : 'Unknown';
      }
      if (!health.automaticUpdates) return 'Off (manual updates)';
      if (!dev.isLiveConnected) return 'Enabled · offline';
      if (health.launchMode === 'standalone') return 'Paused · running without supervisor';
      if (health.launchMode !== 'supervised') return 'Enabled · supervisor not confirmed';
      const pending = health.updatePendingReason === 'busy_deferred' ? ' · waiting for running job' : '';
      return 'On (' + (health.updateChannel || 'stable') + ')' + pending;
    }

    // Only the device owner can turn automatic updates on (a server action never can),
    // so a device that is not updating itself gets a copyable one-step command.
    function renderAutoUpdateHint(dev) {
      if (dev.status === 'revoked' || dev.status === 'pending') return '';
      const h = dev.runtime_health || null;
      const paused = h && h.automaticUpdates === true && h.launchMode === 'standalone';
      if (h && h.automaticUpdates === true && !paused) return '';
      const id = 'auto-update-cmd-' + escapeHtml(dev.id);
      const title = dev.agent_update_status === 'older_than_server' ? 'A newer version is available' : 'Keep this device up to date';
      if (paused) {
        return '<div class="device-tip" role="note"><strong>Automatic updates are paused</strong><p>That is because the agent was not started by its background service. Run the install command from Add a computer again with automatic updates checked.</p></div>';
      }
      return '<div class="device-tip" role="note"><strong>' + title + '</strong><p>Run this once on the device and it keeps itself up to date:</p>' +
        '<div class="code-box"><button type="button" class="copy-btn" aria-label="Copy automatic update command" onclick="copySnippet(this.dataset.snippetId)" data-snippet-id="' + id + '">Copy</button><code id="' + id + '">ssh-mcp-pro-agent update auto-enable</code></div>' +
        '<p>If the agent does not run as a background service there, follow the <a href="https://github.com/oaslananka/ssh-mcp-pro/blob/main/docs/agent-runtime-config.md#automatic-stable-updates-native-supervised-agent" target="_blank" rel="noopener noreferrer">upgrade steps</a> first.</p></div>';
    }

    function renderDeviceRepair(dev) {
      const h = dev.runtime_health || null;
      if (!h || !h.repairRequired || !h.warningMessage) return '';
      const id = escapeHtml(dev.id);
      return '<div class="card feedback-error" role="status" style="margin:0 0 16px;padding:14px">' +
        '<strong>' + escapeHtml(h.warningMessage) + '</strong>' +
        '<p style="margin:6px 0 8px">Run this local repair command on the device under the account that installed the agent. Startup is marked verified only after the next sign-in.</p>' +
        (h.primaryAction ? (
          '<button type="button" class="btn btn-primary btn-sm" onclick="toggleStartupRepairHelp(this.dataset.deviceId)" data-device-id="' + id + '">' + escapeHtml(h.primaryAction.label) + '</button>' +
          '<div id="startup-repair-' + id + '" hidden style="margin-top:8px">' +
          '<div class="code-box"><button type="button" class="copy-btn" onclick="copySnippet(this.dataset.snippetId)" data-snippet-id="repair-cmd-' + id + '">Copy</button>' +
          '<code id="repair-cmd-' + id + '">' + escapeHtml(h.primaryAction.command) + '</code></div>' +
          '<p style="margin:6px 0 0;font-size:12px">Inspect local state anytime with <code>ssh-mcp-pro-agent update status</code>. Existing disabled tasks are never re-enabled silently.</p></div>'
        ) : '') + '</div>';
    }

    function renderDeviceHealthGrid(dev) {
      const h = dev.runtime_health || null;
      const live = dev.isLiveConnected ? 'Online now' : dev.status === 'revoked' ? 'Access revoked' : dev.status === 'pending' ? 'Awaiting setup' : 'Offline';
      return '<dl class="device-facts">' + [
        ['Connection', live],
        ['Last seen', formatLastSeen(dev.last_seen_at)],
        ['Starts on sign-in', startupStatusLabel(h)],
        ['Automatic updates', autoUpdateStatusLabel(h, dev)]
      ].map(fact => '<div><dt>' + fact[0] + '</dt><dd>' + escapeHtml(fact[1]) + '</dd></div>').join('') + '</dl>';
    }

    function toggleStartupRepairHelp(id) {
      const box = document.getElementById('startup-repair-' + id);
      if (box) box.hidden = !box.hidden;
    }

    function toggleSetupAutoUpdate(os, enabled) {
      if (os === 'windows') {
        const el = document.getElementById('cmdWinAuto');
        if (el) el.textContent = enabled ? BROWSER_SETUP_COMMANDS.windows : BROWSER_SETUP_COMMANDS.windowsManual;
      } else if (os === 'linux') {
        const el = document.getElementById('cmdLinuxAuto');
        if (el) el.textContent = enabled ? BROWSER_SETUP_COMMANDS.unix : BROWSER_SETUP_COMMANDS.linuxManual;
      }
    }
`;
