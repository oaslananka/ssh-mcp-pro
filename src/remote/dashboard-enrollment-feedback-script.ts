import { ENROLLMENT_FAILURE_PREFIX } from "./enrollment-failure.js";

/** Maximum wall-clock time for delivery of an approved enrollment to the local CLI. */
export const LOCAL_ENROLLMENT_HANDOFF_TIMEOUT_MS = 30_000;

/** Client-side enrollment status and first-run feedback embedded in the dashboard HTML. */
export const DASHBOARD_ENROLLMENT_FEEDBACK_SCRIPT = `
    // Why a setup stopped and what to do. The agent sends only the code; its
    // answer is never shown as it is.
    const SETUP_PROBLEMS = new Map([
      ['folder_permissions', 'Another account on this computer can change the folder the agent uses (.sshautomator in your user folder, or a folder above it), so its key would not be safe there. In the folder\\'s Properties, under Security, leave only your account, SYSTEM and Administrators. Then press the button again.'],
      ['folder_create', 'The agent could not create or write its folder (.sshautomator in your user folder). Check that the disk is not full and that a security program is not blocking it. Then press the button again.'],
      ['folder_timeout', 'Windows took too long to check the agent\\'s folder. This can happen while the computer is busy. Wait a moment, then press the button again.'],
      ['service_unreachable', 'The agent could not reach the service from this computer. Check its internet connection, VPN, proxy or firewall. Then press the button again.'],
      ['service_refused', 'The service did not accept this computer. Close the terminal, run the setup command again and approve the new page.'],
      ['approval_expired', 'This approval was replaced or has expired. Press the button again.'],
      ['agent_unreachable', 'Cannot reach the local agent. Open this page in a browser on the computer you are adding, keep its terminal open and allow Loopback network access if the browser asks. Then press the button again. For a computer without a browser, open Add Device in a new tab and choose That computer has no browser.'],
      ['agent_timeout', 'The local agent did not answer in time. Look at its terminal: if it says the agent is enrolled, open Devices. If not, keep it open and press the button again.'],
      ['browser_blocked', 'Your browser blocks this page from reaching the local agent. Allow Loopback network access for this site in the browser\\'s Site settings, then press the button again.'],
      ['unknown', 'This computer could not finish the setup. Its terminal shows the reason. Keep it open and press the button again.']
    ]);

    // Counts the reason only. A failed report must not hide the reason itself.
    function setupProblem(reason) {
      const known = SETUP_PROBLEMS.has(reason) ? reason : 'unknown';
      fetch('/api/dashboard/devices/setup-problem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
        body: JSON.stringify({ reason: known })
      }).catch(() => {});
      return new Error(SETUP_PROBLEMS.get(known));
    }

    async function agentFailureReason(response) {
      const answer = await response.text().catch(() => '');
      return answer.startsWith('${ENROLLMENT_FAILURE_PREFIX}') ? answer.slice(${ENROLLMENT_FAILURE_PREFIX.length}) : 'unknown';
    }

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
            : ' New devices are not automatically added to existing AI apps; open AI apps to share it.';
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
        '<div class="enroll-fields">' +
        '<label for="enrollAlias">Name<input id="enrollAlias" class="input" type="text" value="' + escapeHtml(aliasValue) + '" placeholder="e.g. home-server"></label>' +
        '<label for="enrollProfile">What your AI may do<select id="enrollProfile" class="input">' +
        '<option value="read-only" selected>View only: status, logs and files</option>' +
        '<option value="operations">Operations: also restart services, Docker and safe commands</option>' +
        '<option value="full-admin">Full admin: also change files and run commands as root</option>' +
        '</select></label>' +
        '<label class="enroll-share"><input id="enrollShareActiveApps" type="checkbox" checked> <span>Let my connected AI apps use this computer</span></label>' +
        '</div>'
      );
    }
    function renderLocalApproval() {
      return '<div class="card device-wizard">' +
        '<h2>Approve this computer</h2>' +
        '<p class="device-scope-note">The agent you started is waiting for you. Nothing to copy.</p>' +
        renderEnrollmentFields(localBrowserLink.alias) +
        '<button id="generateEnrollmentButton" type="button" class="btn btn-primary" onclick="generateEnrollment()">Approve This Device</button>' +
        '<p class="device-scope-note" style="margin:14px 0 0">Chrome may ask to access other apps on this device. Choose Allow, then press the button again.</p>' +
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
            throw setupProblem('browser_blocked');
          }
          let reachable = false;
          let busy = false;
          try {
            const result = await fetchLocalCallback('http://127.0.0.1:' + localBrowserLink.port + '/ready', {
              cache: 'no-store', mode: 'cors', targetAddressSpace: 'loopback'
            }, 60000);
            reachable = result.ok;
            busy = result.status === 409;
          } catch { /* browser and local WSL listener may not share localhost */ }
          if (busy) {
            throw new Error('This computer is still working on your last approval. Wait a few seconds, then press the button again.');
          }
          if (!reachable) throw setupProblem('agent_unreachable');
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
            throw setupProblem('agent_timeout');
          }
          if (!delivered.ok) throw setupProblem(await agentFailureReason(delivered));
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
