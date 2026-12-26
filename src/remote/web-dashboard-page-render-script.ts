import {
  landingHeroAsHtml,
  landingLocalAsHtml,
  landingOnboardingAsHtml,
} from "./web-dashboard-landing.js";
import { DASHBOARD_ACTIVITY_SCRIPT } from "./web-dashboard-activity-script.js";
import { DASHBOARD_ADD_BROWSER_SCRIPT } from "./web-dashboard-add-browser-script.js";
import { DASHBOARD_ADD_DEVICE_SCRIPT } from "./web-dashboard-add-device-script.js";
import { DASHBOARD_CONNECT_AI_SCRIPT } from "./web-dashboard-connect-ai-script.js";

/** The signed-out page. Its markup is static and shared with the public home page. */
export const DASHBOARD_LANDING_HTML_SCRIPT = `    function renderLanding() {
      return \`
        <div class="landing-shell">
          ${landingHeroAsHtml({ google: true, github: true })}
          ${landingOnboardingAsHtml()}
          ${landingLocalAsHtml()}
        </div>
      \`;
    }
`;

export const DASHBOARD_PAGE_RENDER_SCRIPT = `${DASHBOARD_ACTIVITY_SCRIPT}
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
      if(!children.length)return '';
      const heading=computer?'Browsers on this computer':'Independent browsers';
      const revoke=computer && computer.status!=='revoked'
        ? \`<button type="button" class="btn btn-quiet-danger btn-sm" data-id="\${escapeHtml(computer.id)}" onclick="revokeComputerGroup(this)">Revoke computer and browsers</button>\`
        : '';
      return \`<section class="linked-browsers" aria-label="\${heading}">
        <div class="linked-head">
          <span class="linked-title">\${heading}<span class="linked-count">\${children.length}</span></span>
          \${revoke}
        </div>
        <div class="linked-list">\${children.map(renderDeviceEntry).join('')}</div></section>\`;
    }
    function renderDeviceShareNotice(dev) {
      const names = Array.from(new Set((dev.unsharedConnections || []).map(c => c.name))).join(' and ');
      if (!names) return '';
      return \`<div class="device-share-notice" role="note"><span>\${escapeHtml(names)} can’t see this device yet.</span>
        <button type="button" class="btn btn-primary btn-sm" data-id="\${escapeHtml(dev.id)}" onclick="shareDevice(this)">Share with \${escapeHtml(names)}</button></div>\`;
    }

    function deviceMeta(dev) {
      const host = isPairedBrowser(dev) ? '' : dev.host_metadata?.hostname || '';
      const apps = Array.from(new Set((dev.aiConnections || []).map(c => c.name))).join(', ');
      return [host.toLowerCase() === String(dev.alias).toLowerCase() ? '' : host, apps ? 'Used by ' + apps : 'Not shared with an AI app']
        .filter(Boolean).join(' · ');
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
                  <span class="device-meta">\${escapeHtml(deviceMeta(dev))}</span></span>
                </span>
                <span class="device-row-status"><span class="status-pill \${dev.isLiveConnected ? 'online' : dev.status === 'revoked' ? 'revoked' : dev.status === 'pending' ? 'pending' : 'offline'}"><span aria-hidden="true"></span>\${dev.isLiveConnected ? 'Online' : dev.status === 'revoked' ? 'Access revoked' : dev.status === 'pending' ? 'Awaiting setup' : 'Offline'}</span>
                  <span class="device-manage-label">Manage <span aria-hidden="true"></span></span>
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
    function renderDevicesPanel() {
      if (!devicesLoaded) {
        return '<div class="card device-loading" role="status">Loading your connected devices…</div>';
      }
      if (devicesError) {
        return '<div class="card feedback-error" role="alert"><h2>Could not load your devices</h2><p>Check your internet connection and try again. Your existing devices and permissions have not been changed.</p><button type="button" class="btn btn-primary" onclick="retryDevices()">Try again</button></div>';
      }
      if (devicesList.length === 0) {
        const choice = (tab, icon, title, text, action) => \`<button type="button" class="choice-card" onclick="switchTab('\${tab}')">
            <span class="choice-icon" aria-hidden="true">\${deviceIconSvg(icon)}</span>
            <strong>\${title}</strong><span>\${text}</span>
            <span class="choice-action">\${action} <span aria-hidden="true">→</span></span></button>\`;
        return '<div class="choice-grid">' +
          choice('add-browser', { id: 'agt_browser_' }, 'My browser', 'Your AI opens pages and works on sites you allow. Only an extension, about a minute.', 'Connect a browser') +
          choice('add-device', { id: '', host_metadata: { platform: 'win32' } }, 'My computer', 'Your AI checks status, reads files and helps on Windows, macOS or Linux. One command.', 'Connect a computer') +
          '</div><p class="choice-note">You can add the other one later.</p>';
      }
      const count = devicesList.length;
      return \`<section class="device-list-card card" aria-label="Your enrolled devices">
          <div class="device-list-heading"><h2>\${count} device\${count === 1 ? '' : 's'} <span>· \${devicesList.filter(d => d.isLiveConnected).length} online</span></h2><button class="btn btn-outline btn-sm" type="button" onclick="loadDevices()">Refresh</button></div>
          <div class="device-list-body">
          \${devicesList.filter(dev=>!isPairedBrowser(dev)).map(renderDeviceEntry).join('')}
          \${renderLinkedBrowsers(null)}
          </div>
        </section>
        \${strictVisibilityEnabled ? '' : '<p class="device-list-note">Older AI sessions may still have access to devices that are not shared. Manage them under AI apps.</p>'}\`;
    }

    function renderTabContent() {
      switch (activeTab) {
        case 'usage': return renderUsagePanel();
        case 'admin': return renderAdminPanel();
        case 'devices': return renderDevicesPanel();
        case 'add-browser': return renderAddBrowser();
        case 'add-device': return localBrowserLink ? renderLocalApproval() : renderAddDevice();
        case 'clients': return renderConnectAi();
        case 'ai-clients': return renderAiClientsPanel();
        case 'audit': return renderActivityPanel();
      }
    }
${DASHBOARD_ADD_BROWSER_SCRIPT}${DASHBOARD_ADD_DEVICE_SCRIPT}${DASHBOARD_CONNECT_AI_SCRIPT}
`;
