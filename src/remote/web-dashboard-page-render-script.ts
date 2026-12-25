import { CHROME_STORE_LISTING_URL, FIREFOX_STORE_LISTING_URL } from "./browser-store-listings.js";
import {
  landingHeroAsHtml,
  landingLocalAsHtml,
  landingOnboardingAsHtml,
} from "./web-dashboard-landing.js";

export const DASHBOARD_PAGE_RENDER_SCRIPT = `    function humanizeAuditEvent(type) {
      const text = String(type || '').replace(/_/g, ' ').trim();
      return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Event';
    }

    // One tool call writes up to three audit events (requested, allowed, completed).
    // Show it as a single row with its outcome instead of three near-identical ones.
    function groupAuditEvents(events) {
      const rows = [];
      const byAction = new Map();
      for (const event of events) {
        if (!event.actionId || !/^action_/.test(String(event.eventType))) {
          rows.push({ time: event.createdAt, label: humanizeAuditEvent(event.eventType), severity: event.severity, target: event.agentAlias || event.agentId || '-', client: '' });
          continue;
        }
        let row = byAction.get(event.actionId);
        if (!row) {
          row = { time: event.createdAt, severity: 'info', target: event.agentAlias || event.agentId || '-', client: '', tool: '', outcome: 'In progress' };
          byAction.set(event.actionId, row);
          rows.push(row);
        }
        const meta = event.metadata || {};
        if (meta.tool && !row.tool) row.tool = String(meta.tool);
        if (event.clientName && !row.client) row.client = event.clientName;
        if (event.eventType === 'action_completed') row.outcome = 'Completed';
        else if (event.eventType === 'action_denied_or_failed') { row.outcome = 'Denied or failed'; row.severity = event.severity; }
        else if (event.eventType === 'action_requested' && row.outcome === 'In progress') row.outcome = 'Requested';
        if (new Date(event.createdAt) > new Date(row.time)) row.time = event.createdAt;
      }
      return rows.map(row => row.tool === undefined ? row : Object.assign(row, { label: (row.tool || 'Action').replace(/_/g, ' ') + ' · ' + row.outcome }));
    }

    function renderLanding() {
      return \`
        <div class="landing-shell">
          ${landingHeroAsHtml({ google: true, github: true })}
          ${landingOnboardingAsHtml()}
          ${landingLocalAsHtml()}
        </div>
      \`;
    }

    function isPairedBrowser(dev) {
      return typeof dev.id === 'string' && dev.id.startsWith('agt_browser_');
    }
    function deviceIconSvg(dev) {
      const paths = {
        windows: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
        linux: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="m7.5 9.5 3 2.5-3 2.5M12.5 15h4"/>',
        macos: '<rect x="5" y="5" width="14" height="10" rx="1.8"/><path d="M3 19h18"/>',
        server: '<rect x="4" y="4" width="16" height="6" rx="1.8"/><rect x="4" y="14" width="16" height="6" rx="1.8"/><path d="M8 7h.01M8 17h.01"/>',
        browser: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.4 3.6 5.2 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.2-3.6-8.5S9.6 5.9 12 3.5Z"/>'
      };
      const platform = dev.host_metadata?.platform;
      const kind = isPairedBrowser(dev) ? 'browser' : platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : platform === 'darwin' ? 'macos' : 'server';
      return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" focusable="false">' + paths[kind] + '</svg>';
    }
    function renderBrowserProfile(dev) {
      const link=dev.browserProfile || {};
      const disabled=dev.status==='revoked'?'disabled':'';
      const options=devicesList.filter(d=>!isPairedBrowser(d) && ['online','offline'].includes(d.status))
        .map(d=>\`<option value="\${escapeHtml(d.id)}" \${d.id===link.computerId?'selected':''}>\${escapeHtml(d.alias)}</option>\`).join('');
      const defaults=(dev.aiConnections||[]).filter(c=>typeof c.defaultBrowser==='boolean').map(c=>
        \`<button class="btn btn-outline btn-sm" type="button" data-id="\${escapeHtml(dev.id)}" data-connection="\${escapeHtml(c.id)}" onclick="saveBrowserProfile(this)" \${c.defaultBrowser?'disabled':disabled}>\${c.defaultBrowser?'Default for ':'Use as default for '}\${escapeHtml(c.name)}</button>\`).join('');
      return \`<h3>Agent tabs</h3>
        <p>Group this profile with a computer you own. This label does not verify its location or change AI access. Manage sites in the extension.</p>
        <label>Computer<select class="btn btn-outline btn-sm" data-id="\${escapeHtml(dev.id)}" onchange="saveBrowserProfile(this)" \${disabled}>
        <option value="">Independent browser</option>\${options}</select></label>
        \${defaults}<button type="button" class="btn btn-outline btn-sm" onclick="switchTab('ai-clients')">Manage AI access</button>\`;
    }
    function renderLinkedBrowsers(computer) {
      const children=devicesList.filter(dev=>{
        if(!isPairedBrowser(dev))return false;
        const parent=dev.browserProfile?.computerId;
        return computer ? parent===computer.id : !parent || !devicesList.some(d=>!isPairedBrowser(d) && d.id===parent);
      });
      if(!children.length && !computer)return '';
      const heading=computer?'Browser profiles':'Independent browsers';
      const revoke=computer && children.length && computer.status!=='revoked'
        ? \`<button type="button" class="btn btn-quiet-danger btn-sm" data-id="\${escapeHtml(computer.id)}" onclick="revokeComputerGroup(this)">Revoke computer and browsers</button>\`
        : '';
      const body=children.length
        ? \`<div class="linked-list">\${children.map(renderDeviceEntry).join('')}</div>\`
        : '<p class="linked-empty">No browser profiles yet. Add one so your AI can open tabs on this computer.</p>';
      return \`<section class="linked-browsers" aria-label="\${heading}">
        <div class="linked-head">
          <span class="linked-title">\${heading}<span class="linked-count">\${children.length}</span></span>
          <span class="linked-actions"><a class="btn btn-outline btn-sm" href="/browser-setup" target="_blank" rel="noopener">+ Add browser</a>\${revoke}</span>
        </div>
        \${body}</section>\`;
    }
    function renderDeviceShareNotice(dev) {
      const names = Array.from(new Set((dev.unsharedConnections || []).map(c => c.name))).join(' and ');
      if (!names) return '';
      return \`<div class="device-share-notice" role="note"><span>\${escapeHtml(names)} can’t see this device yet.</span>
        <button type="button" class="btn btn-primary btn-sm" data-id="\${escapeHtml(dev.id)}" onclick="shareDevice(this)">Share with \${escapeHtml(names)}</button></div>\`;
    }

    function renderDeviceEntry(dev) {
      const browserProfile=isPairedBrowser(dev);
      return \`<article class="device-entry\${browserProfile?' is-browser':''}">
              \${renderDeviceShareNotice(dev)}
              <details class="device-controls"><summary class="device-row">
                <span class="device-info">
                  <span class="device-icon" aria-hidden="true">\${deviceIconSvg(dev)}</span>
                  <span class="device-ident"><span class="device-name">\${escapeHtml(dev.alias)}</span>
                  <span class="device-chips">
                    <span class="device-chip">\${escapeHtml(isPairedBrowser(dev) ? (dev.browserProfile?.family || 'Paired browser') : ({ win32: 'Windows', darwin: 'macOS', linux: 'Linux', freebsd: 'FreeBSD' })[dev.host_metadata?.platform] || dev.host_metadata?.os || 'Computer')}</span>
                    \${browserProfile ? '' : \`<span class="device-chip">\${escapeHtml(dev.profile === 'full-admin' ? 'Full admin' : dev.profile === 'operations' ? 'Operations' : dev.profile === 'read-only' ? 'Read only' : dev.profile)}</span>\`}
                    \${dev.desktop?.control ? '<span class="device-chip chip-accent">Desktop control</span>' : dev.desktop?.view ? '<span class="device-chip chip-accent">Desktop view</span>' : ''}
                    \${dev.browser?.control ? '<span class="device-chip chip-accent">Browser control</span>' : dev.browser?.read ? '<span class="device-chip chip-accent">Browser read</span>' : ''}
                    \${!isPairedBrowser(dev) && dev.agent_update_status === 'older_than_server' ? '<span class="device-chip chip-warn">Update recommended</span>' : ''}
                    \${!isPairedBrowser(dev) && dev.runtime_health?.repairRequired ? '<span class="device-chip chip-warn">Startup repair needed</span>' : ''}
                    \${dev.policy_application_state === 'pending' ? '<span class="device-chip chip-warn">Policy not yet applied</span>' : ''}
                  </span>
                  <span class="device-meta">\${escapeHtml(browserProfile ? 'Browser profile' : dev.host_metadata?.hostname || 'Device')} · AI access: \${Array.isArray(dev.aiConnections) && dev.aiConnections.length ? escapeHtml(Array.from(new Set(dev.aiConnections.map(c => c.name))).join(', ')) : 'not shared with an AI app yet'}\${strictVisibilityEnabled ? '' : ' · Older AI sessions may still have access'}</span></span>
                </span>
                <span class="device-row-status"><span class="status-pill \${dev.isLiveConnected ? 'online' : dev.status === 'revoked' ? 'revoked' : dev.status === 'pending' ? 'pending' : 'offline'}"><span aria-hidden="true"></span>\${dev.isLiveConnected ? 'Online' : dev.status === 'revoked' ? 'Access revoked' : dev.status === 'pending' ? 'Awaiting setup' : 'Offline'}</span>
                  <span class="device-manage-label">Manage device <span aria-hidden="true">⌄</span></span>
                </span>
              </summary>
                    <div class="device-control-panel">
                      \${isPairedBrowser(dev) ? renderBrowserProfile(dev) : \`
                      <h3>Advanced device controls</h3>
                      \${typeof renderDeviceHealthGrid === 'function' ? renderDeviceHealthGrid(dev) : ''}
                      <p><a href="https://github.com/oaslananka/ssh-mcp-pro/releases/latest" target="_blank" rel="noopener noreferrer">Check agent releases</a></p>
                      <p>Permission changes affect what this device can do. You can revoke or remove it at any time.</p>
                      \${!isPairedBrowser(dev) && dev.agent_update_status === 'older_than_server' ? \`
                        <p class="device-desktop-help">A newer agent is available. Verified automatic updates work with an enrolled native supervisor.</p>
                        <button type="button" class="btn btn-outline btn-sm" onclick="showAgentUpdateHelp(this.dataset.deviceId)" data-device-id="\${escapeHtml(dev.id)}">Update options</button>
                        <div id="agent-update-help-\${escapeHtml(dev.id)}" class="device-desktop-help" hidden>
                          <p>On a device already using the native Linux user service or Windows task, run once:</p>
                          <code>ssh-mcp-pro-agent update auto-enable</code>
                          <button type="button" class="btn btn-outline btn-sm" onclick="copyAgentUpdateCommand(this.dataset.deviceId)" data-device-id="\${escapeHtml(dev.id)}">Copy automatic update command</button>
                          <p>The verified supervisor checks and installs eligible stable updates. Legacy, unsupervised installations must follow the <a href="https://github.com/oaslananka/ssh-mcp-pro/blob/main/docs/agent-runtime-config.md#automatic-stable-updates-native-supervised-agent" target="_blank" rel="noopener noreferrer">native upgrade instructions</a> first. This action does not silently run software on a remote device.</p>
                        </div>
                      \` : ''}
                      <p class="device-technical-meta">Agent \${escapeHtml(dev.agent_version && dev.agent_version !== 'unknown' ? dev.agent_version : 'version not reported')} · Server \${escapeHtml(dev.server_version || 'not reported')} · Configured policy v\${escapeHtml(dev.policy_version ?? '—')} · \${dev.policy_application_state === 'applied' ? 'Verified applied v' + escapeHtml(dev.applied_policy_version) : dev.policy_application_state === 'pending' ? 'Not yet verified (last reported v' + escapeHtml(dev.applied_policy_version ?? '—') + ') — check agent logs' : dev.status === 'revoked' ? 'Application unknown (access revoked)' : dev.isLiveConnected ? 'Application unknown — update agent or check logs' : 'Application unknown — reconnect device'}</p>
                      <p class="device-technical-meta">Host: \${escapeHtml(dev.host_metadata?.hostname || 'Not reported')} · OS: \${escapeHtml(dev.host_metadata?.os || 'Not reported')} · Architecture: \${escapeHtml(dev.host_metadata?.arch || 'Not reported')} · Platform: \${escapeHtml(dev.host_metadata?.platform || 'Not reported')}</p>
                      <label for="profile-\${escapeHtml(dev.id)}">Permission profile</label>
                      <select id="profile-\${escapeHtml(dev.id)}" aria-label="Policy for \${escapeHtml(dev.alias)}" class="btn btn-outline btn-sm" onchange="changePolicy(this.dataset.deviceId, this.value)" data-device-id="\${escapeHtml(dev.id)}" \${dev.status === 'revoked' ? 'disabled' : ''}>
                        <option value="read-only" \${dev.profile === 'read-only' ? 'selected' : ''}>Read only</option>
                        <option value="operations" \${dev.profile === 'operations' ? 'selected' : ''}>Operations</option>
                        <option value="full-admin" \${dev.profile === 'full-admin' ? 'selected' : ''}>Full admin</option>
                      </select>
                      <label for="desktop-\${escapeHtml(dev.id)}">Desktop access</label>
                      <select id="desktop-\${escapeHtml(dev.id)}" aria-label="Desktop access for \${escapeHtml(dev.alias)}" aria-describedby="desktop-help-\${escapeHtml(dev.id)}" class="btn btn-outline btn-sm" onchange="changeDesktopAccess(this.dataset.deviceId, this.value)" data-device-id="\${escapeHtml(dev.id)}" \${dev.status === 'revoked' || !dev.desktop?.supported ? 'disabled' : ''}>
                        <option value="off" \${!dev.desktop?.view ? 'selected' : ''}>Off</option>
                        <option value="view" \${dev.desktop?.view && !dev.desktop?.control ? 'selected' : ''}>View screen</option>
                        <option value="control" \${dev.desktop?.control ? 'selected' : ''}>View and control (mouse and keyboard)</option>
                      </select>
                      <p class="device-desktop-help" id="desktop-help-\${escapeHtml(dev.id)}">\${dev.desktop?.supported ? 'Lets your AI see this screen and, with control, click and type as you. The device owner can switch it off locally with SSH_MCP_AGENT_DESKTOP=off.' : 'Update the agent on this device to enable desktop access.'}</p>
                      \` }
                      <label for="browser-\${escapeHtml(dev.id)}">Browser access</label>
                      <select id="browser-\${escapeHtml(dev.id)}" aria-label="Browser access for \${escapeHtml(dev.alias)}" aria-describedby="browser-help-\${escapeHtml(dev.id)}" class="btn btn-outline btn-sm" onchange="changeBrowserAccess(this.dataset.deviceId, this.value)" data-device-id="\${escapeHtml(dev.id)}" \${dev.status === 'revoked' || !dev.browser?.supported ? 'disabled' : ''}>
                        <option value="off" \${!dev.browser?.read ? 'selected' : ''}>Off</option>
                        \${isPairedBrowser(dev) ? '' : \`<option value="read" \${dev.browser?.read && !dev.browser?.control ? 'selected' : ''}>Read shared tabs</option>\`}
                        <option value="control" \${dev.browser?.control ? 'selected' : ''}>\${isPairedBrowser(dev) ? 'Open and control agent tabs' : 'Read and control shared tabs'}</option>
                      </select>
                      <p class="device-desktop-help" id="browser-help-\${escapeHtml(dev.id)}">\${isPairedBrowser(dev) ? 'New agent tabs use this profile’s signed-in accounts on permitted sites. Pause or remove access in the extension.' : dev.browser?.supported ? 'Only the tab you explicitly share can be accessed by an authorized AI connection. Stop sharing in the extension at any time. Browser access stays off by default.' : 'Update this agent to enable browser access.'}</p>
                      \${dev.browser?.supports_shared_tabs ? \`
                        <label for="browser-site-mode-\${escapeHtml(dev.id)}">Sites for browser sharing</label>
                        <select id="browser-site-mode-\${escapeHtml(dev.id)}" class="btn btn-outline btn-sm" onchange="changeBrowserSiteMode(this.dataset.deviceId, this.value)" data-device-id="\${escapeHtml(dev.id)}" \${dev.status === 'revoked' || !dev.browser?.read ? 'disabled' : ''}>
                          <option value="shared" \${dev.browser.allowed_origins.length === 1 && dev.browser.allowed_origins[0] === 'shared-tabs' ? 'selected' : ''}>Any site I explicitly share (recommended)</option>
                          <option value="restricted" \${dev.browser.allowed_origins[0] !== 'shared-tabs' ? 'selected' : ''}>Restrict to specific sites (advanced)</option>
                        </select>
                      \` : \`<p class="device-desktop-help">This older agent needs an update before it can use the simpler shared-tab site setting.</p>\`}
                      <div id="browser-advanced-\${escapeHtml(dev.id)}" \${dev.browser?.supports_shared_tabs && dev.browser?.allowed_origins?.length === 1 && dev.browser.allowed_origins[0] === 'shared-tabs' ? 'hidden' : ''}>
                        <label for="browser-origins-\${escapeHtml(dev.id)}">Specific sites (advanced; one exact site per line)</label>
                        <textarea id="browser-origins-\${escapeHtml(dev.id)}" rows="2" class="btn btn-outline btn-sm" style="width:100%;text-align:left;font-family:monospace" placeholder="https://example.com" \${dev.status === 'revoked' || !dev.browser?.supported || !dev.browser?.read ? 'disabled' : ''}>\${escapeHtml((dev.browser?.allowed_origins || []).filter(site => site !== 'shared-tabs').join('\\n'))}</textarea>
                        <div><button class="btn btn-outline btn-sm" type="button" onclick="saveBrowserOrigins(this.dataset.deviceId)" data-device-id="\${escapeHtml(dev.id)}" \${dev.status === 'revoked' || !dev.browser?.supported || !dev.browser?.read ? 'disabled' : ''}>Save restricted sites</button></div>
                      </div>
                      <div class="device-control-actions"><button class="btn btn-outline btn-sm" type="button" onclick="revokeDevice(this.dataset.deviceId)" data-device-id="\${escapeHtml(dev.id)}" \${dev.status === 'revoked' ? 'disabled' : ''}>\${dev.status === 'revoked' ? 'Revoked' : 'Revoke access'}</button>
                      <button class="btn btn-danger btn-sm" type="button" onclick="removeDevice(this.dataset.deviceId)" data-device-id="\${escapeHtml(dev.id)}">Remove device</button></div>
                    </div>
              </details>
              \${renderDeviceRecovery(dev)}
              \${isPairedBrowser(dev) ? '' : renderLinkedBrowsers(dev)}
            </article>
\`;
    }
    function renderDeviceRecovery(dev) {
      if (dev.isLiveConnected || dev.status !== 'offline') return '';
      if (isPairedBrowser(dev)) return '<p class="device-offline-tip">Open this browser profile and resume access in the extension. If you disconnected the profile, remove this record and pair again.</p>';
      const platform = dev.host_metadata?.platform;
      const commands = platform === 'win32'
        ? [['Windows Scheduled Task (PowerShell)', 'Start-ScheduledTask -TaskName ssh-mcp-pro-agent']]
        : platform === 'linux'
          ? [['Linux user service', 'systemctl --user start ssh-mcp-pro-agent.service'],
             ['Linux system service (only if installed system-wide)', 'sudo systemctl start ssh-mcp-pro-agent.service']]
          : platform === 'darwin'
            ? [['macOS LaunchAgent (Terminal)', 'launchctl kickstart gui/$(id -u)/io.github.oaslananka.ssh-mcp-pro-agent']]
            : [];
      commands.push(['Check local agent configuration', 'ssh-mcp-pro-agent status'],
        ['Read recent agent diagnostics', 'ssh-mcp-pro-agent logs --tail 80']);
      const snippets = commands.map(([label, command], index) => {
        const id = escapeHtml('recovery-' + dev.id + '-' + index);
        return '<p>' + escapeHtml(label) + '</p><div class="code-box">' +
          '<button type="button" class="copy-btn" aria-live="polite" aria-label="Copy recovery command: ' +
          escapeHtml(label) + '" data-snippet-id="' + id + '" onclick="copySnippet(this.dataset.snippetId)">Copy</button>' +
          '<code id="' + id + '">' + escapeHtml(command) + '</code></div>';
      }).join('');
      return '<details class="device-offline-tip"><summary>Recover connection</summary>' +
        '<p>An offline agent cannot receive commands from this dashboard. Make sure the computer is awake and online. Run the command on that computer using the existing operating-system account that installed the agent.</p>' +
        (platform === 'linux' ? '<p>Choose only the service type you originally installed.</p>' : '') +
        (!['win32', 'linux', 'darwin'].includes(platform) ? '<p>Platform not reported. Use the diagnostics below and follow the installation guide for your system.</p>' : '') +
        snippets + '<p>These commands do not re-enroll your device. After starting the existing agent, select Refresh to check the live connection. If the service is missing or a command fails, see <a href="https://github.com/oaslananka/ssh-mcp-pro/blob/main/docs/adding-a-device.md" target="_blank" rel="noopener noreferrer">connection help</a>.</p>' +
        '<button type="button" class="btn btn-outline btn-sm" onclick="loadDevices()">Refresh device status</button></details>';
    }
    function renderTabContent() {
      if (activeTab === 'usage') return renderUsagePanel();
      if (activeTab === 'admin') return renderAdminPanel();

      if (activeTab === 'devices') {
        if (!devicesLoaded) {
          return '<div class="card device-loading" role="status">Loading your connected devices…</div>';
        }
        if (devicesError) {
          return '<div class="card feedback-error" role="alert"><h2>Could not load your devices</h2><p>Check your internet connection and try again. Your existing devices and permissions have not been changed.</p><button type="button" class="btn btn-primary" onclick="retryDevices()">Try again</button></div>';
        }
        if (devicesList.length === 0) {
          return \`<div class="card empty-box onboarding-empty">
            <div class="empty-art" aria-hidden="true"><span>▣</span><span class="empty-plus">+</span></div>
            <h2>Let's connect your first computer.</h2>
            <p>Choose what you want to do first. You can add the other option later without starting over.</p>
            <div class="onboarding-choices" role="group" aria-label="First setup choices" style="display:grid;gap:10px;max-width:460px;margin:16px auto;text-align:left">
              <div class="card" style="padding:12px"><strong>Use AI in my browser</strong><p style="margin:4px 0 8px">Let your AI open new tabs on sites you approve. Extension only — no computer app required.</p><a class="btn btn-primary btn-sm" href="/browser-setup">Connect just a browser</a> <button class="btn btn-outline btn-sm" type="button" onclick="loadDevices()">I finished installing</button></div>
              <div class="card" style="padding:12px"><strong>Connect my computer</strong><p style="margin:4px 0 8px">See device status. Enable files, shell, or desktop access separately when needed.</p><button class="btn btn-primary" type="button" onclick="switchTab('add-device')">Connect a device <span aria-hidden="true">→</span></button></div>
              <div style="text-align:center"><button class="btn btn-outline btn-sm" type="button" onclick="switchTab('ai-clients')">Already set up · Check my connection</button></div>
            </div>
            <div class="empty-next-step">Next: <strong>Connect an AI app</strong> after your browser or device is online.</div>
          </div>\`;
        }
        return \`<section class="device-list-card card" aria-label="Your enrolled devices">
          <div class="device-list-heading"><div><h2>Your devices</h2><p>\${devicesList.length} enrolled · \${devicesList.filter(d => d.isLiveConnected).length} online</p></div><div class="device-list-tools"><button class="btn btn-outline btn-sm" type="button" onclick="switchTab('audit')">Open activity</button> <button class="btn btn-outline btn-sm" type="button" onclick="loadDevices()">Refresh</button></div></div>
          <div class="device-list-body">
          \${devicesList.filter(dev=>!isPairedBrowser(dev)).map(renderDeviceEntry).join('')}
          \${renderLinkedBrowsers(null)}
          </div>
        </section>
        \`;
      }

      if (activeTab === 'add-device') {
        const wizardMarkup = \`
          <div class="device-wizard">
            <div class="wizard-stepper">
              <div class="stepper-item active">
                <div class="stepper-dot"></div>
                <span>Choose method</span>
              </div>
              <div class="stepper-line"></div>
              <div class="stepper-item">
                <div class="stepper-dot"></div>
                <span>Start on device</span>
              </div>
              <div class="stepper-line"></div>
              <div class="stepper-item">
                <div class="stepper-dot"></div>
                <span>Verify</span>
              </div>
            </div>

            <h2 class="wizard-title">Connect a new device</h2>
            <p class="wizard-subtitle">Install the agent on the computer you want to connect. If it is already enrolled, use Recover connection on the Devices page instead.</p>
            <p class="wizard-note" id="addBrowserNote">Only want your AI to use a browser? Install the extension (<a href="${CHROME_STORE_LISTING_URL}" target="_blank" rel="noopener noreferrer">Chrome</a> · <a href="${FIREFOX_STORE_LISTING_URL}" target="_blank" rel="noopener noreferrer">Firefox</a>), open it and choose Connect browser. No agent install is needed. Devices belong to the account you are signed in with (\${escapeHtml(currentUser.provider === 'github' ? 'GitHub' : 'Google')}); another sign-in provider shows a separate list.</p>

            <div class="platform-segmented" role="tablist">
              <button type="button" class="platform-tab-btn \${selectedInstallOs === 'windows' ? 'active' : ''}" data-install-os="windows" onclick="chooseInstallOS('windows')">Windows</button>
              <button type="button" class="platform-tab-btn \${selectedInstallOs === 'macos' ? 'active' : ''}" data-install-os="macos" onclick="chooseInstallOS('macos')">macOS</button>
              <button type="button" class="platform-tab-btn \${selectedInstallOs === 'linux' ? 'active' : ''}" data-install-os="linux" onclick="chooseInstallOS('linux')">Linux</button>
            </div>

            <p class="wizard-note">Choose the target computer's operating system. Run one command on that computer, then open its approval URL in a browser on the same device. For another device without a local browser, open the advanced option below.</p>
            <details class="card" style="margin-bottom:14px;padding:10px 14px"><summary style="cursor:pointer;font-weight:600">What gets installed &amp; how to remove it</summary><p style="margin:8px 0 4px">Installs the lightweight SSH MCP Pro background agent under your user account. Desktop control and browser sharing start off by default. Copying the command does not mark the device connected — this page checks for the live agent automatically.</p><p style="margin:4px 0 0">Preview stop/uninstall steps with <code>ssh-mcp-pro-agent uninstall-service</code> (apply with <code>--yes</code>, optionally <code>--purge-local</code>). Revoke cloud access separately under Devices.</p></details>
            <p id="setupWatchStatus" role="status" aria-live="polite" style="font-size:13px;color:var(--text-muted);margin-bottom:10px" hidden></p>

            <!-- Windows methods -->
            <div data-os-section="windows" \${selectedInstallOs === 'windows' ? '' : 'hidden'}>
              <div class="wizard-method-card">
                <div class="wizard-method-header">
                  <div class="wizard-method-title">Automatic stable updates <span class="badge-recommended">Recommended</span></div>
                </div>
                <label style="display:flex;align-items:center;gap:8px;margin:6px 0 8px;font-size:13px"><input id="autoUpdateToggleWin" type="checkbox" checked onchange="toggleSetupAutoUpdate('windows', this.checked)"> Automatically install stable updates</label>
                <p class="wizard-method-desc">Install a verified self-updating Windows agent. Requires trusted GitHub CLI on PATH. Uncheck to install with manual updates instead.</p>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Windows automatic update setup" onclick="copySnippet('cmdWinAuto')">Copy</button>
                  <span id="cmdWinAuto">\${escapeHtml(BROWSER_SETUP_COMMANDS.windowsAuto)}</span>
                </div>
              </div>

              <details class="wizard-more"><summary>Other ways to install</summary>
              <div class="wizard-method-card">
                <div class="wizard-method-header">
                  <div class="wizard-method-title">PowerShell setup script (manual updates)</div>
                </div>
                <p class="wizard-method-desc">Open PowerShell on the new device and paste this command. Installs Node.js if needed; Windows may ask for approval.</p>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Windows setup command" onclick="copySnippet('cmdWinOneLiner')">Copy</button>
                  <span id="cmdWinOneLiner">\${escapeHtml(BROWSER_SETUP_COMMANDS.windows)}</span>
                </div>
                <p style="font-size:11px; color:#647083; margin-top:8px;">Paste into PowerShell on the target computer, approve the browser request, then verify the device is Online.</p>
              </div>

              <div class="wizard-method-card">
                <div class="wizard-method-header">
                  <div class="wizard-method-title">npx (advanced)</div>
                </div>
                <p class="wizard-method-desc">Requires Node.js 24.24.0 or newer. Foreground mode: keep the terminal open.</p>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Windows foreground command" onclick="copySnippet('cmdWinNpx')">Copy</button>
                  <span id="cmdWinNpx">\${escapeHtml(BROWSER_SETUP_COMMANDS.windowsNpx)}</span>
                </div>
                <p style="font-size:11px; color:#647083; margin-top:8px;">Paste into PowerShell on the target computer, approve the browser request, then verify the device is Online.</p>
              </div>
              </details>
            </div>

            <!-- macOS methods -->
            <div data-os-section="macos" \${selectedInstallOs === 'macos' ? '' : 'hidden'}>
              <div class="wizard-method-card" style="cursor:default;">
                <div class="wizard-method-header">
                  <div class="wizard-method-title">Quick setup (manual updates)</div>
                </div>
                <p class="wizard-method-desc">Requires Node.js 24.24.0+ (24 or 26 LTS). Install Node from <a href="https://nodejs.org/en/download" target="_blank" rel="noopener noreferrer">nodejs.org</a> or <code>brew install node@24</code> first, then paste this command in Terminal to install the agent and LaunchAgent.</p>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy macOS setup command" onclick="copySnippet('cmdMacOneLiner')">Copy</button>
                  <span id="cmdMacOneLiner">\${escapeHtml(BROWSER_SETUP_COMMANDS.unix)}</span>
                </div>
                <p style="text-align:center; font-size:11px; color:#647083; margin-top:10px;"><a href="https://github.com/oaslananka/ssh-mcp-pro" target="_blank" rel="noopener noreferrer" style="color:#647083;">All these scripts are open source. You can view them on GitHub ↗</a></p>
              </div>

              <details class="wizard-more"><summary>Other ways to install</summary>
              <div class="wizard-method-card">
                <div class="wizard-method-header">
                  <div class="wizard-method-title">Foreground command (advanced)</div>
                </div>
                <p class="wizard-method-desc">Requires Node.js 24.24.0 or newer. Foreground mode: keep the terminal open.</p>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy macOS foreground command" onclick="copySnippet('cmdMacNpx')">Copy</button>
                  <span id="cmdMacNpx">\${escapeHtml(BROWSER_SETUP_COMMANDS.unixNpx)}</span>
                </div>
              </div>
              </details>
            </div>

            <!-- Linux methods -->
            <div data-os-section="linux" \${selectedInstallOs === 'linux' ? '' : 'hidden'}>
              <div class="wizard-method-card">
                <div class="wizard-method-header">
                  <div class="wizard-method-title">Automatic stable updates <span class="badge-recommended">Recommended</span></div>
                </div>
                <label style="display:flex;align-items:center;gap:8px;margin:6px 0 8px;font-size:13px"><input id="autoUpdateToggleLinux" type="checkbox" checked onchange="toggleSetupAutoUpdate('linux', this.checked)"> Automatically install stable updates</label>
                <p class="wizard-method-desc">Install a verified self-updating Linux agent. Requires a user systemd session and root-owned GitHub CLI (<code>/usr/bin/gh</code> or <code>/usr/local/bin/gh</code>). Uncheck to install with manual updates instead.</p>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Linux automatic update setup" onclick="copySnippet('cmdLinuxAuto')">Copy</button>
                  <span id="cmdLinuxAuto">\${escapeHtml(BROWSER_SETUP_COMMANDS.linuxAuto)}</span>
                </div>
              </div>

              <details class="wizard-more"><summary>Other ways to install</summary>
              <div class="wizard-method-card" style="cursor:default;">
                <div class="wizard-method-header">
                  <div class="wizard-method-title">Quick setup (manual updates)</div>
                </div>
                <p class="wizard-method-desc">Requires Node.js 24.24.0+ (24 LTS recommended). Install Node.js first, then paste this command in your Linux terminal to install and start the user systemd service.</p>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Linux setup command" onclick="copySnippet('cmdLinuxOneLiner')">Copy</button>
                  <span id="cmdLinuxOneLiner">\${escapeHtml(BROWSER_SETUP_COMMANDS.unix)}</span>
                </div>
                <p style="text-align:center; font-size:11px; color:#647083; margin-top:10px;"><a href="https://github.com/oaslananka/ssh-mcp-pro" target="_blank" rel="noopener noreferrer" style="color:#647083;">All these scripts are open source. You can view them on GitHub ↗</a></p>
              </div>

              <div class="wizard-method-card">
                <div class="wizard-method-header">
                  <div class="wizard-method-title">Foreground command (advanced)</div>
                </div>
                <p class="wizard-method-desc">Requires Node.js 24.24.0 or newer. Foreground mode: keep the terminal open.</p>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Linux foreground command" onclick="copySnippet('cmdLinuxNpx')">Copy</button>
                  <span id="cmdLinuxNpx">\${escapeHtml(BROWSER_SETUP_COMMANDS.unixNpx)}</span>
                </div>
              </div>
              </details>
            </div>

            <div class="wizard-footer-link">
              Want to use a server we host instead of your own computer? <a href="https://github.com/oaslananka/ssh-mcp-pro/issues" target="_blank" rel="noopener noreferrer">Tell us ↗</a>
            </div>
          </div>\`;

        const manualEnrollmentCard = \`
          <details class="card" style="max-width:620px; margin:0 auto 30px;" \${localBrowserLink ? 'open' : ''}>
            <summary style="cursor:pointer; font-weight:600; font-size:15px; margin-bottom:12px;">Another computer without a browser, or a setup token (advanced)</summary>
            <p style="color:var(--text-muted); font-size:13px; margin-bottom:20px;">\${localBrowserLink ? 'Approve the local agent waiting in your terminal. The one-time credential stays inside your browser and device; do not copy it into chat.' : 'For another device without a local browser, generate a short-lived setup token and run the matching command there. Do not share tokens in chat.'}</p>
            \${localBrowserLink ? '<p style="color:var(--text-muted); font-size:13px; margin-bottom:16px;">Chrome may ask to access other apps and services on this device. Bring this browser window to the front and choose Allow for this trusted site. If the prompt is hidden, check Chrome’s address bar; the connection check stops after one minute so you can retry.</p>' : ''}
            <div class="os-chooser" aria-label="Choose device operating system" role="group">
              <span>Which operating system?</span>
              <div class="os-chooser-options">
                <button type="button" class="os-choice active" data-install-os="windows" aria-pressed="true" onclick="chooseInstallOS('windows')">Windows</button>
                <button type="button" class="os-choice" data-install-os="linux" aria-pressed="false" onclick="chooseInstallOS('linux')">Linux / WSL</button>
                <button type="button" class="os-choice" data-install-os="macos" aria-pressed="false" onclick="chooseInstallOS('macos')">macOS</button>
              </div>
            </div>
            <div data-os-section="linux" style="display:\${localBrowserLink ? 'none' : 'block'}; margin-bottom:20px; padding:14px; border:1px solid var(--card-border); border-radius:8px;">
              <h3 style="margin-bottom:8px; font-size:14px;">Linux / WSL: Set up with your browser</h3>
              <p style="color:var(--text-muted); font-size:13px; margin-bottom:12px;">Copy this command to the device you want to enroll. Open the URL printed in its terminal in a browser on that same device, sign in and approve. No token copying or sudo required.</p>
              <div class="code-box">
                <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy token-free Linux browser setup" onclick="copySnippet('cmdBrowser')">Copy</button>
                <span id="cmdBrowser">\${escapeHtml(BROWSER_LINUX_COMMAND)}</span>
              </div>
            </div>
            <div style="display:flex; gap:16px; margin-bottom:24px; flex-wrap:wrap;">
              <div style="flex:1; min-width:240px;">
                <label for="enrollAlias" style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Device name</label>
                <input id="enrollAlias" type="text" placeholder="e.g. production-bastion, home-server" style="width:100%; padding:10px; border-radius:6px; background:#090d13; border:1px solid var(--card-border); color:#fff; font-size:14px;">
              </div>
              <div style="flex:1; min-width:240px;">
                <label for="enrollProfile" style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Access level</label>
                <select id="enrollProfile" style="width:100%; padding:10px; border-radius:6px; background:#090d13; border:1px solid var(--card-border); color:#fff; font-size:14px;">
                  <option value="read-only" selected>Read-Only (Status, Logs, Read Files)</option>
                  <option value="operations">Operations (Restart Services, Docker, Safe Shell)</option>
                  <option value="full-admin">Full Admin (Root sudo, File Write, Service Admin)</option>
                </select>
              </div>
            </div>
            <label style="display:flex;align-items:center;gap:8px;margin:0 0 16px;font-size:13px;color:var(--text-main);"><input id="enrollShareActiveApps" type="checkbox" checked> Automatically allow my active connected AI apps to access this device</label>
            <button id="generateEnrollmentButton" type="button" class="btn btn-primary" onclick="generateEnrollment()">\${localBrowserLink ? 'Approve This Device' : 'Generate setup commands'}</button>
            <p id="enrollError" role="alert" hidden style="color:var(--danger, #f85149); margin-top:12px;"></p>

            <div id="enrollOutput" style="margin-top:24px; display:none;">
              <p id="enrollStatus" role="status" aria-live="polite" style="margin-bottom:12px; color:var(--text-muted);"></p>
              <button id="enrollViewDevice" type="button" class="btn btn-primary" hidden style="display:none; margin-bottom:16px;" onclick="switchTab('devices')">View connected device</button>
              <div id="manualInstallCommands" style="display:\${localBrowserLink ? 'none' : 'block'};">
              <h3 style="margin-bottom:12px; color:#fff;">Step 2 — Run the setup command for your system:</h3>

              <div data-os-section="linux" style="margin-bottom:16px;">
                <div style="font-weight:600; font-size:13px; color:var(--blue); margin-bottom:4px;">🐧 Linux (systemd)</div>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Linux install command" onclick="copySnippet('cmdLinux')">Copy</button>
                  <span id="cmdLinux"></span>
                </div>
              </div>

              <div data-os-section="windows" style="margin-bottom:16px;">
                <div style="font-weight:600; font-size:13px; color:var(--blue); margin-bottom:4px;">🪟 Windows (PowerShell)</div>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Windows install command" onclick="copySnippet('cmdWindows')">Copy</button>
                  <span id="cmdWindows"></span>
                </div>
              </div>

              <div data-os-section="macos">
                <div style="font-weight:600; font-size:13px; color:var(--blue); margin-bottom:4px;">📦 Manual Node CLI (foreground)</div>
                <p style="font-size:12px; color:var(--text-muted); margin-bottom:6px;">Advanced Linux/macOS fallback: the terminal must stay open. Use an OS service installer for automatic restart.</p>
                <div class="code-box">
                  <button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Node install command" onclick="copySnippet('cmdNpm')">Copy</button>
                  <span id="cmdNpm"></span>
                </div>
              </div>
              </div>
            </div>
          </details>\`;
        return localBrowserLink ? manualEnrollmentCard + wizardMarkup : wizardMarkup + manualEnrollmentCard;
      }

      if (activeTab === 'clients') {
        return \`
          <section class="integration-feature">
            <p class="eyebrow">ONE SECURE CONNECTION</p>
            <h2>Connect your favorite AI assistant</h2>
            <p>Copy this MCP server URL into the app you use, then sign in with the same account as your devices.</p>
            <div class="code-box connection-url"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy MCP server URL" onclick="copySnippet('sharedMcpUrl')">Copy URL</button><span id="sharedMcpUrl">\${MCP_URL}</span></div>
          </section>
          <div class="platform-grid" aria-label="AI app connection instructions">
            <article class="platform-card"><span class="platform-symbol chatgpt" aria-hidden="true">✳</span><h3>ChatGPT</h3><p>In a supported workspace, open Plugins and add a custom MCP server. Paste the URL above and authorize access.</p><small>ChatGPT Work · OAuth connection</small></article>
            <article class="platform-card"><span class="platform-symbol claude" aria-hidden="true">✴</span><h3>Claude</h3><p>Open Customize → Connectors → Add custom connector. Paste the URL and sign in.</p><small>Claude Web · Custom connector</small></article>
            <article class="platform-card"><span class="platform-symbol gemini" aria-hidden="true">✦</span><h3>Gemini</h3><p>Eligible personal accounts can add the MCP URL under Connected Apps on the Gemini website. Availability varies by region. Google registration and review are separate.</p><small>Gemini Web · Developer Mode</small></article>
          </div>
          <div class="integration-next"><span class="live-indicator" aria-hidden="true"></span><p>Choose an online device in your AI chat after connecting. Available tools depend on your account and its permissions.</p></div>
          <details class="advanced-integrations">
            <summary>Advanced setup and configuration examples <span aria-hidden="true">⌄</span></summary>
            <div class="grid-2">
            <div class="card">
              <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
                <span style="font-size:24px;">🤖</span>
                <h3>Claude Desktop & Claude Code</h3>
              </div>
              <p style="font-size:13px; color:var(--text-muted); margin-bottom:12px;">For remote access in Claude or Claude Desktop: <strong>Customize &gt; Connectors &gt; Add custom connector</strong>, enter this URL, then sign in. Local Desktop servers still use <code>claude_desktop_config.json</code>.</p>
              <div style="font-size:12px; font-weight:700; color:var(--blue);">Claude remote custom connector URL:</div>
              <div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Claude remote MCP URL" onclick="copySnippet('cfgClaudeRemote')">Copy</button><span id="cfgClaudeRemote">\${MCP_URL}</span></div>
              <div style="font-size:12px; font-weight:700; color:var(--blue); margin-top:12px;">Claude Code remote (run in a terminal):</div>
              <div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Claude Code command" onclick="copySnippet('cfgClaudeCode')">Copy</button><span id="cfgClaudeCode">claude mcp add --transport http ssh-mcp-pro \${MCP_URL}</span></div>
              <div style="font-size:12px; font-weight:700; color:#7ee787; margin-top:12px;">Claude Desktop local stdio:</div>
              <div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Claude Desktop config" onclick="copySnippet('cfgClaudeLocal')">Copy</button><span id="cfgClaudeLocal">{\\n  "mcpServers": {\\n    "ssh-mcp-pro": {\\n      "command": "ssh-mcp-pro",\\n      "args": []\\n    }\\n  }\\n}</span></div>
            </div>

            <div class="card">
              <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
                <span style="font-size:24px;">💬</span>
                <h3>ChatGPT MCP Plugin</h3>
              </div>
              <p style="font-size:13px; color:var(--text-muted); margin-bottom:12px;">In supported ChatGPT workspaces, open <strong>Plugins &gt; Add custom MCP server</strong>, paste the URL below and configure OAuth. Custom GPT Actions are a separate OpenAPI-based feature.</p>
              <div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy ChatGPT MCP URL" onclick="copySnippet('cfgChatGptMcp')">Copy</button><span id="cfgChatGptMcp">\${MCP_URL}</span></div>
            </div>

            <div class="card">
              <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
                <span style="font-size:24px;">✨</span>
                <h3>Gemini API (Interactions)</h3>
              </div>
              <p style="font-size:13px; color:var(--text-muted); margin-bottom:12px;">Use this Remote MCP tool definition with the Gemini API Interactions endpoint. Configure a valid OAuth bearer credential separately (for example via managed agent credentials); the URL alone does not authenticate. This is not a Gemini web-extension manifest. <a href="https://ai.google.dev/gemini-api/docs/function-calling" target="_blank" rel="noopener noreferrer">Gemini Remote MCP docs</a>.</p>
              <div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Gemini MCP config" onclick="copySnippet('cfgGemini')">Copy</button><span id="cfgGemini">{\\n  "type": "mcp_server",\\n  "name": "ssh_mcp_pro",\\n  "url": "\${MCP_URL}"\\n}</span></div>
            </div>

            <div class="card">
              <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
                <span style="font-size:24px;">💻</span>
                <h3>VS Code / Cursor / Windsurf</h3>
              </div>
              <p style="font-size:13px; color:var(--text-muted); margin-bottom:12px;">Copy the configuration for your chosen client. VS Code/Copilot portable files use <code>mcpServers</code>; the VS Code workspace format uses <code>servers</code>. Sign in through your client&#39;s OAuth flow.</p>
              <div style="font-size:12px; font-weight:700; color:var(--blue); margin-top:12px;">Copilot portable — <code>.mcp.json</code></div>
              <div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy VS Code portable config" onclick="copySnippet('cfgVsCodePortable')">Copy</button><span id="cfgVsCodePortable">{\\n  "mcpServers": {\\n    "ssh-mcp-pro": {\\n      "type": "http",\\n      "url": "\${MCP_URL}"\\n    }\\n  }\\n}</span></div>
              <div style="font-size:12px; font-weight:700; color:var(--blue); margin-top:12px;">VS Code workspace (compatible) — <code>.vscode/mcp.json</code></div>
              <div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy VS Code workspace config" onclick="copySnippet('cfgVsCode')">Copy</button><span id="cfgVsCode">{\\n  "servers": {\\n    "ssh-mcp-pro": {\\n      "type": "http",\\n      "url": "\${MCP_URL}"\\n    }\\n  }\\n}</span></div>
              <div style="font-size:12px; font-weight:700; color:var(--blue); margin-top:12px;">Cursor — <code>.cursor/mcp.json</code></div>
              <div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Cursor MCP config" onclick="copySnippet('cfgCursor')">Copy</button><span id="cfgCursor">{\\n  "mcpServers": {\\n    "ssh-mcp-pro": {\\n      "url": "\${MCP_URL}"\\n    }\\n  }\\n}</span></div>
              <div style="font-size:12px; font-weight:700; color:var(--blue); margin-top:12px;">Windsurf — <code>mcp_config.json</code></div>
              <div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Windsurf MCP config" onclick="copySnippet('cfgWindsurf')">Copy</button><span id="cfgWindsurf">{\\n  "mcpServers": {\\n    "ssh-mcp-pro": {\\n      "serverUrl": "\${MCP_URL}"\\n    }\\n  }\\n}</span></div>
            </div>
          </div>
          </details>
        \`;
      }

      if (activeTab === 'ai-clients') return renderAiClientsPanel();

      if (activeTab === 'audit') {
        if (!auditLoaded) return '<div class="card device-loading" role="status">Loading activity…</div>';
        if (auditError) return '<div class="card feedback-error" role="alert"><h2>Could not load activity</h2><p>Recent events are unavailable. Check your connection and try again.</p><button type="button" class="btn btn-primary" onclick="loadAudit()">Try again</button></div>';
        if (auditList.length === 0) {
          return '<div class="card empty-box">No audit events recorded yet.</div>';
        }
        return \`
          <div class="card" style="padding:0; overflow:hidden; border:1px solid #1e2430; border-radius:14px;">
            <table style="width:100%; border-collapse:collapse; font-size:13px; text-align:left;">
              <thead style="background:#151922; border-bottom:1px solid #1e2430;">
                <tr>
                  <th style="padding:14px 18px; color:#8e9bb0; font-size:11px; text-transform:uppercase; letter-spacing:.05em; font-weight:600;">Timestamp</th>
                  <th style="padding:14px 18px; color:#8e9bb0; font-size:11px; text-transform:uppercase; letter-spacing:.05em; font-weight:600;">Event</th>
                  <th style="padding:14px 18px; color:#8e9bb0; font-size:11px; text-transform:uppercase; letter-spacing:.05em; font-weight:600;">Severity</th>
                  <th style="padding:14px 18px; color:#8e9bb0; font-size:11px; text-transform:uppercase; letter-spacing:.05em; font-weight:600;">Target</th>
                </tr>
              </thead>
              <tbody>
                \${groupAuditEvents(auditList).map(row => \`
                  <tr style="border-bottom:1px solid #1a202c; transition:background .15s ease;">
                    <td style="padding:14px 18px; font-family:var(--font-mono); color:var(--text-muted); font-size:12px;">\${new Date(row.time).toLocaleTimeString([], { hour12: false })}</td>
                    <td style="padding:14px 18px; font-weight:600; color:#ffffff;">\${escapeHtml(row.label)}\${row.client ? '<div style="font-weight:400; color:var(--text-muted); font-size:12px;">via ' + escapeHtml(row.client) + '</div>' : ''}</td>
                    <td style="padding:14px 18px;"><span class="badge \${row.severity === 'info' ? 'badge-blue' : (row.severity === 'warn' ? 'badge-warn' : (row.severity === 'error' || row.severity === 'critical' ? 'badge-danger' : 'badge-gray'))}">\${escapeHtml(String(row.severity))}</span></td>
                    <td style="padding:14px 18px; font-family:var(--font-mono); color:var(--text-muted); font-size:12px;">\${escapeHtml(row.target)}</td>
                  </tr>
                \`).join('')}
              </tbody>
            </table>
          </div>
        \`;
      }
    }

`;
