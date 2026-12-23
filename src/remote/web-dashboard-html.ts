import { DASHBOARD_DEVICE_MANAGEMENT_SCRIPT } from "./web-dashboard-device-management-script.js";
import { DASHBOARD_DEVICE_HEALTH_SCRIPT } from "./web-dashboard-device-health-script.js";
import { DASHBOARD_PAGE_RENDER_SCRIPT } from "./web-dashboard-page-render-script.js";
import { DASHBOARD_ADMIN_SCRIPT } from "./web-dashboard-admin-script.js";
import { DASHBOARD_ACCOUNT_SCRIPT } from "./web-dashboard-account-script.js";
import { DASHBOARD_AI_REMOVAL_SCRIPT } from "./web-dashboard-ai-removal-script.js";
import { DASHBOARD_AI_CLIENT_SCRIPT } from "./web-dashboard-ai-client-script.js";
import { DASHBOARD_AI_PROFILE_SCRIPT } from "./web-dashboard-ai-profile-script.js";
import { buildDashboardBrowserSetupCommands } from "./dashboard-enrollment-commands.js";
import { DASHBOARD_STYLES } from "./web-dashboard-styles.js";
import { BRAND_STYLES } from "./web-dashboard-brand-styles.js";
import { DASHBOARD_BRAND_FINGERPRINT } from "./web-dashboard-brand.js";
import { EXPERIENCE_STYLES } from "./web-dashboard-experience-styles.js";
import { HIERARCHY_STYLES } from "./web-dashboard-hierarchy-styles.js";
import { AI_CLIENT_STYLES } from "./web-dashboard-ai-client-styles.js";
import { DASHBOARD_ENROLLMENT_FEEDBACK_SCRIPT } from "./dashboard-enrollment-feedback-script.js";
export function renderDashboardHtml(
  initialUserBase64: string,
  mcpUrlJson: string,
  publicUrlJson: string,
  authProvidersJson = '{"google":true,"github":true}',
): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>SSH MCP Pro · Connect your devices to AI</title>
  <meta name="theme-color" content="#10111F">
  <meta name="description" content="Connect your own devices to ChatGPT, Claude and Gemini with controlled SSH MCP access.">
  <link rel="icon" type="image/x-icon" href="/favicon.ico?v=${DASHBOARD_BRAND_FINGERPRINT}">
  <link rel="icon" type="image/png" sizes="16x16" href="/brand/favicon-16.png?v=${DASHBOARD_BRAND_FINGERPRINT}">
  <link rel="icon" type="image/png" sizes="32x32" href="/brand/favicon-32.png?v=${DASHBOARD_BRAND_FINGERPRINT}">
  <link rel="icon" type="image/png" sizes="192x192" href="/brand/icon-192.png?v=${DASHBOARD_BRAND_FINGERPRINT}">
  <link rel="apple-touch-icon" sizes="180x180" href="/brand/apple-touch-icon.png?v=${DASHBOARD_BRAND_FINGERPRINT}">
  <link rel="manifest" href="/site.webmanifest?v=${DASHBOARD_BRAND_FINGERPRINT}">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>${DASHBOARD_STYLES}
${BRAND_STYLES}
${EXPERIENCE_STYLES}
${HIERARCHY_STYLES}
${AI_CLIENT_STYLES}</style>
</head>
<body>
  <header class="public-header">
    <a class="logo-area" href="/" aria-label="SSH MCP Pro home">
      <img class="brand-mark" src="/brand/ssh-mcp-pro-icon.png?v=${DASHBOARD_BRAND_FINGERPRINT}" width="46" height="46" alt="SSH MCP Pro">
      <span><span class="brand-title">SSH MCP Pro</span><span class="brand-sub">Your computers, connected to AI</span></span>
    </a>
    <div class="user-area" id="headerUserArea"></div>
  </header>

  <div class="container" id="appRoot">
    <!-- Rendered by client script based on currentUser -->
  </div>

  <dialog id="deviceActionDialog" class="device-action-dialog" aria-labelledby="deviceActionTitle" aria-describedby="deviceActionDescription">
    <h2 id="deviceActionTitle"></h2>
    <p id="deviceActionDescription"></p>
    <p id="deviceActionFeedback" role="alert" hidden></p>
    <div class="device-dialog-actions">
      <button id="deviceActionCancel" type="button" class="btn btn-outline" onclick="cancelDeviceAction()" autofocus>Cancel</button>
      <button id="deviceActionConfirm" type="button" class="btn btn-danger" onclick="confirmDeviceAction()">Remove device</button>
    </div>
  </dialog>
  <dialog id="aiRemoveDialog" class="device-action-dialog" aria-labelledby="aiRemoveTitle" aria-describedby="aiRemoveDescription">
    <h2 id="aiRemoveTitle"></h2>
    <p id="aiRemoveDescription">This permanently removes the disconnected connection record and its credentials. Your devices, other AI connections and audit history are unchanged.</p>
    <p id="aiRemoveFeedback" role="alert" hidden></p>
    <div class="device-dialog-actions">
      <button id="aiRemoveCancel" type="button" class="btn btn-outline" onclick="cancelAiRemove()" autofocus>Cancel</button>
      <button id="aiRemoveConfirm" type="button" class="btn btn-danger" onclick="confirmAiRemove()">Remove connection</button>
    </div>
  </dialog>
  <script>
    const INITIAL_USER = JSON.parse(atob("${initialUserBase64}"));
    const MCP_URL = ${mcpUrlJson};
    const AUTH_PROVIDERS = ${authProvidersJson};
    const PUBLIC_URL = ${publicUrlJson};
    const BROWSER_SETUP_COMMANDS = ${JSON.stringify(buildDashboardBrowserSetupCommands(JSON.parse(publicUrlJson) as string))};
    const BROWSER_LINUX_COMMAND = BROWSER_SETUP_COMMANDS.unix;

    let currentUser = INITIAL_USER;
    let activeTab = 'devices';
    let devicesList = [];
    let devicesLoaded = false;
    let devicesError = '';
    let deviceNotice = '';
    let deviceLoadGeneration = 0;
    // Most people connect the computer they are sitting at, so start on its own
    // platform instead of always on Windows.
    function detectInstallOs() {
      try {
        const hint = (navigator.userAgentData && navigator.userAgentData.platform) ||
          navigator.platform || navigator.userAgent || '';
        if (/android|iphone|ipad/i.test(navigator.userAgent || '')) return 'windows';
        if (/mac/i.test(hint)) return 'macos';
        if (/linux|x11|cros/i.test(hint)) return 'linux';
      } catch {
        // Fall back to the historical default below.
      }
      return 'windows';
    }
    let selectedInstallOs = detectInstallOs();
    let auditList = [];
    let auditLoaded = false;
    let auditError = '';
    let usageData = currentUser && currentUser.userUsage ? { userUsage: currentUser.userUsage } : null;
    let aiClientsList = [];
    let aiConnectionsList = [];
    let aiProfilesList = [];
    let strictVisibilityEnabled = false;
    let shellToolsEnabled = false;
    let aiClientsLoaded = false;
    let aiClientsError = '';
    let aiClientNotice = '';
    let aiHistoryOpen = false;
    let aiOAuthOpen = false;
    let aiOAuthHistoryOpen = false;
    let aiLoadGeneration = 0;

    ${DASHBOARD_ENROLLMENT_FEEDBACK_SCRIPT}

    function escapeHtml(value) {
      return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
      })[char]);
    }

    function renderHeader() {
      const container = document.getElementById('headerUserArea');
      if (currentUser) {
        container.innerHTML = '<a class="btn btn-outline btn-sm" href="/dashboard">Open workspace</a>';
      } else if (AUTH_PROVIDERS.google || AUTH_PROVIDERS.github) {
        container.innerHTML = '<a href="' + (AUTH_PROVIDERS.google ? '/auth/login/google' : '/auth/login/github') +
          '" class="btn btn-primary btn-sm">Open workspace</a>';
      } else {
        container.innerHTML = '<span class="badge badge-gray">Local setup</span>';
      }
    }

    function renderApp() {
      const root = document.getElementById('appRoot');
      document.body?.classList?.toggle('workspace-active', !!currentUser);
      if (!currentUser) {
        root.innerHTML = renderLanding();
        if (!AUTH_PROVIDERS.google && !AUTH_PROVIDERS.github) {
          const warning = document.getElementById('providerSetup');
          if (warning) warning.hidden = false;
        }
        if (!AUTH_PROVIDERS.google) document.querySelector('.auth-btn-google')?.setAttribute('hidden', '');
        if (!AUTH_PROVIDERS.github) document.querySelector('.auth-btn-github')?.setAttribute('hidden', '');
        return;
      }
      const pageMeta = {
        devices: { title: 'Your devices', description: 'The computers and servers you have connected to SSH MCP Pro.' },
        'add-device': { title: 'Connect a device', description: 'Add a computer you own and choose what AI can do on it.' },
        clients: { title: 'AI Setup', description: 'Connect ChatGPT, Claude or another compatible AI app to your MCP endpoint.' },
        'ai-clients': { title: 'Connected AI Apps', description: 'Manage existing AI connections and their device access.' },
        audit: { title: 'Open activity', description: 'Review actions requested through your connected devices.' },
        usage: { title: 'Usage', description: 'Tool calls, quota limits, and execution metrics for your account.' },
        admin: { title: 'Admin', description: 'Accounts, usage and access controls for the whole service. Visible to service owners only.' },
      }[activeTab] || { title: 'Your devices', description: '' };
      const navSvg = paths => '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
      const navIcons = {
        devices: navSvg('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>'),
        'add-device': navSvg('<rect x="3" y="5" width="18" height="15" rx="3"/><path d="M12 9v7m-3.5-3.5h7"/>'),
        clients: navSvg('<path d="M12 3l1.8 6.2L20 11l-6.2 1.8L12 19l-1.8-6.2L4 11l6.2-1.8L12 3ZM19 18l.7 1.3L21 20l-1.3.7L19 22l-.7-1.3L17 20l1.3-.7L19 18Z"/>'),
        'ai-clients': navSvg('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 9h8M8 13h8M8 17h5"/>'),
        audit: navSvg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
        usage: navSvg('<path d="M4 20V9m5 11V5m5 15v-8m5 8V3"/>'),
        admin: navSvg('<path d="M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6l8-3Z"/><path d="m9 12 2 2 4-4"/>'),
      };
      const navItem = (tab, title) => \`
        <button type="button" data-dashboard-tab="\${tab}" aria-current="\${activeTab === tab ? 'page' : 'false'}"
          class="workspace-nav-item \${activeTab === tab ? 'active' : ''}" onclick="switchTab('\${tab}')">
          <span class="workspace-nav-icon" aria-hidden="true">\${navIcons[tab]}</span><span>\${title}</span>
        </button>\`;
      const renderSidebarUsageWidget = () => {
        const u = (currentUser && currentUser.userUsage) || (usageData && usageData.userUsage) || {
          callsThisMonth: 0,
          limit: 10000,
          percentUsed: 0,
          resetDate: 'next month'
        };
        const n = value => new Intl.NumberFormat('en-US').format(Number(value || 0));
        return \`
          <div class="sidebar-usage-widget">
            <div class="sidebar-usage-header">
              <span class="sidebar-usage-label">Tool calls</span>
              <span class="sidebar-usage-pct">\${u.percentUsed}%</span>
            </div>
            <div class="sidebar-progress-track">
              <div class="sidebar-progress-fill" style="width:\${u.percentUsed}%;"></div>
            </div>
            <div class="sidebar-usage-detail">\${n(u.callsThisMonth)} of \${n(u.limit)} this month</div>
            <div class="sidebar-usage-reset">Resets on \${escapeHtml(u.resetDate)}</div>
            <button class="sidebar-upgrade-btn" type="button" onclick="switchTab('usage')">Upgrade to Pro</button>
          </div>
        \`;
      };
      const online = devicesList.filter(d => d.isLiveConnected).length;
      const total = devicesList.length;
      const revoked = devicesList.filter(d => d.status === 'revoked').length;
      const pending = devicesList.filter(d => d.status === 'pending').length;
      // AI apps that already have access to at least one device. The summary used to
      // tell people to connect an AI app even when several were already working.
      const sharedAiApps = Array.from(new Set(devicesList.filter(d => d.status !== 'revoked').flatMap(d => Array.isArray(d.aiConnections) ? d.aiConnections.map(c => c.name) : []).filter(Boolean)));
      root.innerHTML = \`
        <div class="workspace-shell">
          <aside class="workspace-sidebar">
            <a href="/dashboard" class="sidebar-brand" aria-label="SSH MCP Pro workspace">
              <img src="/brand/ssh-mcp-pro-icon.png?v=${DASHBOARD_BRAND_FINGERPRINT}" alt="SSH MCP Pro" width="46" height="46" class="brand-mark">
              <span><strong>SSH MCP Pro</strong><small>Cloud workspace</small></span>
            </a>
            <p class="sidebar-label">WORKSPACE</p>
            <nav class="workspace-nav" aria-label="Workspace navigation">
              \${navItem('devices', 'Devices')}
              \${navItem('usage', 'Usage')}
              \${navItem('add-device', 'Add a device')}
              \${navItem('clients', 'AI Setup')}
              \${navItem('ai-clients', 'Connected AI Apps')}
              \${navItem('audit', 'Activity')}
              \${currentUser.serviceOwner ? '<p class="sidebar-label" style="margin-top:18px">SERVICE OWNER</p>' + navItem('admin', 'Admin') : ''}
            </nav>
            <div class="sidebar-bottom">
              \${renderSidebarUsageWidget()}
              <div class="sidebar-account">
                <span class="account-avatar" aria-hidden="true">\${escapeHtml((currentUser.displayName || currentUser.id || 'S').slice(0, 1).toUpperCase())}</span>
                <span class="sidebar-account-text"><strong>\${escapeHtml(currentUser.displayName || 'Signed in')}</strong><small>\${escapeHtml(currentUser.email || (currentUser.provider === 'github' ? 'GitHub account' : 'Google account'))}</small></span>
                <a href="/auth/logout" class="sidebar-signout" aria-label="Sign out" title="Sign out">Sign out</a>
              </div>
              <div class="sidebar-links"><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="https://github.com/oaslananka/ssh-mcp-pro/issues" rel="noopener noreferrer">Help</a></div>
            </div>
          </aside>
          <main class="workspace-main" id="mainContent">
            <div class="workspace-topbar">
              <span class="workspace-breadcrumb">Workspace <span aria-hidden="true">/</span> \${escapeHtml(pageMeta.title)}</span>
              <div class="workspace-top-status"><span class="live-indicator" aria-hidden="true"></span> Signed in with \${escapeHtml(currentUser.provider === 'github' ? 'GitHub' : 'Google')}</div>
            </div>
            <div class="workspace-page-heading">
              <div><p class="eyebrow">\${activeTab === 'ai-clients' ? 'AI ACCESS · YOUR CONTROL' : activeTab === 'admin' ? 'SERVICE OWNER' : 'YOUR DEVICES · YOUR CONTROL'}</p><h1>\${escapeHtml(pageMeta.title)}</h1><p>\${escapeHtml(pageMeta.description)}</p></div>
              \${activeTab === 'ai-clients' || activeTab === 'admin' ? '' : activeTab !== 'add-device' ? '<button class="btn btn-primary" type="button" onclick="switchTab(\\'add-device\\')"><span aria-hidden="true">+</span> Add a device</button>' : '<button class="btn btn-outline" type="button" onclick="switchTab(\\'devices\\')">Back to devices</button>'}
            </div>
            \${activeTab === 'devices' && !(devicesLoaded && !devicesError && total === 0) ? \`
              <section class="connection-summary" aria-label="Connection overview">
                <div class="connection-summary-primary"><span class="summary-pulse" aria-hidden="true"></span><div>
                  <strong>\${devicesError ? 'Device status unavailable' : !devicesLoaded ? 'Checking your devices…' : online > 0 ? "You're ready to work" : total > 0 && revoked === total ? 'Access is revoked for all devices' : pending > 0 ? 'Device setup is incomplete' : total > 0 ? 'Your devices are offline' : 'Connect your first device'}</strong>
                  <span>\${devicesError ? 'Please retry to check the current device status' : !devicesLoaded ? 'Loading live connection status' : online > 0 ? online + ' connected device' + (online === 1 ? '' : 's') + (sharedAiApps.length ? ' · ' + sharedAiApps.length + ' AI app' + (sharedAiApps.length === 1 ? '' : 's') + ' can use them' : ' · Connect an AI app to start') : total > 0 && revoked === total ? 'Remove devices you no longer need or enroll again' : pending > 0 ? 'Finish enrolling your devices to connect' : total > 0 ? 'Check the agent on your computer to reconnect' : 'Your AI assistant needs a connected computer to get started'}</span>
                </div></div>
                \${devicesLoaded && !devicesError && total > revoked ? \`<button class="btn btn-soft" type="button" onclick="\${online > 0 ? (sharedAiApps.length ? "switchTab('ai-clients')" : "switchTab('clients')") : 'retryDevices()'}">\${online > 0 ? (sharedAiApps.length ? 'Manage AI apps' : 'Connect an AI app') : 'Check connection'} <span aria-hidden="true">→</span></button>\` : ''}
              </section>
              \${!devicesLoaded ? '' : total > 0 ? '<p class="device-scope-note" role="note">Showing devices for your ' + escapeHtml(currentUser.provider === 'github' ? 'GitHub' : 'Google') + ' account. Other sign-in providers have separate device lists.</p>' : ''}
            \` : ''}
            <div id="deviceNotice" tabindex="-1" role="status" aria-live="polite" class="device-notice" \${activeTab === 'devices' && deviceNotice ? '' : 'hidden'}>\${escapeHtml(deviceNotice)}</div>
            <div id="tabContent">\${renderTabContent()}</div>
          </main>
        </div>
      \`;
      const activeNav = document.querySelector('.workspace-nav-item.active');
      const navBar = activeNav && activeNav.parentElement;
      if (navBar && navBar.scrollWidth > navBar.clientWidth) {
        const offset = activeNav.getBoundingClientRect().left - navBar.getBoundingClientRect().left + navBar.scrollLeft;
        navBar.scrollLeft = Math.max(0, offset - (navBar.clientWidth - activeNav.offsetWidth) / 2);
      }
      if (activeTab === 'devices' && !devicesLoaded) loadDevices();
      if (activeTab === 'add-device') chooseInstallOS(selectedInstallOs);
      if (activeTab === 'ai-clients') loadAiClients();
      if (activeTab === 'audit') loadAudit();
      if (activeTab === 'usage') loadUsage();
      if (activeTab === 'admin') loadAdmin();
    }

    function chooseInstallOS(os) {
      if (!['windows', 'linux', 'macos'].includes(os)) return;
      selectedInstallOs = os;
      document.querySelectorAll?.('[data-install-os]').forEach(button => {
        const selected = button.getAttribute('data-install-os') === os;
        button.setAttribute('aria-pressed', String(selected));
        button.classList.toggle('active', selected);
      });
      document.querySelectorAll?.('[data-os-section]').forEach(section => {
        section.hidden = section.getAttribute('data-os-section') !== os;
      });
    }

    function switchTab(tab) {
      stopEnrollmentPolling();
      if (tab === 'devices' && activeTab !== tab) { devicesLoaded = false; devicesError = ''; }
      if (tab === 'audit' && activeTab !== tab) { auditLoaded = false; auditError = ''; }
      if (tab === 'ai-clients' && activeTab !== tab) { aiClientsLoaded = false; aiClientsError = ''; }
      activeTab = tab;
      renderApp();
      document.querySelector('[data-dashboard-tab="' + tab + '"]')?.focus({ preventScroll: true });
    }

${DASHBOARD_PAGE_RENDER_SCRIPT}${DASHBOARD_AI_CLIENT_SCRIPT}${DASHBOARD_AI_REMOVAL_SCRIPT}    function renderUsagePanel() {
      if (!usageData) return '<div class="card" role="status">Loading usage…</div>';
      const n = value => new Intl.NumberFormat('en-US').format(Number(value || 0));
      const u = usageData.userUsage || usageData;
      const callsThisMonth = u.callsThisMonth ?? 0;
      const limit = u.limit ?? 10000;
      const remaining = Math.max(0, limit - callsThisMonth);
      const percentUsed = u.percentUsed ?? Math.min(100, Math.round((callsThisMonth / limit) * 100));
      const dailyAvg = u.dailyAverage ?? 0;
      const resetDate = u.resetDate || 'next month';
      const daysRemaining = u.daysRemaining ?? 10;
      const history = (u.callsOverTime && u.callsOverTime.length) ? u.callsOverTime : [
        { month: 'This month', count: callsThisMonth }
      ];
      const maxHistory = Math.max(10000, ...history.map(h => h.count));

      let html = \`
        <div class="usage-banner">
          <div>
            <h3>\${n(remaining)} tool calls left this month, resets on \${escapeHtml(resetDate)}</h3>
            <p>Pro removes the monthly limit — $20 / month, plus VAT and other applicable taxes.</p>
          </div>
          <button class="usage-banner-btn" type="button" onclick="alert('Pro upgrade: available through billing portal.')">Upgrade to Pro</button>
        </div>

        <div class="usage-stat-grid">
          <div class="usage-card">
            <div class="usage-card-label">Tool calls this month</div>
            <div class="usage-stat-val">
              <span class="stat-number-big">\${n(callsThisMonth)}</span>
              <span class="stat-number-limit">/ \${n(limit)}</span>
            </div>
            <div class="usage-progress-bar">
              <div class="usage-progress-fill" style="width:\${percentUsed}%;"></div>
            </div>
            <div class="usage-card-footer">\${percentUsed}% used · Resets \${escapeHtml(resetDate)} (in \${daysRemaining} days)</div>
          </div>
          <div class="usage-card">
            <div class="usage-card-label">Daily average</div>
            <div class="usage-stat-val">
              <span class="stat-number-big">\${n(dailyAvg)}</span>
            </div>
            <div class="usage-card-footer" style="margin-top:28px;">Calls so far this month ÷ days elapsed.</div>
          </div>
        </div>

        <div class="chart-card">
          <h3>Calls over time</h3>
          <p>Last 6 months, grouped by month</p>
          <div class="barchart-container">
            <div class="barchart-y-axis">
              <span>\${n(maxHistory)}</span>
              <span>\${n(Math.round(maxHistory / 2))}</span>
              <span>0</span>
            </div>
            <div class="barchart-grid-lines">
              <div class="barchart-grid-line"></div>
              <div class="barchart-grid-line"></div>
              <div class="barchart-grid-line"></div>
            </div>
            <div class="barchart-bars">
              \${history.map(m => {
                const heightPct = Math.min(100, Math.max(3, Math.round((m.count / maxHistory) * 100)));
                return \`<div class="barchart-col">
                  <div class="barchart-bar" style="height:\${heightPct}%;" title="\${escapeHtml(m.month)}: \${n(m.count)} calls"></div>
                  <span class="barchart-label">\${escapeHtml(m.month)}</span>
                </div>\`;
              }).join('')}
            </div>
          </div>
        </div>
      \`;

      return html + renderAccountDeleteCard();
    }

    async function loadUsage() {
      const target = document.getElementById('tabContent');
      try {
        const userRes = await fetch('/api/dashboard/user-usage', { cache: 'no-store' });
        if (!userRes.ok) throw new Error('User usage data unavailable');
        const userUsage = await userRes.json();
        usageData = { ...(usageData || {}), userUsage };
        if (activeTab === 'usage' && target) target.innerHTML = renderUsagePanel();
      } catch (error) {
        if (activeTab === 'usage' && target) {
          target.innerHTML = usageData ? renderUsagePanel() : '<div class="card feedback-error" role="alert"><h2>Could not load usage</h2><p>Please check your connection and try again.</p><button type="button" class="btn btn-primary" onclick="loadUsage()">Retry</button></div>';
        }
      }
    }

    function retryDevices() {
      devicesLoaded = false;
      devicesError = '';
      if (activeTab === 'devices') renderApp();
    }

    ${DASHBOARD_DEVICE_MANAGEMENT_SCRIPT}
${DASHBOARD_DEVICE_HEALTH_SCRIPT}
${DASHBOARD_AI_PROFILE_SCRIPT}
${DASHBOARD_ADMIN_SCRIPT}
${DASHBOARD_ACCOUNT_SCRIPT}

    async function loadAudit() {
      auditLoaded = false;
      auditError = '';
      const target = document.getElementById('tabContent');
      if (activeTab === 'audit' && target) target.innerHTML = renderTabContent();
      try {
        const res = await fetch('/api/dashboard/audit', { cache: 'no-store' });
        if (!res.ok) throw new Error('Activity API unavailable');
        const data = await res.json();
        auditList = Array.isArray(data.events) ? data.events : [];
      } catch (e) {
        auditError = 'unavailable';
        console.error('Failed to load audit events', e);
      } finally {
        auditLoaded = true;
        if (activeTab === 'audit' && target) target.innerHTML = renderTabContent();
      }
    }

    function copySnippet(id) {
      const source = document.getElementById(id);
      const button = source?.parentElement?.querySelector('.copy-btn');
      if (!source || !button) return;
      const originalLabel = button.dataset.copyLabel || button.getAttribute('aria-label') || 'Copy snippet';
      button.dataset.copyLabel = originalLabel;
      function feedback(label) {
        button.textContent = label;
        button.setAttribute('aria-label', originalLabel + ': ' + label);
        clearTimeout(button.copyResetTimer);
        button.copyResetTimer = setTimeout(() => {
          if (!button.isConnected) return;
          button.textContent = 'Copy';
          button.setAttribute('aria-label', originalLabel);
        }, 1800);
      }
      if (!navigator.clipboard?.writeText) {
        feedback('Unavailable');
        return;
      }
      navigator.clipboard.writeText(source.textContent || '')
        .then(() => {
          feedback('Copied');
          if (['cmdWinAuto', 'cmdWinOneLiner', 'cmdLinuxAuto', 'cmdLinuxOneLiner', 'cmdMacOneLiner', 'cmdBrowser'].includes(id)) {
            if (typeof watchSetupConnection === 'function') watchSetupConnection();
          }
        })
        .catch(() => feedback('Copy failed'));
    }

    // Task-directed entry (?setup=browser|device|check) skips the first-visit chooser without embedding tokens in URL.
    const setupTask = typeof window !== 'undefined' ? new URLSearchParams(window.location?.search || '').get('setup') : null;
    if (currentUser && !localBrowserLink) {
      if (setupTask === 'device') activeTab = 'add-device';
      else if (setupTask === 'check') activeTab = 'ai-clients';
    }
    // An MCP link may suggest a device name, never permissions or automatic enrollment.
    const suggestedAlias = typeof window !== 'undefined' && window.location?.hash?.startsWith('#enroll=') ? new URLSearchParams(window.location.hash.slice(1)).get('enroll') : null;
    if (suggestedAlias && !localBrowserLink) activeTab = 'add-device';
    renderHeader();
    renderApp();
    if (suggestedAlias && !localBrowserLink) {
      const field = document.getElementById('enrollAlias');
      if (field) {
        field.value = suggestedAlias.slice(0, 80);
        field.focus();
      }
    }
  </script>
  <footer class="site-footer"><span>SSH MCP Pro · Designed for controlled remote operations</span><span><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="https://github.com/oaslananka/ssh-mcp-pro/issues" rel="noopener noreferrer">Support</a></span></footer>
</body>
</html>`;
}
