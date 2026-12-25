/** Maximum wall-clock time for delivery of an approved enrollment to the local CLI. */
export const LOCAL_ENROLLMENT_HANDOFF_TIMEOUT_MS = 30_000;

/** Client-side enrollment status and first-run feedback embedded in the dashboard HTML. */
export const DASHBOARD_ENROLLMENT_FEEDBACK_SCRIPT = `
    let enrollmentPollTimer = null;
    let enrollmentPollAgentId = null;
    let enrollmentPollAttempts = 0;
    let enrollmentPollInFlight = false;
    let enrollmentGenerationInFlight = false;

    // The link only contains a random handshake challenge, never a bearer token.
    // sessionStorage keeps it in the same browser tab through Google/GitHub login.
    function readLocalBrowserLink() {
      if (typeof window === 'undefined') return null;
      let candidate = null;
      try {
        const params = new URLSearchParams(window.location.search);
        const port = Number(params.get('local_enroll_port'));
        const state = params.get('local_enroll_state');
        if (Number.isInteger(port) && port >= 1024 && port <= 65535 &&
            typeof state === 'string' && /^[A-Za-z0-9_-]{43}$/.test(state)) {
          candidate = {
            port, state,
            alias: (params.get('local_enroll_alias') || '').slice(0, 80),
            expiresAt: Date.now() + 600000
          };
          window.sessionStorage?.setItem('ssh-mcp-local-enroll', JSON.stringify(candidate));
        } else {
          const previous = window.sessionStorage?.getItem('ssh-mcp-local-enroll');
          if (previous) candidate = JSON.parse(previous);
        }
      } catch {
        // Browsers with disabled storage can still use the initial URL.
      }
      if (!candidate || !Number.isInteger(candidate.port) ||
          candidate.port < 1024 || candidate.port > 65535 ||
          typeof candidate.state !== 'string' ||
          !/^[A-Za-z0-9_-]{43}$/.test(candidate.state) ||
          !Number.isFinite(candidate.expiresAt) || candidate.expiresAt < Date.now()) {
        return null;
      }
      return candidate;
    }

    async function queryLocalLoopbackPermission() {
      if (typeof navigator === 'undefined' || !navigator.permissions?.query) return 'prompt';
      try {
        const result = await navigator.permissions.query({ name: 'loopback-network' });
        return result.state;
      } catch {
        // Browser has no LNA permission query. The user click will trigger the
        // permission prompt on browsers that implement Local Network Access.
        return 'prompt';
      }
    }

    // A background Chrome window can hide the Local Network Access prompt.
    // Bound the pending request so an installer never looks stuck forever.
    async function fetchLocalCallback(url, options, timeoutMs) {
      const controller = new AbortController();
      let timeout;
      try {
        return await Promise.race([
          fetch(url, { ...options, signal: controller.signal }),
          new Promise((_, reject) => {
            timeout = setTimeout(() => {
              controller.abort();
              reject(new Error('Local device connection timed out'));
            }, timeoutMs);
          })
        ]);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
    }

    let localBrowserLink = readLocalBrowserLink();
    if (localBrowserLink && currentUser) activeTab = 'add-device';

    function completeLocalBrowserLink() {
      localBrowserLink = null;
      try {
        window.sessionStorage?.removeItem('ssh-mcp-local-enroll');
        window.history?.replaceState(null, '', '/dashboard');
      } catch { /* storage/history unavailable */ }
    }

    function stopEnrollmentPolling() {
      if (enrollmentPollTimer !== null) clearInterval(enrollmentPollTimer);
      enrollmentPollTimer = null;
      enrollmentPollAgentId = null;
      enrollmentPollAttempts = 0;
      if (typeof stopSetupWatch === 'function') stopSetupWatch();
    }

    function updateEnrollmentStatus(message) {
      const node = document.getElementById('enrollStatus');
      if (node) node.textContent = message;
    }

    async function pollEnrollmentStatus() {
      const agentId = enrollmentPollAgentId;
      if (!agentId || activeTab !== 'add-device' || enrollmentPollInFlight) return;
      enrollmentPollInFlight = true;
      enrollmentPollAttempts += 1;
      try {
        const res = await fetch('/api/dashboard/devices', { cache: 'no-store' });
        if (enrollmentPollAgentId !== agentId || activeTab !== 'add-device') return;
        if (res.status === 401) {
          updateEnrollmentStatus('Your session expired. Sign in again to check your device.');
          stopEnrollmentPolling();
          return;
        }
        if (!res.ok) throw new Error('Device status temporarily unavailable');
        const data = await res.json();
        if (enrollmentPollAgentId !== agentId || activeTab !== 'add-device') return;
        const devices = Array.isArray(data.devices) ? data.devices : [];
        const device = devices.find(item => item.id === agentId);
        if (device?.isLiveConnected) {
          const sharedCount = Array.isArray(device.aiConnections) ? device.aiConnections.length : 0;
          const shareHint = sharedCount > 0
            ? ' Shared with ' + sharedCount + ' AI connection(s). Test from your AI app to verify end-to-end.'
            : ' New devices are not automatically added to existing AI apps; open Connected AI Apps to share it.';
          updateEnrollmentStatus('Live Online — device ' + agentId + ' heartbeat is connected.' + shareHint);
          const viewButton = document.getElementById('enrollViewDevice');
          if (viewButton) {
            viewButton.hidden = false;
            viewButton.style.display = 'inline-block';
          }
          stopEnrollmentPolling();
          return;
        }
        if (device?.status === 'revoked') {
          updateEnrollmentStatus('This device registration was revoked. Create a fresh enrollment command to try again.');
          stopEnrollmentPolling();
          return;
        }
      } catch {
        if (enrollmentPollAgentId === agentId) {
          updateEnrollmentStatus('Waiting for the device. Connection status is temporarily unavailable; checking again.');
        }
      } finally {
        enrollmentPollInFlight = false;
        if (enrollmentPollAgentId === agentId && enrollmentPollAttempts >= 60) {
          updateEnrollmentStatus('Device ' + agentId + ' is not online yet (timed out). Check the installer output, retry checking, or create a fresh command if the enrollment code expired.');
          stopEnrollmentPolling();
        }
      }
    }

    function watchEnrollment(agentId) {
      stopEnrollmentPolling();
      updateEnrollmentStatus('Waiting for your device to connect. Copy its install command and run it on that device.');
      if (!agentId) return;
      enrollmentPollAgentId = agentId;
      enrollmentPollTimer = setInterval(() => { void pollEnrollmentStatus(); }, 5000);
    }


    // Name, access level and sharing: asked both when approving the waiting
    // agent and when generating a setup token.
    function renderEnrollmentFields(aliasValue) {
      return (
        '<div style="display:flex; gap:16px; margin-bottom:24px; flex-wrap:wrap;">' +
        '<div style="flex:1; min-width:240px;">' +
        '<label for="enrollAlias" style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Device name</label>' +
        '<input id="enrollAlias" type="text" value="' + escapeHtml(aliasValue) + '" placeholder="e.g. production-bastion, home-server" style="width:100%; padding:10px; border-radius:6px; background:#090d13; border:1px solid var(--card-border); color:#fff; font-size:14px;">' +
        '</div>' +
        '<div style="flex:1; min-width:240px;">' +
        '<label for="enrollProfile" style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Access level</label>' +
        '<select id="enrollProfile" style="width:100%; padding:10px; border-radius:6px; background:#090d13; border:1px solid var(--card-border); color:#fff; font-size:14px;">' +
        '<option value="read-only" selected>Read-Only (Status, Logs, Read Files)</option>' +
        '<option value="operations">Operations (Restart Services, Docker, Safe Shell)</option>' +
        '<option value="full-admin">Full Admin (Root sudo, File Write, Service Admin)</option>' +
        '</select>' +
        '</div>' +
        '</div>' +
        '<label style="display:flex;align-items:center;gap:8px;margin:0 0 16px;font-size:13px;color:var(--text-main);"><input id="enrollShareActiveApps" type="checkbox" checked> Automatically allow my active connected AI apps to access this device</label>'
      );
    }

    // The agent on this computer is waiting: ask only what approval needs.
    function renderLocalApproval() {
      return '<div class="card" style="max-width:620px; margin:0 auto 30px;">' +
        '<h2 style="margin-bottom:8px; font-size:18px;">Approve this computer</h2>' +
        '<p style="color:var(--text-muted); font-size:13px; margin-bottom:12px;">The agent you just started is waiting. There is nothing to copy: your approval goes straight from this browser to it.</p>' +
        '<p style="color:var(--text-muted); font-size:13px; margin-bottom:20px;">Chrome may ask to access other apps and services on this device. Choose Allow for this site. If you do not see the question, check the address bar, then press Approve again.</p>' +
        renderEnrollmentFields(localBrowserLink.alias) +
        '<button id="generateEnrollmentButton" type="button" class="btn btn-primary" onclick="generateEnrollment()">Approve This Device</button>' +
        '<p id="enrollError" role="alert" hidden style="color:var(--danger, #f85149); margin-top:12px;"></p>' +
        '<div id="enrollOutput" style="margin-top:24px; display:none;">' +
        '<p id="enrollStatus" role="status" aria-live="polite" style="margin-bottom:12px; color:var(--text-muted);"></p>' +
        '<button id="enrollViewDevice" type="button" class="btn btn-primary" hidden style="display:none;" onclick="switchTab(\\'devices\\')">View connected device</button>' +
        '</div></div>';
    }

    async function generateEnrollment() {
      if (enrollmentGenerationInFlight) return;
      enrollmentGenerationInFlight = true;
      stopEnrollmentPolling();
      const button = document.getElementById('generateEnrollmentButton');
      const errorNode = document.getElementById('enrollError');
      const outputNode = document.getElementById('enrollOutput');
      if (button) { button.disabled = true; button.textContent = 'Generating...'; }
      if (errorNode) { errorNode.hidden = true; errorNode.textContent = ''; }
      if (outputNode) outputNode.style.display = 'none';
      for (const id of ['cmdLinux', 'cmdWindows', 'cmdNpm']) {
        const node = document.getElementById(id);
        if (node) node.textContent = '';
      }
      const alias = document.getElementById('enrollAlias').value.trim() ||
        localBrowserLink?.alias || 'server-' + Math.floor(Math.random() * 1000);
      const profile = document.getElementById('enrollProfile').value;
      const shareActiveConnections = document.getElementById('enrollShareActiveApps')?.checked === true;
      try {
        if (localBrowserLink) {
          const localPermission = await queryLocalLoopbackPermission();
          if (localPermission === 'denied') {
            throw new Error('Local device access is blocked. Allow Loopback network access for this site in browser Site settings, then retry.');
          }
          let reachable = false;
          try {
            const result = await fetchLocalCallback('http://127.0.0.1:' + localBrowserLink.port + '/ready', {
              cache: 'no-store', mode: 'cors', targetAddressSpace: 'loopback'
            }, 60000);
            reachable = result.ok;
          } catch { /* browser and local WSL listener may not share localhost */ }
          if (!reachable) {
            throw new Error('Cannot reach the local agent on this device. Open this link in a browser on the device being enrolled, allow Loopback network access when prompted, then retry.');
          }
        }
        const res = await fetch('/api/dashboard/devices/enroll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify({
            alias,
            requested_profile: profile,
            ...(shareActiveConnections ? { share_active_connections: true } : {})
          })
        });
        if (!res.ok) {
          const detail = await res.json().catch(() => ({}));
          throw new Error(typeof detail.error === 'string' ? detail.error : 'Could not generate an install command. Try again.');
        }
        const data = await res.json();
        if (activeTab !== 'add-device') return;
        const wasLocalEnrollment = Boolean(localBrowserLink);
        if (!data.commands || ['linux', 'windows', 'npm'].some(key => typeof data.commands[key] !== 'string')) {
          throw new Error('The server returned incomplete installation commands. Try again.');
        }
        if (localBrowserLink) {
          if (typeof data.enrollment_token !== 'string' || !data.enrollment_token) {
            throw new Error('The server did not return a one-time enrollment credential.');
          }
          let delivered;
          try {
            delivered = await fetchLocalCallback('http://127.0.0.1:' + localBrowserLink.port + '/enroll', {
              method: 'POST',
              mode: 'cors',
              targetAddressSpace: 'loopback',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ state: localBrowserLink.state, token: data.enrollment_token })
            }, ${LOCAL_ENROLLMENT_HANDOFF_TIMEOUT_MS});
          } catch {
            throw new Error('Cannot reach the local agent. Keep the terminal open and retry with a fresh alias after the pending enrollment expires.');
          }
          if (!delivered.ok) throw new Error('Local agent rejected this enrollment; check the terminal and retry.');
          completeLocalBrowserLink();
          const manual = document.getElementById('manualInstallCommands');
          if (manual) manual.style.display = 'none';
          if (button) button.style.display = 'none';
        } else {
          document.getElementById('cmdLinux').textContent = data.commands.linux;
          document.getElementById('cmdWindows').textContent = data.commands.windows;
          document.getElementById('cmdNpm').textContent = data.commands.npm;
          document.getElementById('manualInstallCommands').style.display = 'block';
        }
        document.getElementById('enrollOutput').style.display = 'block';
        const viewButton = document.getElementById('enrollViewDevice');
        if (viewButton) { viewButton.hidden = true; viewButton.style.display = 'none'; }
        watchEnrollment(typeof data.agent_id === 'string' ? data.agent_id : null);
        if (wasLocalEnrollment) updateEnrollmentStatus('Browser approval accepted. Waiting for your local agent to come online.');
      } catch (e) {
        if (activeTab === 'add-device' && errorNode) {
          errorNode.hidden = false;
          errorNode.textContent = e?.message || 'Could not generate an install command. Try again.';
        }
      } finally {
        enrollmentGenerationInFlight = false;
        if (button && button.isConnected !== false) {
          button.disabled = false;
          button.textContent = localBrowserLink ? 'Approve This Device' : 'Generate Install Command';
        }
      }
    }

`;
