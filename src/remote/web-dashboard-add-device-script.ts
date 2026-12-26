/**
 * Add a computer: choose the system, copy one command, approve it in the browser.
 * Keep it free of template literals: it is embedded in a template string.
 */
export const DASHBOARD_ADD_DEVICE_SCRIPT = String.raw`
    const INSTALL_GUIDES = {
      windows: {
        name: 'Windows', open: 'Open PowerShell', how: 'Press the Windows key, type <strong>PowerShell</strong> and press Enter.',
        main: ['cmdWinAuto', 'Copy Windows automatic update setup', 'windows'], toggle: 'autoUpdateToggleWin',
        update: 'Needs a recent GitHub CLI on that computer. Without it you update by hand.',
        other: [
          ['Install without automatic updates', 'Installs Node.js if needed. Windows may ask for approval.', 'cmdWinOneLiner', 'Copy Windows setup command', 'windowsManual'],
          ['Run it once without installing', 'Needs Node.js 24.24.0 or newer. Keep the window open.', 'cmdWinNpx', 'Copy Windows foreground command', 'windowsNpx']
        ]
      },
      macos: {
        name: 'macOS', open: 'Open Terminal', how: 'Press Command and Space, type <strong>Terminal</strong> and press Return. Node.js 24 must be installed: get it from <a href="https://nodejs.org/en/download" target="_blank" rel="noopener noreferrer">nodejs.org</a>.',
        main: ['cmdMacOneLiner', 'Copy macOS setup command', 'unix'], toggle: '', update: '',
        other: [['Run it once without installing', 'Needs Node.js 24.24.0 or newer. Keep the window open.', 'cmdMacNpx', 'Copy macOS foreground command', 'unixNpx']]
      },
      linux: {
        name: 'Linux', open: 'Open a terminal', how: 'Use the account that should run the agent. No sudo is needed.',
        main: ['cmdLinuxAuto', 'Copy Linux automatic update setup', 'unix'], toggle: 'autoUpdateToggleLinux',
        update: 'Needs a recent GitHub CLI in /usr/bin or /usr/local/bin and a user systemd session. Without them you update by hand.',
        other: [
          ['Install without automatic updates', 'Needs Node.js 24.24.0 or newer. Starts a user systemd service.', 'cmdLinuxOneLiner', 'Copy Linux setup command', 'linuxManual'],
          ['Run it once without installing', 'Needs Node.js 24.24.0 or newer. Keep the window open.', 'cmdLinuxNpx', 'Copy Linux foreground command', 'unixNpx']
        ]
      }
    };

    function renderInstallCommand(id, label, command) {
      return '<div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="' + label + '" onclick="copySnippet(\'' + id + '\')">Copy</button><span id="' + id + '">' + escapeHtml(BROWSER_SETUP_COMMANDS[command]) + '</span></div>';
    }

    function renderInstallGuide(os) {
      const guide = INSTALL_GUIDES[os];
      const step = (number, title, body) => '<li><span class="bs-number" aria-hidden="true">' + number + '</span><div><h2>' + title + '</h2>' + body + '</div></li>';
      const updates = guide.toggle
        ? '<label class="setup-check-row"><input id="' + guide.toggle + '" type="checkbox" checked onchange="toggleSetupAutoUpdate(\'' + os + '\', this.checked)"><span>Automatic stable updates<small>' + guide.update + '</small></span></label>'
        : '';
      return '<div data-os-section="' + os + '"' + (selectedInstallOs === os ? '' : ' hidden') + '><ol class="setup-steps">' +
        step(1, guide.open, '<p>' + guide.how + '</p>') +
        step(2, 'Paste this command', renderInstallCommand.apply(null, guide.main) + updates) +
        step(3, 'Approve it', '<p>A page opens in your browser. Check the name and press Approve.</p>') +
        '</ol><details class="setup-more-inline"><summary>Other ways to install</summary>' +
        guide.other.map(way => '<h3>' + way[0] + '</h3><p>' + way[1] + '</p>' + renderInstallCommand(way[2], way[3], way[4])).join('') + '</details></div>';
    }

    function renderAddDevice() {
      const systems = Object.keys(INSTALL_GUIDES);
      return '<section class="device-wizard"><div class="platform-segmented" role="group" aria-label="Operating system of that computer">' +
        systems.map(os => '<button type="button" class="platform-tab-btn' + (selectedInstallOs === os ? ' active' : '') + '" data-install-os="' + os + '" aria-pressed="' + (selectedInstallOs === os) + '" onclick="chooseInstallOS(\'' + os + '\')">' + INSTALL_GUIDES[os].name + '</button>').join('') + '</div>' +
        systems.map(renderInstallGuide).join('') +
        '<div class="setup-wait"><span class="setup-wait-dot" aria-hidden="true"></span><p id="setupWatchStatus" role="status" aria-live="polite">Copy the command and this page will watch for your computer.</p></div>' +
        '<details class="setup-more-inline"><summary>What gets installed, and how to remove it</summary>' +
        '<p>A small background agent under your own user account. Desktop control and browser sharing start off. The <a href="https://github.com/oaslananka/ssh-mcp-pro" target="_blank" rel="noopener noreferrer">scripts are open source</a>.</p>' +
        '<p>To remove it, run <code>ssh-mcp-pro-agent uninstall-service --yes</code> on that computer. Add <code>--purge-local</code> to delete its settings too. Then remove the device here.</p></details></section>' +
        renderTokenEnrollment();
    }

    function renderTokenEnrollment() {
      const output = (os, title, label, id) => '<div data-os-section="' + os + '"><h3>' + title + '</h3><div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="' + label + '" onclick="copySnippet(\'' + id + '\')">Copy</button><span id="' + id + '"></span></div></div>';
      return '<details class="device-wizard setup-more"><summary>That computer has no browser</summary>' +
        '<p>Create a one-time setup command and run it there. It contains a short-lived token, so do not share it in chat.</p>' +
        renderEnrollmentFields('') +
        '<button id="generateEnrollmentButton" type="button" class="btn btn-primary" onclick="generateEnrollment()">Create setup command</button>' +
        '<p id="enrollError" class="setup-error" role="alert" hidden></p>' +
        '<div id="enrollOutput" style="display:none"><p id="enrollStatus" role="status" aria-live="polite"></p>' +
        '<button id="enrollViewDevice" type="button" class="btn btn-primary" hidden style="display:none" onclick="switchTab(\'devices\')">View connected device</button>' +
        '<div id="manualInstallCommands">' +
        output('linux', 'Linux', 'Copy Linux install command', 'cmdLinux') +
        output('windows', 'Windows PowerShell', 'Copy Windows install command', 'cmdWindows') +
        '<div data-os-section="macos"><h3>macOS Terminal</h3><p>Keep the window open while you use it.</p><div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy Node install command" onclick="copySnippet(\'cmdNpm\')">Copy</button><span id="cmdNpm"></span></div></div>' +
        '</div></div></details>';
    }
`;
