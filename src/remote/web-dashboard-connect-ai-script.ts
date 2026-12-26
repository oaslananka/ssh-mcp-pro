/**
 * Connect an AI app: pick the app, follow three short steps, done.
 * Keep it free of template literals: it is embedded in a template string.
 */
export const DASHBOARD_CONNECT_AI_SCRIPT = String.raw`
    let selectedAiApp = 'claude';
    const AI_APP_GUIDES = {
      claude: {
        name: 'Claude', open: 'https://claude.ai/settings/connectors', openLabel: 'Open Claude connectors',
        steps: ['In Claude, choose <strong>Add custom connector</strong>.', 'Paste the address, then press <strong>Add</strong>.', 'Press <strong>Connect</strong> and sign in with the account you use here.'],
        note: 'Works in Claude on the web, on your computer and on your phone.'
      },
      chatgpt: {
        name: 'ChatGPT', open: 'https://chatgpt.com/', openLabel: 'Open ChatGPT',
        steps: ['In ChatGPT, open <strong>Plugins</strong> and choose <strong>Add custom MCP server</strong>.', 'Paste the address and choose <strong>OAuth</strong>.', 'Press <strong>Connect</strong> and sign in with the account you use here.'],
        note: 'Your ChatGPT plan or workspace must allow custom MCP servers.'
      },
      gemini: {
        name: 'Gemini', open: 'https://gemini.google.com/', openLabel: 'Open Gemini',
        steps: ['In Gemini on the web, open <strong>Connected Apps</strong>.', 'Add a custom app and paste the address.', 'Sign in with the account you use here.'],
        note: 'Google offers this to some personal accounts and regions only.'
      }
    };

    function chooseAiApp(app) {
      if (!Object.hasOwn(AI_APP_GUIDES, app)) return;
      selectedAiApp = app;
      const target = document.getElementById('aiAppGuide');
      if (target) target.innerHTML = renderAiAppGuide();
    }

    function renderAiAppGuide() {
      const guide = AI_APP_GUIDES[selectedAiApp];
      const step = (number, body) => '<li><span class="bs-number" aria-hidden="true">' + number + '</span><div>' + body + '</div></li>';
      return '<div class="platform-segmented" role="group" aria-label="Choose your AI app">' +
        Object.keys(AI_APP_GUIDES).map(app => '<button type="button" class="platform-tab-btn' + (app === selectedAiApp ? ' active' : '') + '" aria-pressed="' + (app === selectedAiApp) + '" onclick="chooseAiApp(\'' + app + '\')">' + AI_APP_GUIDES[app].name + '</button>').join('') + '</div>' +
        '<ol class="setup-steps">' +
        step(1, '<h2>Copy this address</h2><div class="code-box connection-url"><button type="button" class="copy-btn" aria-live="polite" aria-label="Copy MCP server URL" onclick="copySnippet(\'sharedMcpUrl\')">Copy</button><span id="sharedMcpUrl">' + escapeHtml(MCP_URL) + '</span></div>') +
        step(2, '<h2>Open ' + guide.name + '</h2><a class="btn btn-primary" href="' + guide.open + '" target="_blank" rel="noopener noreferrer">' + guide.openLabel + ' <span aria-hidden="true">↗</span></a>') +
        step(3, '<h2>Paste it there</h2><ul class="setup-list">' + guide.steps.map(line => '<li>' + line + '</li>').join('') + '</ul>') +
        '</ol><p class="setup-note">' + guide.note + '</p>';
    }

    function renderConnectAi() {
      const box = (id, label, text) => '<div class="code-box"><button type="button" class="copy-btn" aria-live="polite" aria-label="' + label + '" onclick="copySnippet(\'' + id + '\')">Copy</button><span id="' + id + '">' + escapeHtml(text) + '</span></div>';
      const json = value => JSON.stringify(value, null, 2);
      const server = value => ({ 'ssh-mcp-pro': value });
      return '<section class="device-wizard" id="aiAppGuide">' + renderAiAppGuide() + '</section>' +
        '<details class="device-wizard setup-more"><summary>Claude Code, VS Code, Cursor and other apps</summary>' +
        '<h3>Claude Code</h3><p>Run this in a terminal.</p>' + box('cfgClaudeCode', 'Copy Claude Code command', 'claude mcp add --transport http ssh-mcp-pro ' + MCP_URL) +
        '<h3>VS Code</h3><p>Copilot portable file: <code>.mcp.json</code></p>' + box('cfgVsCodePortable', 'Copy VS Code portable config', json({ mcpServers: server({ type: 'http', url: MCP_URL }) })) +
        '<p>Workspace file: <code>.vscode/mcp.json</code></p>' + box('cfgVsCode', 'Copy VS Code workspace config', json({ servers: server({ type: 'http', url: MCP_URL }) })) +
        '<h3>Cursor</h3><p><code>.cursor/mcp.json</code></p>' + box('cfgCursor', 'Copy Cursor MCP config', json({ mcpServers: server({ url: MCP_URL }) })) +
        '<h3>Windsurf</h3><p><code>mcp_config.json</code></p>' + box('cfgWindsurf', 'Copy Windsurf MCP config', json({ mcpServers: server({ serverUrl: MCP_URL }) })) +
        '<h3>Gemini API (Interactions)</h3><p>For developers. Send a valid OAuth bearer credential separately; the URL alone does not authenticate. <a href="https://ai.google.dev/gemini-api/docs/function-calling" target="_blank" rel="noopener noreferrer">Gemini documentation</a></p>' + box('cfgGemini', 'Copy Gemini MCP config', json({ type: 'mcp_server', name: 'ssh_mcp_pro', url: MCP_URL })) +
        '<h3>Claude Desktop, without this service</h3><p>Runs the open-source server on your own computer. Add it to <code>claude_desktop_config.json</code>.</p>' + box('cfgClaudeLocal', 'Copy Claude Desktop config', json({ mcpServers: server({ command: 'ssh-mcp-pro', args: [] }) })) +
        '</details>';
    }
`;
