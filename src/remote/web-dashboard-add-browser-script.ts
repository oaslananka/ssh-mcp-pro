import { browserStepsAsHtml } from "./web-dashboard-browser-steps.js";

/**
 * Workspace page that connects a browser and notices the connection by itself.
 * Keep it free of template literals: it is embedded in a template string.
 */
export const DASHBOARD_ADD_BROWSER_SCRIPT =
  String.raw`
    let browserWatch = null;
    let browserWatchNote = '';
    let connectedBrowserId = '';

    // Brave, Opera and Vivaldi install from the Chrome store too.
    function detectBrowserFamily() {
      const agent = navigator.userAgent || '';
      if (/android|iphone|ipad|mobile/i.test(agent)) return 'other';
      if (/firefox\//i.test(agent)) return 'firefox';
      if (/edg\//i.test(agent)) return 'edge';
      return /chrom(e|ium)\//i.test(agent) ? 'chrome' : 'other';
    }

    function renderAddBrowser() {
      const connected = devicesList.find(dev => dev.id === connectedBrowserId);
      if (connected) return renderBrowserConnected(connected);
      return BROWSER_STEPS_HTML.replace('data-browser="chrome"', 'data-browser="' + detectBrowserFamily() + '"') +
        '<div class="setup-wait" id="browserWait" role="status">' + renderBrowserWait() + '</div>';
    }

    function renderBrowserWait() {
      return browserWatchNote
        ? '<span>' + escapeHtml(browserWatchNote) + '</span><button type="button" class="btn btn-outline btn-sm" onclick="watchBrowserConnection()">Check again</button>'
        : '<span class="setup-wait-dot" aria-hidden="true"></span><span>Waiting for your browser. This page updates by itself.</span>';
    }

    function renderBrowserConnected(dev) {
      const names = Array.from(new Set((dev.aiConnections || []).map(c => c.name).filter(Boolean)));
      const unshared = (dev.unsharedConnections || []).length > 0;
      const next = names.length
        ? '<p>Ask ' + escapeHtml(names.join(' or ')) + ' to try it:</p>' +
          '<div class="code-box setup-prompt"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy example request" onclick="copySnippet(\'browserPrompt\')">Copy</button><span id="browserPrompt">Open example.com in my browser and tell me what it says.</span></div>' +
          '<p>Your browser may ask you to allow the site first.</p>'
        : unshared ? '<p>One click left: let your AI app use it.</p>' + renderDeviceShareNotice(dev)
        : '<p>One step left: connect the AI app that will use it.</p>' +
          '<button type="button" class="btn btn-primary" onclick="switchTab(\'clients\')">Connect an AI app</button>';
      return '<section class="card setup-done"><span class="setup-check" aria-hidden="true">' +
        '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></span>' +
        '<h2>' + escapeHtml(dev.alias) + ' is connected</h2>' + next +
        '<button type="button" class="btn btn-outline btn-sm" onclick="switchTab(\'devices\')">See your devices</button></section>';
    }

    function showAddBrowser() {
      const target = document.getElementById('tabContent');
      if (activeTab === 'add-browser' && target) target.innerHTML = renderAddBrowser();
    }

    function stopBrowserWatch() {
      if (browserWatch) clearInterval(browserWatch);
      browserWatch = null;
    }

    async function readPairedBrowsers() {
      const res = await fetch('/api/dashboard/devices', { cache: 'no-store' });
      if (res.status === 401) throw new Error('signed-out');
      if (!res.ok) throw new Error('unavailable');
      const data = await res.json();
      devicesList = data.devices;
      return devicesList.filter(dev => isPairedBrowser(dev) && dev.isLiveConnected).map(dev => dev.id);
    }

    /** Waits for a browser that was not connected when this page opened. */
    async function watchBrowserConnection() {
      stopBrowserWatch();
      browserWatchNote = '';
      connectedBrowserId = '';
      showAddBrowser();
      let known = null;
      let checks = 0;
      let busy = false;
      const check = async () => {
        if (activeTab !== 'add-browser') return stopBrowserWatch();
        if (busy) return;
        busy = true;
        try {
          const live = await readPairedBrowsers();
          if (activeTab !== 'add-browser') return;
          if (!known) known = new Set(live);
          connectedBrowserId = live.find(id => !known.has(id)) || '';
          if (connectedBrowserId) {
            stopBrowserWatch();
            showAddBrowser();
            return;
          }
          if (++checks > 200) browserWatchNote = 'No new browser yet. Open the extension and press Connect browser.';
        } catch (error) {
          // A single failed check is normal on a flaky connection; the next one retries.
          if (error.message === 'signed-out') browserWatchNote = 'Your session ended. Reload this page and sign in again.';
        } finally {
          busy = false;
        }
        if (browserWatchNote) {
          stopBrowserWatch();
          const wait = document.getElementById('browserWait');
          if (wait) wait.innerHTML = renderBrowserWait();
        }
      };
      browserWatch = setInterval(check, 3000);
      await check();
    }
` + `    const BROWSER_STEPS_HTML = ${JSON.stringify(browserStepsAsHtml("chrome"))};\n`;
