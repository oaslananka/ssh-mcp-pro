import {
  landingHeroAsHtml,
  landingLocalAsHtml,
  landingOnboardingAsHtml,
} from "./web-dashboard-landing.js";
import { DASHBOARD_ACTIVITY_SCRIPT } from "./web-dashboard-activity-script.js";
import { DASHBOARD_ADD_BROWSER_SCRIPT } from "./web-dashboard-add-browser-script.js";
import { DASHBOARD_ADD_DEVICE_SCRIPT } from "./web-dashboard-add-device-script.js";
import { DASHBOARD_CONNECT_AI_SCRIPT } from "./web-dashboard-connect-ai-script.js";
import { DASHBOARD_DEVICE_PANEL_SCRIPT } from "./web-dashboard-device-panel-script.js";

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

export const DASHBOARD_PAGE_RENDER_SCRIPT = `${DASHBOARD_ACTIVITY_SCRIPT}${DASHBOARD_DEVICE_PANEL_SCRIPT}
    let devicesCheckedAt = '';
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
      const revoked=dev.status==='revoked';
      const id='browser-computer-'+escapeHtml(dev.id);
      const options=devicesList.filter(d=>!isPairedBrowser(d) && ['online','offline'].includes(d.status))
        .map(d=>\`<option value="\${escapeHtml(d.id)}" \${d.id===link.computerId?'selected':''}>\${escapeHtml(d.alias)}</option>\`).join('');
      const defaults=(dev.aiConnections||[]).filter(c=>typeof c.defaultBrowser==='boolean').map(c=>
        \`<button class="btn btn-outline btn-sm" type="button" data-id="\${escapeHtml(dev.id)}" data-connection="\${escapeHtml(c.id)}" onclick="saveBrowserProfile(this)" \${c.defaultBrowser||revoked?'disabled':''}>\${c.defaultBrowser?'Default for ':'Use as default for '}\${escapeHtml(c.name)}</button>\`).join('');
      return '<section class="device-group"><h3>Organize</h3>' +
        deviceSetting(id, 'Computer', 'Shows this browser under one of your computers. It does not change what your AI may use.',
          \`<select id="\${id}" aria-describedby="\${id}-help" class="btn btn-outline btn-sm" data-id="\${escapeHtml(dev.id)}" onchange="saveBrowserProfile(this)" \${revoked?'disabled':''}>
          <option value="">Independent browser</option>\${options}</select>\`) +
        '<div class="device-group-actions">' + defaults + \`<button type="button" class="btn btn-outline btn-sm" onclick="switchTab('ai-clients')">Choose which AI apps may use it</button></div></section>\`;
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
              <details class="device-controls" data-keep="\${escapeHtml(dev.id)}"><summary class="device-row">
                <span class="device-info">
                  <span class="device-icon" aria-hidden="true">\${deviceIconSvg(dev)}</span>
                  <span class="device-ident"><span class="device-name">\${escapeHtml(dev.alias)}</span>
                  <span class="device-chips">
                    <span class="device-chip">\${escapeHtml(isPairedBrowser(dev) ? (dev.browserProfile?.family || 'Paired browser') : ({ win32: 'Windows', darwin: 'macOS', linux: 'Linux', freebsd: 'FreeBSD' })[dev.host_metadata?.platform] || dev.host_metadata?.os || 'Computer')}</span>
                    \${browserProfile ? '' : \`<span class="device-chip">\${escapeHtml(dev.profile === 'full-admin' ? 'Full admin' : dev.profile === 'operations' ? 'Operations' : dev.profile === 'read-only' ? 'Read only' : dev.profile === 'custom' ? 'Custom' : dev.profile)}</span>\`}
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
                    \${renderDevicePanel(dev)}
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
        '<button type="button" class="btn btn-outline btn-sm" onclick="refreshDevices(this)">Refresh device status</button></details>';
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
          <div class="device-list-heading"><h2>\${count} device\${count === 1 ? '' : 's'} <span>· \${devicesList.filter(d => d.isLiveConnected).length} online</span></h2><div class="refresh-group"><span role="status">\${devicesCheckedAt ? 'Checked at ' + escapeHtml(devicesCheckedAt) : ''}</span><button class="btn btn-outline btn-sm" type="button" onclick="refreshDevices(this)">Refresh</button></div></div>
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
