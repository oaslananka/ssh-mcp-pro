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
    function renderAutoUpdateHint(dev, h) {
      if (dev.status === 'revoked' || dev.status === 'pending') return '';
      const off = !h || h.automaticUpdates === false || h.automaticUpdates === null || h.automaticUpdates === undefined;
      const paused = h && h.automaticUpdates === true && h.launchMode === 'standalone';
      if (!off && !paused) return '';
      const id = 'auto-update-cmd-' + escapeHtml(dev.id);
      const lead = paused
        ? 'Automatic updates are on but paused: this agent is not running under the supervised service, so it cannot update itself. Re-run the install command from Add a device with "Automatically install stable updates" checked.'
        : 'This device updates only when you install a new version by hand. To let it update itself when a new stable version is published, run this on the device (it takes effect once the agent runs under the supervised service):';
      return '<div class="card" role="note" style="margin:6px 0 10px;padding:10px 12px;font-size:12.5px"><strong>Keep this device up to date</strong><p style="margin:6px 0 8px">' + lead + '</p>' +
        (paused ? '' : '<div class="code-box"><button type="button" class="copy-btn" onclick="copySnippet(this.dataset.snippetId)" data-snippet-id="' + id + '">Copy</button><code id="' + id + '">ssh-mcp-pro-agent update auto-enable</code></div>') +
        '</div>';
    }

    function renderDeviceHealthGrid(dev) {
      if (isPairedBrowser(dev)) return '';
      const h = dev.runtime_health || null;
      const liveText = dev.isLiveConnected ? 'Online now' : dev.status === 'revoked' ? 'Access revoked' : dev.status === 'pending' ? 'Awaiting setup' : 'Offline';
      const repairBanner = h && h.repairRequired && h.warningMessage ? (
        '<div class="card feedback-error" role="status" style="margin:10px 0;padding:12px">' +
        '<strong>' + escapeHtml(h.warningMessage) + '</strong>' +
        '<p style="margin:6px 0 8px">Run this local repair command on the device under the account that installed the agent. Startup is marked verified only after the next sign-in.</p>' +
        (h.primaryAction ? (
          '<button type="button" class="btn btn-primary btn-sm" onclick="toggleStartupRepairHelp(this.dataset.deviceId)" data-device-id="' + escapeHtml(dev.id) + '">' + escapeHtml(h.primaryAction.label) + '</button>' +
          '<div id="startup-repair-' + escapeHtml(dev.id) + '" hidden style="margin-top:8px">' +
          '<div class="code-box"><button type="button" class="copy-btn" onclick="copySnippet(this.dataset.snippetId)" data-snippet-id="repair-cmd-' + escapeHtml(dev.id) + '">Copy</button>' +
          '<code id="repair-cmd-' + escapeHtml(dev.id) + '">' + escapeHtml(h.primaryAction.command) + '</code></div>' +
          '<p style="margin:6px 0 0;font-size:12px">Inspect local state anytime with <code>ssh-mcp-pro-agent update status</code>. Existing disabled tasks are never re-enabled silently.</p></div>'
        ) : '') + '</div>'
      ) : '';
      return repairBanner + renderAutoUpdateHint(dev, h) +
        '<dl class="device-health-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;margin:10px 0;font-size:12.5px">' +
        '<div><dt style="font-weight:600">Live connection</dt><dd style="margin:2px 0 0">' + escapeHtml(liveText) + '</dd></div>' +
        '<div><dt style="font-weight:600">Last seen</dt><dd style="margin:2px 0 0">' + escapeHtml(formatLastSeen(dev.last_seen_at)) + '</dd></div>' +
        '<div><dt style="font-weight:600">Start on sign-in</dt><dd style="margin:2px 0 0">' + escapeHtml(startupStatusLabel(h)) + '</dd></div>' +
        '<div><dt style="font-weight:600">Automatic updates</dt><dd style="margin:2px 0 0">' + escapeHtml(autoUpdateStatusLabel(h, dev)) + '</dd></div>' +
        '</dl>' +
        '<details style="margin:6px 0 10px;font-size:12px"><summary style="cursor:pointer">Update channels</summary>' +
        '<p style="margin:6px 0 0">Computer agent updates via signed GitHub releases. Store browser extensions update via Chrome Web Store / Firefox AMO (unpacked developer extensions require manual reload). Server and ChatGPT/Claude app listings update through their respective platforms.</p></details>';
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
