export const DASHBOARD_AI_PROFILE_SCRIPT = `    function renderAiProfilesSection() {
      const cards = aiProfilesList.map((profile, idx) => {
        const selected = new Set(profile.deviceIds || []);
        const allDevices = profile.allDevices === true;
        const linked = aiConnectionsList.filter(c => c.status === 'active' && c.profileId === profile.id);
        const allId = 'ai-profile-' + idx + '-all';
        const allChoice = '<label class="ai-device-choice" for="' + allId + '"><input id="' + allId +
          '" type="checkbox" data-profile-all="' + idx + '" ' + (allDevices ? 'checked ' : '') +
          'onchange="toggleProfileAllDevices(' + idx + ', this.checked)"><span><strong>Current and future devices</strong>' +
          '<small>Includes devices you add later. Device profiles still limit each action.</small></span></label>';
        const choices = devicesError ? '<p role="alert">Devices unavailable. Refresh to retry.</p>' :
          devicesList.filter(d => d.status !== 'revoked').map(device => {
            const cid = 'ai-profile-' + idx + '-' + device.id;
            return '<label class="ai-device-choice" for="' + escapeHtml(cid) + '"><input id="' + escapeHtml(cid) +
              '" type="checkbox" data-profile-index="' + idx + '" value="' + escapeHtml(device.id) + '" ' +
              (selected.has(device.id) ? 'checked ' : '') + (allDevices ? 'disabled ' : '') + '><span><strong>' +
              escapeHtml(device.alias) + '</strong><small>' + (device.isLiveConnected ? 'Online' : 'Offline') +
              ' · ' + escapeHtml(device.profile || 'Device') + '</small></span></label>';
          }).join('');
        const linkedHtml = linked.length
          ? '<ul class="ai-profile-links">' + linked.map(conn => {
              const ci = aiConnectionsList.indexOf(conn);
              return '<li><span><strong>' + escapeHtml(conn.clientName) + '</strong> <small>Connection ' +
                escapeHtml(conn.id.slice(-8)) + '</small></span><span class="ai-profile-link-actions">' +
                '<button type="button" class="btn btn-outline btn-sm" onclick="assignAiConnectionProfile(' + ci + ', null)">Detach</button>' +
                '<button type="button" class="btn btn-outline btn-sm" onclick="disconnectAiConnection(' + ci + ')">Disconnect</button></span></li>';
            }).join('') + '</ul>'
          : '<p class="ai-profile-empty-links">No active connections assigned yet. Assign connections in Connected AI Apps to manage them together.</p>';
        return '<article class="card ai-connection-card"><div class="ai-connection-top"><div><span class="eyebrow">SHARED AI PROFILE</span><h3>' +
          escapeHtml(profile.name) + '</h3><small>' + linked.length + ' linked connection(s) · credentials & revocation stay separate</small></div>' +
          '<span class="status-pill online">' + (allDevices ? 'All devices' : selected.size + ' device(s)') + '</span></div>' +
          linkedHtml + '<fieldset class="ai-device-fieldset"><legend>Devices shared with this profile</legend>' + allChoice +
          (choices || (allDevices ? '' : '<p>No devices available.</p>')) + '</fieldset>' +
          '<div class="ai-client-actions"><button type="button" class="btn btn-primary btn-sm" onclick="saveAiProfileDevices(' + idx + ')"' +
          (devicesError ? ' disabled' : '') + '>Save profile devices</button>' +
          (linked.length === 0 ? '<button type="button" class="btn btn-outline btn-sm" onclick="removeAiProfile(' + idx + ')">Remove profile</button>' : '') +
          '</div></article>';
      }).join('');
      return '<section class="ai-profiles-section" aria-labelledby="aiProfilesHeading"><div class="ai-profiles-header"><div>' +
        '<h3 id="aiProfilesHeading" class="ai-client-section-heading">Shared AI app profiles</h3>' +
        '<p class="ai-profile-note">Group web and desktop connections of an AI app under one device list after you confirm them. Tokens, OAuth identities and disconnection stay independent.</p>' +
        '</div><form class="ai-profile-create" onsubmit="createAiProfile(event)"><label class="sr-only" for="newAiProfileName">Profile name</label>' +
        '<input id="newAiProfileName" type="text" maxlength="80" placeholder="e.g. Claude (Web + Desktop)" required>' +
        '<button type="submit" class="btn btn-outline btn-sm">Create profile</button></form></div>' +
        (cards ? '<div class="ai-connection-grid">' + cards + '</div>' : '') + '</section>';
    }

    function toggleProfileAllDevices(idx, checked) {
      document.querySelectorAll('[data-profile-index="' + idx + '"]').forEach(input => { input.disabled = checked; });
    }

    async function createAiProfile(event) {
      event.preventDefault();
      const input = document.getElementById('newAiProfileName');
      const name = (input?.value || '').trim();
      if (!name) return;
      const currentIds = devicesList.filter(d => d.status !== 'revoked').map(d => d.id);
      try {
        const res = await fetch('/api/dashboard/ai-profiles', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify({ name, deviceIds: currentIds }),
        });
        if (!res.ok) throw new Error('Profile creation failed');
        aiClientNotice = 'Created shared profile ' + name + '. Assign connections in Connected AI Apps to use it.';
        await loadAiClients();
      } catch {
        aiClientNotice = 'Could not create shared profile. Choose a unique name and try again.';
        if (activeTab === 'ai-clients') document.getElementById('tabContent').innerHTML = renderAiClientsPanel();
      }
    }

    async function saveAiProfileDevices(idx) {
      const profile = aiProfilesList[idx];
      if (!profile || devicesError) return;
      const allDevices = document.querySelector('[data-profile-all="' + idx + '"]')?.checked === true;
      const deviceIds = [...document.querySelectorAll('[data-profile-index="' + idx + '"]:checked')].map(el => el.value);
      try {
        const res = await fetch('/api/dashboard/ai-profiles/' + encodeURIComponent(profile.id) + '/devices', {
          method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify(allDevices ? { allDevices: true } : { deviceIds }),
        });
        if (!res.ok) throw new Error('Update failed');
        aiClientNotice = 'Updated devices for shared profile ' + profile.name + '. Linked connections follow immediately.';
        await loadAiClients();
      } catch {
        aiClientNotice = 'Could not update shared profile devices. Refresh and retry.';
        if (activeTab === 'ai-clients') document.getElementById('tabContent').innerHTML = renderAiClientsPanel();
      }
    }

    async function assignAiConnectionProfile(connectionIndex, profileId) {
      const connection = aiConnectionsList[connectionIndex];
      if (!connection || connection.status !== 'active') return;
      try {
        const res = await fetch('/api/dashboard/ai-connections/' + encodeURIComponent(connection.id) + '/profile', {
          method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-SSH-MCP-Dashboard': '1' },
          body: JSON.stringify({ profileId: profileId || null }),
        });
        if (!res.ok) throw new Error('Assignment failed');
        aiClientNotice = profileId ? 'Connection assigned to shared profile. Credentials remain separate.' : 'Connection detached to standalone device management.';
        await loadAiClients();
      } catch {
        aiClientNotice = 'Could not update connection profile assignment. Refresh and retry.';
        if (activeTab === 'ai-clients') document.getElementById('tabContent').innerHTML = renderAiClientsPanel();
      }
    }

    async function removeAiProfile(idx) {
      const profile = aiProfilesList[idx];
      if (!profile) return;
      try {
        const res = await fetch('/api/dashboard/ai-profiles/' + encodeURIComponent(profile.id), {
          method: 'DELETE', headers: { 'X-SSH-MCP-Dashboard': '1' },
        });
        if (!res.ok) throw new Error('Remove failed');
        aiClientNotice = 'Removed shared profile ' + profile.name + '.';
        await loadAiClients();
      } catch {
        aiClientNotice = 'Could not remove shared profile. Detach active connections first.';
        if (activeTab === 'ai-clients') document.getElementById('tabContent').innerHTML = renderAiClientsPanel();
      }
    }
`;
