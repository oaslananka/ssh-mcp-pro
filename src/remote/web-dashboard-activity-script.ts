/**
 * Activity page: what each AI app did, grouped by day, in plain words.
 * Keep it free of template literals: it is embedded in a template string.
 */
export const DASHBOARD_ACTIVITY_SCRIPT = String.raw`    function humanizeAuditEvent(type) {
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

    const ACTIVITY_WORDS = {
      get_system_status: 'Check status', tail_logs: 'Read logs', restart_service: 'Restart a service',
      file_read: 'Read a file', file_write: 'Write a file', file_replace: 'Edit a file', file_manage: 'Manage files',
      file_inspect: 'Look at a folder or file', file_search: 'Search for files', file_content_search: 'Search inside files',
      run_shell: 'Run a command', run_shell_as_root: 'Run a command as root', process_start: 'Start a process',
      browser_navigate: 'Open a page', browser_read_page: 'Read a page', browser_list_tabs: 'List browser tabs',
      browser_click: 'Click on a page', browser_type: 'Type on a page', desktop_screenshot: 'Look at the screen',
      'User login': 'You signed in', 'Browser paired': 'Browser connected', 'Agent removed': 'Device removed'
    };
    let activityFilter = 'ai';

    function activityTitle(row) {
      const key = row.tool || row.label;
      const known = Object.hasOwn(ACTIVITY_WORDS, key) ? ACTIVITY_WORDS[key] : '';
      return known || (row.tool === undefined ? row.label : humanizeAuditEvent(row.tool || 'Action'));
    }

    function activityDay(date) {
      const start = value => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
      const days = Math.round((start(new Date()) - start(date)) / 86400000);
      if (days === 0) return 'Today';
      if (days === 1) return 'Yesterday';
      return date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    }

    // Sign-ins repeat a lot. Neighbouring identical account events become one row with a count.
    function foldActivity(rows) {
      const folded = [];
      for (const row of rows) {
        const last = folded[folded.length - 1];
        if (last && row.tool === undefined && last.tool === undefined && last.label === row.label &&
            last.target === row.target && activityDay(new Date(last.time)) === activityDay(new Date(row.time))) last.count += 1;
        else folded.push(Object.assign({ count: 1 }, row));
      }
      return folded;
    }

    function renderActivityRow(row) {
      const failed = row.outcome === 'Denied or failed';
      const state = failed ? 'failed' : row.tool === undefined ? 'account' : row.outcome === 'Completed' ? 'done' : 'running';
      const icon = { failed: '<path d="M7 7l10 10M17 7 7 17"/>', done: '<path d="m6 12.5 4 4L18 8"/>', running: '<path d="M12 7v5l3 2"/><circle cx="12" cy="12" r="8.5"/>', account: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5.5 20c.7-3.6 3.3-5.3 6.5-5.3s5.8 1.7 6.5 5.3"/>' }[state];
      const about = [row.target !== '-' ? row.target : '', row.client ? 'by ' + row.client : ''].filter(Boolean).join(' · ');
      return '<li class="activity-row"><span class="activity-icon is-' + state + '" aria-hidden="true"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + icon + '</svg></span>' +
        '<span class="activity-what"><strong>' + escapeHtml(activityTitle(row)) + (row.count > 1 ? ' <small>' + row.count + ' times</small>' : '') + '</strong>' +
        (about ? '<span>' + escapeHtml(about) + '</span>' : '') + '</span>' +
        (row.tool !== undefined && row.outcome !== 'Completed' ? '<span class="activity-state is-' + state + '">' + escapeHtml(row.outcome) + '</span>' : '') +
        '<time datetime="' + escapeHtml(row.time) + '">' + new Date(row.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) + '</time></li>';
    }

    function filterActivity(kind) {
      activityFilter = kind;
      const target = document.getElementById('tabContent');
      if (activeTab === 'audit' && target) target.innerHTML = renderActivityPanel();
    }

    function renderActivityPanel() {
      if (!auditLoaded) return '<div class="card device-loading" role="status">Loading activity…</div>';
      if (auditError) return '<div class="card feedback-error" role="alert"><h2>Could not load activity</h2><p>Recent events are unavailable. Check your connection and try again.</p><button type="button" class="btn btn-primary" onclick="loadAudit()">Try again</button></div>';
      const rows = groupAuditEvents(auditList);
      const shown = foldActivity(rows.filter(row => activityFilter === 'ai' ? row.tool !== undefined : row.tool === undefined));
      const tab = (kind, label) => '<button type="button" class="platform-tab-btn' + (activityFilter === kind ? ' active' : '') + '" aria-pressed="' + (activityFilter === kind) + '" onclick="filterActivity(\'' + kind + '\')">' + label + '</button>';
      const filter = '<div class="platform-segmented activity-filter" role="group" aria-label="Show">' + tab('ai', 'AI actions') + tab('account', 'Account events') + '</div>';
      if (!shown.length) {
        return filter + '<div class="card empty-box">' + (activityFilter === 'ai'
          ? 'Nothing yet. What your AI apps do on your devices will appear here.'
          : 'No account events yet.') + '</div>';
      }
      const days = new Map();
      for (const row of shown) {
        const day = activityDay(new Date(row.time));
        if (!days.has(day)) days.set(day, []);
        days.get(day).push(row);
      }
      return filter + Array.from(days, entry => '<section class="activity-day"><h2>' + escapeHtml(entry[0]) + '</h2><ul class="card activity-list">' +
        entry[1].map(renderActivityRow).join('') + '</ul></section>').join('');
    }

`;
