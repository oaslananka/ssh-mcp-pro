/** Browser-side device operations; only server-confirmed state changes are reported as successful. */
export const DASHBOARD_DEVICE_MANAGEMENT_SCRIPT = `    let deviceAction = null;
    let deviceActionPending = false;

    async function loadDevices() {
      const generation = ++deviceLoadGeneration;
      try {
        const res = await fetch('/api/dashboard/devices', { cache: 'no-store' });
        if (!res.ok) throw new Error('Device API unavailable');
        const data = await res.json();
        if (!Array.isArray(data.devices)) throw new Error('Invalid device list');
        if (generation !== deviceLoadGeneration) return false;
        devicesList = data.devices;
        if (typeof data.strictVisibility === 'boolean') strictVisibilityEnabled = data.strictVisibility;
        devicesError = '';
        return true;
      } catch (e) {
        if (generation !== deviceLoadGeneration) return false;
        devicesError = 'unavailable';
        console.error('Failed to load devices', e);
        return false;
      } finally {
        if (generation === deviceLoadGeneration) {
          devicesLoaded = true;
          if (activeTab === 'devices') renderApp();
        }
      }
    }

    async function shareDevice(control) {
      if (control.disabled) return;
      control.disabled = true;
      const id = control.dataset.id;
      // Reload first: the connection's list is replaced as a whole.
      const fresh = await loadDevices();
      const dev = devicesList.find(d => d.id === id);
      const targets = dev?.unsharedConnections || [];
      if (!fresh || !targets.length) {
        control.disabled = false;
        return;
      }
      let saved = true;
      for (const target of targets) {
        const deviceIds = devicesList
          .filter(d => d.status !== 'revoked' && (d.aiConnections || []).some(c => c.id === target.id))
          .map(d => d.id).concat(id);
        try {
          const res = await fetch('/api/dashboard/ai-connections/' + encodeURIComponent(target.id) + '/devices', {
            method: 'PUT',
            headers: { 'X-SSH-MCP-Dashboard': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceIds })
          });
          const result = await res.json();
          if (!res.ok || !result.deviceIds?.includes(id)) saved = false;
        } catch {
          saved = false;
        }
      }
      deviceNotice = saved
        ? Array.from(new Set(targets.map(t => t.name))).join(' and ') + ' can now see ' + dev.alias + '.'
        : 'Could not share ' + dev.alias + '. Check Connected AI Apps and try again.';
      await loadDevices();
    }

    async function saveBrowserProfile(control){
      if(control.disabled)return;
      const dev=devicesList.find(d=>d.id===control.dataset.id);
      const connectionId=control.dataset.connection;
      control.disabled=true;
      try {
        const res=await fetch('/api/dashboard/browser-profile',{
          method:'PUT',headers:{'X-SSH-MCP-Dashboard':'1','Content-Type':'application/json'},
          body:JSON.stringify({browserId:dev.id,action:connectionId?'default':'link',connectionId,
            computerId:connectionId?dev.browserProfile.computerId:control.value})
        });
        if(!res.ok || (await res.json()).browserId!==dev.id)throw Error('Save failed');
      } catch { window.alert('Could not save this browser. Check your account and AI access.'); }
      finally { await loadDevices(); }
    }
    async function revokeComputerGroup(control){
      const computer=devicesList.find(d=>d.id===control.dataset.id);
      if(!computer||control.disabled)return;
      const profiles=devicesList.filter(d=>d.browserProfile?.computerId===computer.id && d.status!=='revoked');
      if(!window.confirm('Revoke access to '+computer.alias+' and '+profiles.map(d=>d.alias).join(', ')+'? Each will require a new enrollment.'))return;
      control.disabled=true;
      try {
        const res=await fetch('/api/dashboard/browser-profile',{
          method:'PUT',headers:{'X-SSH-MCP-Dashboard':'1','Content-Type':'application/json'},
          body:JSON.stringify({action:'revoke-group',computerId:computer.id,browsers:profiles.map(d=>d.id)})
        });
        if(!res.ok || !(await res.json()).revoked)throw Error('Failed');
      } catch { window.alert('Group revocation could not be confirmed. Review the current device list.'); }
      finally { await loadDevices(); }
    }
    function openDeviceAction(id, kind) {
      if (deviceActionPending) return;
      const device = devicesList.find(item => item.id === id);
      if (!device) return;
      deviceAction = { id, kind, alias: device.alias };
      const dialog = document.getElementById('deviceActionDialog');
      document.getElementById('deviceActionTitle').textContent =
        (kind === 'remove' ? 'Remove ' : 'Revoke access for ') + device.alias + '?';
      document.getElementById('deviceActionDescription').textContent = kind === 'remove'
        ? 'This disconnects the agent, removes the device and its AI access grants, and retains audit history. To use it again, enroll it again. Files on the computer are not deleted.'
        : 'This disconnects the agent and blocks AI access. The device stays in your list until you remove it.';
      if(devicesList.some(d=>d.browserProfile?.computerId===id)){
        document.getElementById('deviceActionDescription').textContent+=' Linked browsers will stay connected as independent profiles.';
      }
      const feedback = document.getElementById('deviceActionFeedback');
      feedback.hidden = true;
      feedback.textContent = '';
      document.getElementById('deviceActionConfirm').textContent = kind === 'remove' ? 'Remove device' : 'Revoke access';
      dialog.oncancel = event => {
        if (deviceActionPending) event.preventDefault();
        else deviceAction = null;
      };
      dialog.showModal();
    }

    function cancelDeviceAction() {
      if (deviceActionPending) return;
      document.getElementById('deviceActionDialog').close();
      deviceAction = null;
    }

    function revokeDevice(id) { openDeviceAction(id, 'revoke'); }
    function removeDevice(id) { openDeviceAction(id, 'remove'); }

    async function confirmDeviceAction() {
      if (!deviceAction || deviceActionPending) return;
      const { id, kind, alias } = deviceAction;
      const confirmButton = document.getElementById('deviceActionConfirm');
      const cancelButton = document.getElementById('deviceActionCancel');
      const feedback = document.getElementById('deviceActionFeedback');
      deviceActionPending = true;
      confirmButton.disabled = cancelButton.disabled = true;
      confirmButton.textContent = kind === 'remove' ? 'Removing…' : 'Revoking…';
      feedback.hidden = true;
      try {
        const endpoint = '/api/dashboard/devices/' + encodeURIComponent(id);
        const res = await fetch(endpoint + (kind === 'revoke' ? '/revoke' : ''), {
          method: kind === 'remove' ? 'DELETE' : 'POST',
          headers: { 'X-SSH-MCP-Dashboard': '1' }
        });
        const detail = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(res.status === 401 ? 'Your session expired. Sign in again.' :
            (detail.error || 'Request failed (HTTP ' + res.status + ').'));
        }
        const confirmed = kind === 'remove'
          ? detail.removed === true && detail.agent_id === id
          : detail.device?.id === id && detail.device.status === 'revoked';
        if (!confirmed) throw new Error('The server did not confirm the change.');
        ++deviceLoadGeneration;
        if (kind === 'remove') {
          devicesList = devicesList.filter(device => device.id !== id);
        } else {
          devicesList = devicesList.map(device => device.id === id
            ? { ...device, ...detail.device, isLiveConnected: false } : device);
        }
        deviceNotice = kind === 'remove' ? alias + ' was removed.' : 'Access revoked for ' + alias + '.';
        document.getElementById('deviceActionDialog').close();
        deviceAction = null;
        if (activeTab === 'devices') renderApp();
        await loadDevices();
        if (activeTab === 'devices') document.getElementById('deviceNotice')?.focus();
      } catch (e) {
        // The request may have reached the server even if its response was lost.
        // Read back the authoritative inventory before asking the user to retry.
        const refreshed = await loadDevices();
        if (refreshed && (kind === 'remove'
          ? !devicesList.some(device => device.id === id)
          : devicesList.some(device => device.id === id && device.status === 'revoked'))) {
          deviceNotice = kind === 'remove' ? alias + ' is no longer in your device list.' : 'Access revoked for ' + alias + '.';
          document.getElementById('deviceActionDialog').close();
          deviceAction = null;
          if (activeTab === 'devices') {
            renderApp();
            document.getElementById('deviceNotice')?.focus();
          }
          return;
        }
        feedback.textContent = 'Could not confirm the change. ' + e.message + ' Retry or cancel and refresh.';
        feedback.hidden = false;
      } finally {
        deviceActionPending = false;
        confirmButton.disabled = cancelButton.disabled = false;
        confirmButton.textContent = kind === 'remove' ? 'Remove device' : 'Revoke access';
      }
    }

    let setupWatchTimer = null;
    let setupWatchInFlight = false;
    function stopSetupWatch() {
      if (setupWatchTimer !== null) clearInterval(setupWatchTimer);
      setupWatchTimer = null;
      setupWatchInFlight = false;
    }
    function openEnrolledDevicesTab() {
      switchTab('devices');
    }
    function setSetupWatchContent(text, showRetry) {
      const el = document.getElementById('setupWatchStatus');
      if (!el) return;
      el.hidden = false;
      if (showRetry && typeof el.innerHTML === 'string') {
        el.innerHTML = escapeHtml(text) +
          ' <button type="button" class="btn btn-outline btn-sm" onclick="watchSetupConnection()">Check again</button>' +
          ' <button type="button" class="btn btn-outline btn-sm" onclick="openEnrolledDevicesTab()">Open Enrolled Devices</button>';
      } else {
        el.textContent = text;
      }
    }
    function watchSetupConnection(expectedAgentId) {
      stopSetupWatch();
      const targetId = typeof expectedAgentId === 'string' && expectedAgentId ? expectedAgentId : null;
      setSetupWatchContent(
        targetId
          ? 'Waiting for enrollment ' + targetId + ' to connect…'
          : 'Command copied. Run it on the target device and approve the browser link to bind the new device ID. Previously enrolled devices coming back online are ignored.',
        false,
      );
      // Record ALL known device IDs (online, offline, pending, revoked) so an existing device reconnecting is never mistaken for a new setup.
      const baselineAllIds = new Set(devicesList.map(d => d.id));
      let polls = 0;
      let consecutiveErrors = 0;
      setupWatchTimer = setInterval(async () => {
        if (setupWatchInFlight) return;
        if (activeTab !== 'add-device') {
          stopSetupWatch();
          return;
        }
        polls += 1;
        if (polls > 36) {
          stopSetupWatch();
          setSetupWatchContent(
            targetId
              ? 'Device ' + targetId + ' is not online yet after 3 minutes. Check the installer output, or create a fresh enrollment if the code expired.'
              : 'No new device connected after 3 minutes. Existing devices are unchanged. Check the terminal output, or recover an existing device from Enrolled Devices.',
            true,
          );
          return;
        }
        setupWatchInFlight = true;
        try {
          const res = await fetch('/api/dashboard/devices', { cache: 'no-store' });
          if (activeTab !== 'add-device') {
            stopSetupWatch();
            return;
          }
          if (res.status === 401) {
            stopSetupWatch();
            setSetupWatchContent('Your dashboard session expired. Sign in again to verify setup.', false);
            return;
          }
          if (!res.ok) throw new Error('Device API unavailable');
          const data = await res.json();
          if (!Array.isArray(data.devices)) throw new Error('Invalid device list');
          devicesList = data.devices;
          if (typeof data.strictVisibility === 'boolean') strictVisibilityEnabled = data.strictVisibility;
          devicesError = '';
          consecutiveErrors = 0;
          if (targetId) {
            const matched = devicesList.find(d => d.id === targetId);
            if (matched?.status === 'revoked') {
              stopSetupWatch();
              setSetupWatchContent('Registration ' + targetId + ' was revoked. Start a fresh enrollment to connect.', false);
              return;
            }
            if (matched?.isLiveConnected) {
              stopSetupWatch();
              const sharedCount = Array.isArray(matched.aiConnections) ? matched.aiConnections.length : 0;
              const shareNote = sharedCount > 0
                ? ' Shared with ' + sharedCount + ' AI connection(s). Verify from your AI app.'
                : ' Not yet shared with an AI app — new devices are not added automatically; share it under Connected AI Apps.';
              setSetupWatchContent(matched.alias + ' (' + matched.id + ') heartbeat is online.' + shareNote, false);
            }
            return;
          }
          const newlyRegistered = devicesList.filter(d => !baselineAllIds.has(d.id) && d.isLiveConnected && d.status !== 'revoked');
          if (newlyRegistered.length === 1) {
            stopSetupWatch();
            const created = newlyRegistered[0];
            const sharedCount = Array.isArray(created.aiConnections) ? created.aiConnections.length : 0;
            const shareNote = sharedCount > 0
              ? ' Shared with ' + sharedCount + ' AI connection(s).'
              : ' Not yet shared with an AI app — open Connected AI Apps to share it explicitly.';
            setSetupWatchContent('New device ' + created.alias + ' (' + created.id + ') connected (live heartbeat).' + shareNote, false);
          } else if (newlyRegistered.length > 1) {
            stopSetupWatch();
            const labels = newlyRegistered.map(d => d.alias + ' (' + d.id + ')').join(', ');
            setSetupWatchContent('Multiple new devices connected concurrently: ' + labels + '. Open Enrolled Devices to confirm each device and share it with an AI app.', true);
          }
        } catch {
          consecutiveErrors += 1;
          if (consecutiveErrors >= 3) {
            setSetupWatchContent('Connection check temporarily unavailable (retrying…). Your devices have not changed.', false);
          }
        } finally {
          setupWatchInFlight = false;
        }
      }, 5000);
    }

    async function changeDesktopAccess(id, level) {
      deviceNotice = '';
      if (level === 'control' && !window.confirm('Allow authorized AI apps with desktop permission to view the screen and use mouse and keyboard on this device? You can turn it off anytime here or locally with SSH_MCP_AGENT_DESKTOP=off.')) {
        await loadDevices();
        return;
      }
      try {
        const res = await fetch('/api/dashboard/devices/' + encodeURIComponent(id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify({ desktop: level })
        });
        if (!res.ok) throw new Error('Request failed (HTTP ' + res.status + ').');
        const detail = await res.json();
        const desktop = detail.device && detail.device.desktop;
        const confirmed = detail.device?.id === id && desktop && (level === 'control' ? desktop.control : level === 'view' ? desktop.view && !desktop.control : !desktop.view);
        if (!confirmed) throw new Error('The server did not confirm the change.');
        deviceNotice = level === 'off' ? 'Desktop access turned off.' : level === 'view' ? 'Your AI can now see this device’s screen.' : 'Your AI can now see and control this device’s desktop.';
      } catch (e) {
        deviceNotice = 'Could not confirm the desktop access change. ' + e.message;
      }
      await loadDevices();
    }

    async function changeBrowserAccess(id, level) {
      deviceNotice = '';
      try {
        const res = await fetch('/api/dashboard/devices/' + encodeURIComponent(id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify({ browser: level })
        });
        const detail = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(detail.error || 'Request failed (HTTP ' + res.status + ').');
        const browser = detail.device && detail.device.browser;
        const confirmed = detail.device?.id === id && browser && (level === 'control' ? browser.control : level === 'read' ? browser.read && !browser.control : !browser.read);
        if (!confirmed) throw new Error('The server did not confirm the change.');
        deviceNotice = level === 'off' ? 'Browser access turned off.' : id.startsWith('agt_browser_') ? 'Agent tabs enabled. Manage site permissions in the extension.' : level === 'read' ? 'Browser read access enabled. Share a tab locally in the extension.' : 'Browser read and control enabled. Share a tab locally in the extension.';
      } catch (e) {
        deviceNotice = 'Could not confirm the browser access change. ' + e.message;
      }
      await loadDevices();
    }

    function showAgentUpdateHelp(id) {
      const help = document.getElementById('agent-update-help-' + id);
      if (help) help.hidden = !help.hidden;
    }

    async function copyAgentUpdateCommand(id) {
      const help = document.getElementById('agent-update-help-' + id);
      if (!help || help.hidden) return;
      try {
        await navigator.clipboard.writeText('ssh-mcp-pro-agent update auto-enable');
        deviceNotice = 'Automatic update command copied. Run it on this device.';
      } catch {
        deviceNotice = 'Copy unavailable. Run ssh-mcp-pro-agent update auto-enable on this device.';
      }
      renderApp();
    }

    async function changeBrowserSiteMode(id, mode) {
      deviceNotice = '';
      if (mode === 'restricted') {
        const advanced = document.getElementById('browser-advanced-' + id);
        if (advanced) advanced.hidden = false;
        return;
      }
      const device = devicesList.find(dev => dev.id === id);
      if (mode !== 'shared' || !device?.browser?.supports_shared_tabs || !device?.browser?.read) return;
      try {
        const res = await fetch('/api/dashboard/devices/' + encodeURIComponent(id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify({ allowBrowserOrigins: ['shared-tabs'] })
        });
        const detail = await res.json().catch(() => ({}));
        const saved = detail.device?.browser?.allowed_origins;
        if (!res.ok || detail.device?.id !== id || !Array.isArray(saved) ||
            saved.length !== 1 || saved[0] !== 'shared-tabs') {
          throw new Error(detail.error || 'The server did not confirm shared-tab access.');
        }
        deviceNotice = 'Any explicitly shared tab is now allowed. Other tabs are not accessible.';
      } catch (e) {
        deviceNotice = 'Could not update browser site access. ' + e.message;
      }
      await loadDevices();
    }

    async function saveBrowserOrigins(id) {
      deviceNotice = '';
      const input = document.getElementById('browser-origins-' + id);
      if (!input) return;
      const origins = input.value.split(String.fromCodePoint(10)).map(s => s.trim()).filter(Boolean);
      try {
        const res = await fetch('/api/dashboard/devices/' + encodeURIComponent(id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify({ allowBrowserOrigins: origins })
        });
        const detail = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(detail.error || 'Request failed (HTTP ' + res.status + ').');
        const browser = detail.device?.browser;
        const saved = browser?.allowed_origins;
        if (detail.device?.id !== id || !Array.isArray(saved) || saved.some(site => typeof site !== 'string') || (origins.length ? !browser.read || saved.length === 0 : saved.length !== 0)) {
          throw new Error('The server did not confirm the allowed sites. Enable browser access before saving non-empty sites.');
        }
        deviceNotice = saved.length ? 'Allowed browser sites updated (' + saved.length + ').' : 'Allowed browser sites cleared (all sites denied).';
      } catch (e) {
        deviceNotice = 'Could not save allowed browser sites. ' + e.message;
      }
      await loadDevices();
    }

    async function changePolicy(id, profile) {
      deviceNotice = '';
      try {
        const res = await fetch('/api/dashboard/devices/' + encodeURIComponent(id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify({ policy: { profile } })
        });
        if (!res.ok) throw new Error('Request failed (HTTP ' + res.status + ').');
        const detail = await res.json();
        if (detail.device?.id !== id || detail.device.profile !== profile) throw new Error('The server did not confirm the profile.');
        deviceNotice = detail.device.policy_application_state === 'applied'
          ? 'Permission profile updated and verified on the device.'
          : 'Permission profile saved on the server. Device application is not yet verified.';
      } catch (e) {
        deviceNotice = 'Could not confirm the permission change. ' + e.message;
      }
      await loadDevices();
    }
`;
