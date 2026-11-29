let token = localStorage.getItem('fncam_token') || '';
let devicesCache = [];
let editingDeviceId = null;
const hlsInstances = [];

const $ = (id) => document.getElementById(id);

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function api(path, options = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, Object.assign({}, options, { headers }));
  const json = await res.json();
  if (res.status === 401 || json.code === 401) {
    logout();
    throw new Error(json.message || '登录已过期');
  }
  if (json.code !== 0) throw new Error(json.message || '请求失败');
  return json.data;
}

function logout() {
  token = '';
  localStorage.removeItem('fncam_token');
  destroyHls();
  $('appView').classList.add('hidden');
  $('loginView').classList.remove('hidden');
}

function destroyHls() {
  while (hlsInstances.length) {
    try { hlsInstances.pop().destroy(); } catch {}
  }
}

async function doLogin() {
  $('loginErr').textContent = '';
  try {
    const data = await api('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username: $('loginUser').value.trim(),
        password: $('loginPass').value
      })
    });
    token = data.token;
    localStorage.setItem('fncam_token', token);
    $('currentUser').textContent = data.user.username;
    $('loginView').classList.add('hidden');
    $('appView').classList.remove('hidden');
    await initApp();
  } catch (e) {
    $('loginErr').textContent = e.message;
  }
}

async function initApp() {
  $('recDate').value = todayStr();
  $('evDate').value = todayStr();
  await refreshSystemInfo();
  await loadDevices();
  renderLiveGrid();
}

async function refreshSystemInfo() {
  try {
    const info = await api('/api/v1/system/info');
    $('storageBadge').textContent = `已用存储: ${info.storage_used_text} · 录像 ${info.recordings_count} 条`;
  } catch {}
}

async function loadDevices() {
  devicesCache = await api('/api/v1/devices');
  const sel = $('recDevice');
  sel.innerHTML = '<option value="">全部摄像机</option>' +
    devicesCache.map((d) => `<option value="${d.id}">${d.name}</option>`).join('');
  renderDeviceTable();
}

function renderLiveGrid() {
  destroyHls();
  const grid = $('liveGrid');
  if (!devicesCache.length) {
    grid.innerHTML = '<div class="card">暂无摄像机，请点击左侧「摄像机管理」添加您的乐橙/RTSP 摄像机。</div>';
    return;
  }
  grid.innerHTML = '';
  devicesCache.forEach((dev) => {
    const card = document.createElement('div');
    card.className = 'cam-card';
    const modeLabel = dev.record_mode === 'motion' ? '移动侦测' : (dev.record_mode === 'continuous' ? '24h连录' : '仅预览');
    card.innerHTML = `
      <div class="cam-head">
        <strong>${dev.name}</strong>
        <div>
          <span class="badge ${dev.status === 'online' ? 'online' : ''}">${dev.status === 'online' ? '在线' : '连接中'}</span>
          <span class="badge ${dev.recording ? 'rec' : ''}">${dev.recording ? '● 录像中' : modeLabel}</span>
        </div>
      </div>
      <video class="cam-video" muted autoplay playsinline controls></video>
    `;
    grid.appendChild(card);
    const video = card.querySelector('video');
    const url = dev.hls_path;
    if (window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({ lowLatencyMode: true, backBufferLength: 10 });
      hls.loadSource(url);
      hls.attachMedia(video);
      hlsInstances.push(hls);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url;
    }
  });
}

function renderDeviceTable() {
  const box = $('deviceTable');
  if (!devicesCache.length) {
    box.innerHTML = '<div class="card">暂无摄像机</div>';
    return;
  }
  const modeMap = { motion: '仅移动侦测录像', continuous: '24小时连续录像', off: '关闭录像' };
  const srcMap = { nvr: 'NAS算法', onvif: '摄像机ONVIF' };
  box.innerHTML = devicesCache.map((d) => {
    const srcTag = d.record_mode === 'motion'
      ? `<span class="badge" style="margin-left:6px">${srcMap[d.motion_source] || 'NAS算法'}</span>`
      : '';
    const statusLine = d.motion_status_text
      ? ` · ${d.motion_status_text}`
      : '';
    return `
    <div class="device-row">
      <div>
        <strong>${d.name}</strong>
        <span class="badge ${d.status === 'online' ? 'online' : ''}" style="margin-left:8px">${d.status}</span>
        <span class="badge" style="margin-left:6px">${modeMap[d.record_mode] || d.record_mode}</span>
        ${srcTag}
        <div style="font-size:12px;color:#94a3b8;margin-top:6px">${d.host || 'RTSP'}${statusLine}</div>
      </div>
      <div class="toolbar">
        <button class="btn small" onclick="openDeviceModal(${d.id})">编辑</button>
        <button class="btn small danger" onclick="deleteDevice(${d.id})">删除</button>
      </div>
    </div>
  `;
  }).join('');
}

window.openDeviceModal = function (id) {
  editingDeviceId = id || null;
  const dev = devicesCache.find((d) => d.id === id);
  $('modalTitle').textContent = dev ? '编辑摄像机' : '添加摄像机';
  $('devName').value = dev ? dev.name : '';
  $('devRtsp').value = dev ? dev.rtsp_url : '';
  $('devMode').value = dev ? dev.record_mode : 'motion';
  $('devMotionSource').value = dev ? (dev.motion_source || 'nvr') : 'nvr';
  $('devOnvifPort').value = dev ? (dev.onvif_port || 80) : 80;
  toggleOnvifPortField();
  $('deviceModal').classList.remove('hidden');
};

function toggleOnvifPortField() {
  const show = $('devMode').value === 'motion' && $('devMotionSource').value === 'onvif';
  $('onvifPortField').classList.toggle('hidden', !show);
}
$('devMode').onchange = toggleOnvifPortField;
$('devMotionSource').onchange = toggleOnvifPortField;

window.deleteDevice = async function (id) {
  if (!confirm('确定删除这台摄像机？')) return;
  await api(`/api/v1/devices/${id}`, { method: 'DELETE' });
  await loadDevices();
};

async function loadRecordings() {
  const date = $('recDate').value;
  const devId = $('recDevice').value;
  const list = await api(`/api/v1/recordings?date=${encodeURIComponent(date)}&device_id=${devId}`);
  const box = $('recList');
  if (!list.length) {
    box.innerHTML = '<div style="padding:16px;color:#94a3b8">该日期暂无录像</div>';
    return;
  }
  box.innerHTML = list.map((r) => `
    <div class="rec-item" onclick="playRecording(${r.id}, '${r.device_name} ${r.started_at}')">
      <div>
        <div><strong>${r.device_name}</strong> · ${r.started_at.slice(11)}</div>
        <div style="font-size:12px;color:#94a3b8">${r.type === 'motion' ? '移动侦测' : '连续录像'} · ${r.duration}秒 · ${r.size_text}</div>
      </div>
      <a class="btn small" href="${r.file_url}?token=${encodeURIComponent(token)}" download onclick="event.stopPropagation()">下载</a>
    </div>
  `).join('');
}

window.playRecording = function (id, title) {
  const v = $('playbackVideo');
  v.src = `/api/v1/recordings/${id}/file?token=${encodeURIComponent(token)}`;
  v.play().catch(() => {});
  $('playbackMeta').textContent = `正在回放：${title}`;
};

async function loadEvents() {
  const date = $('evDate').value;
  const data = await api(`/api/v1/events?date=${encodeURIComponent(date)}`);
  const box = $('eventGrid');
  if (!data.list.length) {
    box.innerHTML = '<div class="card">该日期暂无移动侦测事件</div>';
    return;
  }
  box.innerHTML = data.list.map((ev) => `
    <div class="event-card">
      ${ev.snapshot_url ? `<img src="${ev.snapshot_url}" alt="snapshot" />` : ''}
      <div class="event-body">
        <strong>${ev.device_name}</strong> · ${ev.type_name}
        <div style="color:#94a3b8;font-size:12px;margin-top:4px">${ev.created_at}</div>
      </div>
    </div>
  `).join('');
}

async function loadSettings() {
  const s = await api('/api/v1/settings');
  $('setSensitivity').value = s.motion_sensitivity;
  $('setStopDelay').value = s.motion_stop_delay;
  $('setPreRecord').value = s.pre_record_seconds !== undefined ? s.pre_record_seconds : 5;
  $('setQuality').value = s.record_quality;
  $('setKeepDays').value = s.keep_days;
  $('setMaxGb').value = s.max_storage_gb;
}

// Event bindings
$('btnLogin').onclick = doLogin;
$('loginPass').onkeydown = (e) => { if (e.key === 'Enter') doLogin(); };
$('btnLogout').onclick = logout;
$('btnRefreshLive').onclick = async () => { await loadDevices(); renderLiveGrid(); };
$('btnAddDevice').onclick = () => window.openDeviceModal(null);
$('btnCancelDev').onclick = () => $('deviceModal').classList.add('hidden');
$('tplImouMain').onclick = () => {
  $('devRtsp').value = 'rtsp://admin:安全码@192.168.10.34:554/cam/realmonitor?channel=1&subtype=0';
};
$('tplImouSub').onclick = () => {
  $('devRtsp').value = 'rtsp://admin:安全码@192.168.10.34:554/cam/realmonitor?channel=1&subtype=1';
};
$('btnSaveDev').onclick = async () => {
  const payload = {
    name: $('devName').value.trim(),
    rtsp_url: $('devRtsp').value.trim(),
    record_mode: $('devMode').value,
    motion_source: $('devMotionSource').value,
    onvif_port: Number($('devOnvifPort').value) || 80
  };
  try {
    if (editingDeviceId) {
      await api(`/api/v1/devices/${editingDeviceId}`, { method: 'PUT', body: JSON.stringify(payload) });
    } else {
      await api('/api/v1/devices', { method: 'POST', body: JSON.stringify(payload) });
    }
    $('deviceModal').classList.add('hidden');
    await loadDevices();
    renderLiveGrid();
  } catch (e) {
    alert(e.message);
  }
};

$('btnLoadRecs').onclick = loadRecordings;
$('btnLoadEvents').onclick = loadEvents;
$('btnClearEvents').onclick = async () => {
  if (!confirm('确定清空全部事件记录？')) return;
  await api('/api/v1/events', { method: 'DELETE' });
  await loadEvents();
};
$('btnSaveSettings').onclick = async () => {
  try {
    await api('/api/v1/settings', {
      method: 'PUT',
      body: JSON.stringify({
        motion_sensitivity: Number($('setSensitivity').value),
        motion_stop_delay: Number($('setStopDelay').value),
        pre_record_seconds: Number($('setPreRecord').value),
        record_quality: $('setQuality').value,
        keep_days: Number($('setKeepDays').value),
        max_storage_gb: Number($('setMaxGb').value)
      })
    });
    alert('设置已保存，立即生效！');
  } catch (e) {
    alert(e.message);
  }
};
$('btnChangePwd').onclick = async () => {
  try {
    await api('/api/v1/auth/password', {
      method: 'POST',
      body: JSON.stringify({
        old_password: $('oldPwd').value,
        new_password: $('newPwd').value
      })
    });
    $('oldPwd').value = '';
    $('newPwd').value = '';
    alert('密码修改成功！');
  } catch (e) {
    alert(e.message);
  }
};

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.onclick = async () => {
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const tab = btn.dataset.tab;
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    $(`tab-${tab}`).classList.remove('hidden');
    if (tab === 'live') { await loadDevices(); renderLiveGrid(); }
    if (tab === 'playback') await loadRecordings();
    if (tab === 'events') await loadEvents();
    if (tab === 'devices') await loadDevices();
    if (tab === 'settings') await loadSettings();
    refreshSystemInfo();
  };
});

if (token) {
  api('/api/v1/auth/me').then((u) => {
    $('currentUser').textContent = u.username;
    $('loginView').classList.add('hidden');
    $('appView').classList.remove('hidden');
    initApp();
  }).catch(() => logout());
}
