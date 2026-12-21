// 登录态仅存 sessionStorage（关闭浏览器即自动清除），同时清理所有历史 Cookie 与旧持久化 token
function clearAllCookies() {
  try {
    document.cookie.split(';').forEach((c) => {
      const name = c.split('=')[0].trim();
      if (name) {
        document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/`;
      }
    });
  } catch {}
}
clearAllCookies();
localStorage.removeItem('fncam_token');

let token = sessionStorage.getItem('fncam_session_token') || '';
let devicesCache = [];
let editingDeviceId = null;
const hlsInstances = [];

let liveLayoutSize = 2;
let livePage = 0;

const $ = (id) => document.getElementById(id);

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function parseEpochSec(str) {
  if (!str) return 0;
  const t = new Date(str.replace(' ', 'T')).getTime();
  return Number.isNaN(t) ? 0 : Math.floor(t / 1000);
}

function formatTimeSec(sec) {
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatHmSec(sec) {
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function loadRememberedCredentials() {
  try {
    const raw = localStorage.getItem('fncam_saved_cred');
    if (!raw) return;
    const cred = JSON.parse(raw);
    if (cred.username) $('loginUser').value = cred.username;
    if (cred.password) $('loginPass').value = cred.password;
    $('loginRememberPwd').checked = true;
  } catch {}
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
  sessionStorage.removeItem('fncam_session_token');
  localStorage.removeItem('fncam_token');
  clearAllCookies();
  destroyHls();
  stopAllPbSlots();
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
  const username = $('loginUser').value.trim();
  const password = $('loginPass').value;
  const rememberPwd = $('loginRememberPwd').checked;
  try {
    const data = await api('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password })
    });
    token = data.token;
    sessionStorage.setItem('fncam_session_token', token);
    if (rememberPwd) {
      localStorage.setItem('fncam_saved_cred', JSON.stringify({ username, password }));
    } else {
      localStorage.removeItem('fncam_saved_cred');
    }
    $('currentUser').textContent = data.user.username;
    $('loginView').classList.add('hidden');
    $('appView').classList.remove('hidden');
    await initApp();
  } catch (e) {
    $('loginErr').textContent = e.message;
  }
}

async function initApp() {
  pbSelectedDate = todayStr();
  const now = new Date();
  calViewYear = now.getFullYear();
  calViewMonth = now.getMonth();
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
  if (!pbSelectionInitialized && devicesCache.length > 0) {
    devicesCache.forEach((d) => pbSelectedIds.add(d.id));
    pbSelectionInitialized = true;
  } else {
    // Keep only existing devices in selection
    const validIds = new Set(devicesCache.map((d) => d.id));
    [...pbSelectedIds].forEach((id) => {
      if (!validIds.has(id)) pbSelectedIds.delete(id);
    });
  }
  const evDevSel = $('evDeviceFilter');
  if (evDevSel) {
    const prev = evDevSel.value;
    evDevSel.innerHTML = '<option value="">全部摄像机</option>' +
      devicesCache.map((d) => `<option value="${d.id}">${d.name}</option>`).join('');
    if (prev) evDevSel.value = prev;
  }
  renderPbCameraList();
  renderDeviceTable();
}

function renderLiveGrid() {
  destroyHls();
  const grid = $('liveGrid');
  grid.className = `live-grid grid-${liveLayoutSize}`;

  if (!devicesCache.length) {
    $('livePageLabel').textContent = '1 / 1';
    grid.innerHTML = '<div class="card">暂无摄像机，请点击左侧「摄像机管理」添加您的乐橙/RTSP 摄像机。</div>';
    return;
  }

  const totalPages = Math.max(1, Math.ceil(devicesCache.length / liveLayoutSize));
  if (livePage >= totalPages) livePage = 0;
  $('livePageLabel').textContent = `${livePage + 1} / ${totalPages}`;

  const slice = devicesCache.slice(livePage * liveLayoutSize, (livePage + 1) * liveLayoutSize);
  grid.innerHTML = '';

  slice.forEach((dev) => {
    const card = document.createElement('div');
    card.className = 'cam-card';
    const mode = dev.effective_mode || dev.record_mode;
    const modeLabel = mode === 'motion' ? '移动侦测' : (mode === 'continuous' ? '24h连录' : '仅预览');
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
    const effMode = d.effective_mode || d.record_mode;
    const planTag = d.schedule_enabled ? '<span class="badge" style="margin-left:6px">7×24计划</span>' : '';
    const srcTag = effMode === 'motion'
      ? `<span class="badge" style="margin-left:6px">${srcMap[d.motion_source] || 'NAS算法'}</span>`
      : '';
    const statusLine = d.motion_status_text ? ` · ${d.motion_status_text}` : '';
    return `
    <div class="device-row">
      <div>
        <strong>${d.name}</strong>
        <span class="badge ${d.status === 'online' ? 'online' : ''}" style="margin-left:8px">${d.status}</span>
        <span class="badge" style="margin-left:6px">${modeMap[effMode] || effMode}</span>
        ${planTag}
        ${srcTag}
        <div style="font-size:12px;color:#94a3b8;margin-top:6px">${d.host || 'RTSP'}${statusLine}</div>
      </div>
      <div class="toolbar">
        <button class="btn small" onclick="openDeviceModal(${d.id})">编辑</button>
        <button class="btn small danger" onclick="deleteDevice(${d.id})">删除</button>
      </div>
    </div>`;
  }).join('');
}

// ============================================================
// 4 标签页摄像机编辑器（串流 / 7x24计划 / 抗干扰 / 16x9区域）
// ============================================================
let editSchedule = Array(7).fill('m'.repeat(24));
let editBrush = 'm';
let isPaintingSched = false;

let editRoi = '1'.repeat(144).split('');
let roiBrush = '1';
let isPaintingRoi = false;

const DAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

function switchModalTab(name) {
  document.querySelectorAll('.mtab').forEach((b) => b.classList.toggle('active', b.dataset.mtab === name));
  document.querySelectorAll('.mtab-pane').forEach((p) => p.classList.toggle('hidden', p.id !== `mtab-${name}`));
  if (name === 'roi' && editingDeviceId) {
    loadRoiSnapshot();
  }
}

document.querySelectorAll('.mtab').forEach((b) => {
  b.onclick = () => switchModalTab(b.dataset.mtab);
});

document.querySelectorAll('.brush-btn').forEach((b) => {
  b.onclick = () => {
    editBrush = b.dataset.brush;
    document.querySelectorAll('.brush-btn').forEach((x) => x.classList.toggle('active', x === b));
  };
});

function renderScheduleGrid() {
  const grid = $('scheduleGrid');
  grid.innerHTML = '';
  const corner = document.createElement('div');
  corner.className = 'sch-hdr';
  corner.textContent = '周\\时';
  grid.appendChild(corner);
  for (let h = 0; h < 24; h++) {
    const hdr = document.createElement('div');
    hdr.className = 'sch-hdr';
    hdr.textContent = String(h);
    grid.appendChild(hdr);
  }
  for (let d = 0; d < 7; d++) {
    const dayEl = document.createElement('div');
    dayEl.className = 'sch-day';
    dayEl.textContent = DAY_LABELS[d];
    grid.appendChild(dayEl);
    for (let h = 0; h < 24; h++) {
      const cell = document.createElement('div');
      const val = editSchedule[d][h] || 'm';
      cell.className = `sch-cell ${val}`;
      const paint = () => {
        const chars = editSchedule[d].split('');
        chars[h] = editBrush;
        editSchedule[d] = chars.join('');
        cell.className = `sch-cell ${editBrush}`;
        $('devScheduleEnabled').checked = true;
      };
      cell.onmousedown = (e) => { e.preventDefault(); isPaintingSched = true; paint(); };
      cell.onmouseenter = () => { if (isPaintingSched) paint(); };
      grid.appendChild(cell);
    }
  }
}

function renderRoiGrid() {
  const grid = $('roiGrid');
  grid.innerHTML = '';
  for (let i = 0; i < 144; i++) {
    const cell = document.createElement('div');
    cell.className = 'roi-cell' + (editRoi[i] === '1' ? ' on' : '');
    const paint = () => {
      editRoi[i] = roiBrush;
      cell.className = 'roi-cell' + (roiBrush === '1' ? ' on' : '');
    };
    cell.onmousedown = (e) => { e.preventDefault(); isPaintingRoi = true; paint(); };
    cell.onmouseenter = () => { if (isPaintingRoi) paint(); };
    grid.appendChild(cell);
  }
}

window.addEventListener('mouseup', () => {
  isPaintingSched = false;
  isPaintingRoi = false;
});

async function loadRoiSnapshot() {
  if (!editingDeviceId) return;
  try {
    const data = await api(`/api/v1/devices/${editingDeviceId}/snapshot`);
    if (data && data.snapshot_url) {
      $('roiBgImg').src = data.snapshot_url + '?t=' + Date.now();
    }
  } catch {}
}

$('btnSchedFillMotion').onclick = () => { editSchedule = Array(7).fill('m'.repeat(24)); $('devScheduleEnabled').checked = true; renderScheduleGrid(); };
$('btnSchedFillCont').onclick = () => { editSchedule = Array(7).fill('c'.repeat(24)); $('devScheduleEnabled').checked = true; renderScheduleGrid(); };
$('roiToolAdd').onclick = () => { roiBrush = '1'; $('roiToolAdd').classList.add('primary'); $('roiToolErase').classList.remove('primary'); };
$('roiToolErase').onclick = () => { roiBrush = '0'; $('roiToolErase').classList.add('primary'); $('roiToolAdd').classList.remove('primary'); };
$('roiToolAll').onclick = () => { editRoi = '1'.repeat(144).split(''); renderRoiGrid(); };
$('roiToolClear').onclick = () => { editRoi = '0'.repeat(144).split(''); renderRoiGrid(); };
$('btnRefreshRoiSnap').onclick = loadRoiSnapshot;

function toggleOnvifPortField() {
  $('onvifPortField').classList.toggle('hidden', $('devMotionSource').value !== 'onvif');
}
$('devMotionSource').onchange = toggleOnvifPortField;

window.openDeviceModal = function (id) {
  editingDeviceId = id || null;
  const dev = devicesCache.find((d) => d.id === id);
  $('modalTitle').textContent = dev ? `编辑摄像机 - ${dev.name}` : '添加摄像机';
  $('devName').value = dev ? dev.name : '';
  $('devRtsp').value = dev ? dev.rtsp_url : '';
  $('devMode').value = dev ? (dev.record_mode || 'motion') : 'motion';
  $('devStreamRes').value = dev ? (dev.stream_resolution || 'original') : 'original';
  $('devStreamFps').value = dev ? String(dev.stream_fps || 0) : '0';
  $('devStreamQuality').value = dev ? String(dev.stream_quality || 3) : '3';
  $('devScheduleEnabled').checked = dev ? Boolean(dev.schedule_enabled) : false;
  editSchedule = dev && Array.isArray(dev.schedule) && dev.schedule.length === 7
    ? [...dev.schedule]
    : Array(7).fill('m'.repeat(24));
  $('devMotionSource').value = dev ? (dev.motion_source || 'onvif') : 'onvif';
  $('devOnvifPort').value = dev ? (dev.onvif_port || 80) : 80;
  $('devAntiInterference').checked = dev ? (dev.anti_interference !== false) : true;
  $('devTriggerOnInterference').checked = dev ? Boolean(dev.trigger_on_interference) : false;
  editRoi = (dev && typeof dev.motion_roi === 'string' && dev.motion_roi.length === 144)
    ? dev.motion_roi.split('')
    : '1'.repeat(144).split('');
  $('roiBgImg').src = '';

  toggleOnvifPortField();
  renderScheduleGrid();
  renderRoiGrid();
  switchModalTab('basic');
  $('deviceModal').classList.remove('hidden');
};

window.deleteDevice = async function (id) {
  if (!confirm('确定删除这台摄像机？')) return;
  await api(`/api/v1/devices/${id}`, { method: 'DELETE' });
  await loadDevices();
};

// ============================================================
// 专业 NVR 风格多画面同步时间轴回放（动态自适应网格 + 绿标月历 + 快慢放/停止）
// ============================================================
const WT_MAJOR_STEPS = [1, 3, 5, 10, 30, 60, 120, 240, 480];
const WT_SPEEDS = [0.25, 0.5, 1.0, 1.5, 2.0, 4.0, 8.0];
let wtZoomIdx = 5; // 默认 60 分钟刻度
let wtAnimMajorMin = 60;
let wtZoomAnimId = null;
let wtSlideAnimId = null;

let pbSelectedIds = new Set();
let pbSelectionInitialized = false;
let pbSingleDeviceId = null;
let pbSelectedDate = todayStr();
let calViewYear = new Date().getFullYear();
let calViewMonth = new Date().getMonth(); // 0..11
let pbRecDates = new Set();

let pbSlots = []; // { device, video, overlay, overlayText, statusEl, currentRec }
let pbRecordings = [];
let pbLoadedDates = new Set();
let pbLoadingDates = new Set();
let pbEvents = [];

function shiftDateStr(dateStr, deltaDays) {
  const parts = dateStr.split('-').map(Number);
  const d = new Date(parts[0], (parts[1] || 1) - 1, (parts[2] || 1) + deltaDays);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function epochToDateStr(epochSec) {
  const d = new Date(epochSec * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function ensurePlaybackDatesLoaded(dateList) {
  const missing = dateList.filter((d) => d && !pbLoadedDates.has(d) && !pbLoadingDates.has(d));
  if (!missing.length) return;
  missing.forEach((d) => pbLoadingDates.add(d));
  const sorted = [...missing].sort();
  try {
    const recs = await api(
      `/api/v1/recordings?start_date=${encodeURIComponent(sorted[0])}&end_date=${encodeURIComponent(sorted[sorted.length - 1])}`
    );
    const byId = new Map(pbRecordings.map((r) => [r.id, r]));
    for (const r of recs) {
      const s = r.started_at_ms ? (r.started_at_ms / 1000) : parseEpochSec(r.started_at);
      const e = r.ended_at_ms ? (r.ended_at_ms / 1000) : Math.max(s + (r.duration || 1), parseEpochSec(r.ended_at));
      byId.set(r.id, Object.assign({}, r, { _startSec: s, _endSec: e }));
    }
    pbRecordings = [...byId.values()].sort((a, b) => a._startSec - b._startSec);
    missing.forEach((d) => pbLoadedDates.add(d));
    drawWebTimeline();
  } catch {
    // ignore transient error
  } finally {
    missing.forEach((d) => pbLoadingDates.delete(d));
  }
}

function syncCrossDayCursor(epochSec) {
  const curDate = epochToDateStr(epochSec);
  if (curDate !== pbSelectedDate) {
    pbSelectedDate = curDate;
    const parts = curDate.split('-').map(Number);
    const y = parts[0];
    const m = (parts[1] || 1) - 1;
    if (y !== calViewYear || m !== calViewMonth) {
      calViewYear = y;
      calViewMonth = m;
      loadCalendarDates();
    } else {
      renderCalendar();
    }
  }
  ensurePlaybackDatesLoaded([
    shiftDateStr(curDate, -1),
    curDate,
    shiftDateStr(curDate, 1)
  ]);
}
let pbCurrentSec = Math.floor(Date.now() / 1000);
let pbIsPlaying = false;
let pbMuted = false;
let wtDragging = false;
let wtDragMoved = false;
let wtDownX = 0;
let wtLastX = 0;
let wtSpeedIdx = 2; // 1.0x
let wtSpeed = 1.0;

function wtZoomLabel(m) {
  return m >= 60 ? `${m / 60} 小时` : `${m} 分钟`;
}

function updateSpeedUI() {
  wtSpeed = WT_SPEEDS[wtSpeedIdx];
  const badge = $('wtSpeedBadge');
  if (badge) badge.textContent = `${wtSpeed.toFixed(wtSpeed < 1 ? 2 : 1)}x`;
  pbSlots.forEach((s) => {
    try { s.video.playbackRate = wtSpeed; } catch {}
  });
}

function wtAnimateZoom(targetMin) {
  if (wtZoomAnimId) cancelAnimationFrame(wtZoomAnimId);
  const startVal = wtAnimMajorMin;
  const startTs = performance.now();
  const duration = 240;
  $('wtZoomBadge').textContent = `刻度: ${wtZoomLabel(targetMin)}`;

  const step = (now) => {
    const t = Math.min(1, (now - startTs) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    wtAnimMajorMin = startVal + (targetMin - startVal) * eased;
    drawWebTimeline();
    if (t < 1) wtZoomAnimId = requestAnimationFrame(step);
  };
  wtZoomAnimId = requestAnimationFrame(step);
}

function wtAnimateToEpoch(targetSec, thenPlay = true) {
  if (wtSlideAnimId) cancelAnimationFrame(wtSlideAnimId);
  const startSec = pbCurrentSec;
  const startTs = performance.now();
  const duration = 280;

  if (thenPlay) {
    seekAllPbSlotsToEpoch(targetSec, true);
  }

  const step = (now) => {
    const t = Math.min(1, (now - startTs) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    pbCurrentSec = Math.round(startSec + (targetSec - startSec) * eased);
    drawWebTimeline();
    if (t < 1) {
      wtSlideAnimId = requestAnimationFrame(step);
    } else {
      pbCurrentSec = targetSec;
      drawWebTimeline();
    }
  };
  wtSlideAnimId = requestAnimationFrame(step);
}

function wtZoomIn() {
  if (wtZoomIdx > 0) {
    wtZoomIdx--;
    wtAnimateZoom(WT_MAJOR_STEPS[wtZoomIdx]);
  }
}

function wtZoomOut() {
  if (wtZoomIdx < WT_MAJOR_STEPS.length - 1) {
    wtZoomIdx++;
    wtAnimateZoom(WT_MAJOR_STEPS[wtZoomIdx]);
  }
}

function wtSecondsPerPixel(canvasWidth) {
  return (wtAnimMajorMin * 4.5 * 60) / Math.max(1, canvasWidth);
}

function stopAllPbSlots(statusMsg = '已停止播放，拖动时间轴或点击播放按钮开始回放') {
  pbIsPlaying = false;
  pbSlots.forEach((s) => {
    try {
      s.video.pause();
      s.video.removeAttribute('src');
      s.video.load();
    } catch {}
    s.video.classList.add('hidden-video');
    if (s.overlayText) s.overlayText.textContent = '待命';
    s.overlay.classList.remove('hidden');
    if (s.statusEl) s.statusEl.textContent = '待命';
    s.currentRec = null;
  });
  if ($('wtPlayPause')) $('wtPlayPause').textContent = '▶ 播放';
  if ($('btnDownloadCurrent')) $('btnDownloadCurrent').classList.add('hidden');
  if (statusMsg && $('playbackMeta')) $('playbackMeta').textContent = statusMsg;
}

function renderPbCameraList() {
  const box = $('pbCamList');
  if (!box) return;
  if ($('pbSelectedCount')) $('pbSelectedCount').textContent = String(pbSelectedIds.size);
  if (!devicesCache.length) {
    box.innerHTML = '<div style="padding:12px;color:#64748b;font-size:12px;">暂无摄像机</div>';
    return;
  }
  box.innerHTML = devicesCache.map((d) => {
    const checked = pbSelectedIds.has(d.id);
    return `
      <label class="nvr-cam-item ${checked ? 'checked' : ''}" data-dev-id="${d.id}">
        <input type="checkbox" ${checked ? 'checked' : ''} onchange="togglePbCamera(${d.id}, this.checked)" />
        <span class="nvr-cam-dot ${d.status === 'online' ? 'online' : ''}"></span>
        <span class="nvr-cam-name" title="${d.name}">${d.name}</span>
      </label>
    `;
  }).join('');
}

window.togglePbCamera = function (id, checked) {
  if (checked) pbSelectedIds.add(id);
  else {
    pbSelectedIds.delete(id);
    if (pbSingleDeviceId === id) pbSingleDeviceId = null;
  }
  renderPbCameraList();
  const wasPlaying = pbIsPlaying;
  rebuildPlaybackGrid();
  loadCalendarDates();
  if (wasPlaying && pbSlots.length > 0) {
    seekAllPbSlotsToEpoch(pbCurrentSec, true);
  } else {
    drawWebTimeline();
  }
};

function computeDynamicGridDims(count) {
  if (count <= 1) return { cols: 1, rows: 1 };
  if (count === 2) return { cols: 2, rows: 1 };
  if (count <= 4) return { cols: 2, rows: 2 };
  if (count <= 6) return { cols: 3, rows: 2 };
  if (count <= 9) return { cols: 3, rows: 3 };
  if (count <= 12) return { cols: 4, rows: 3 };
  return { cols: 4, rows: 4 };
}

function rebuildPlaybackGrid() {
  stopAllPbSlots('');
  const grid = $('playbackGrid');
  if (!grid) return;
  grid.innerHTML = '';
  pbSlots = [];

  let visibleDevs = devicesCache.filter((d) => pbSelectedIds.has(d.id));
  if (pbSingleDeviceId && visibleDevs.some((d) => d.id === pbSingleDeviceId)) {
    visibleDevs = visibleDevs.filter((d) => d.id === pbSingleDeviceId);
  }

  if (!visibleDevs.length) {
    grid.style.gridTemplateColumns = '1fr';
    grid.style.gridTemplateRows = '1fr';
    grid.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;color:#64748b;font-size:14px;">请在右上角勾选至少一个摄像机</div>';
    return;
  }

  const { cols, rows } = computeDynamicGridDims(visibleDevs.length);
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;

  const FILM_ICON_SVG = '<svg viewBox="0 0 24 24"><path d="M18,4v1h-2V4H8v1H6V4H4v16h2v-1h2v1h8v-1h2v1h2V4h-2zM8,17H6v-2h2v2zM8,13H6v-2h2v2zM8,9H6V7h2v2zM14,17h-4v-4h4v4zM14,11h-4V7h4v4zM18,17h-2v-2h2v2zM18,13h-2v-2h2v2zM18,9h-2V7h2v2z"/></svg>';

  visibleDevs.forEach((dev) => {
    const cell = document.createElement('div');
    cell.className = 'pb-cell' + (pbSingleDeviceId === dev.id ? ' active-single' : '');
    cell.title = '双击放大 / 还原多画面';
    cell.innerHTML = `
      <div class="pb-cell-overlay-head">
        <span>${dev.name}</span>
        <span class="pb-cell-status">待命</span>
      </div>
      <video class="hidden-video" playsinline></video>
      <div class="pb-empty-overlay">${FILM_ICON_SVG}<span class="pb-empty-text">待命</span></div>
    `;
    cell.ondblclick = () => {
      const wasPlaying = pbIsPlaying;
      pbSingleDeviceId = pbSingleDeviceId === dev.id ? null : dev.id;
      rebuildPlaybackGrid();
      if (wasPlaying) seekAllPbSlotsToEpoch(pbCurrentSec, true);
      else drawWebTimeline();
    };
    grid.appendChild(cell);

    const video = cell.querySelector('video');
    video.muted = pbMuted;
    const overlay = cell.querySelector('.pb-empty-overlay');
    const overlayText = cell.querySelector('.pb-empty-text');
    const statusEl = cell.querySelector('.pb-cell-status');
    const slot = { device: dev, video, overlay, overlayText, statusEl, currentRec: null };

    video.addEventListener('timeupdate', () => {
      if (!wtDragging && pbIsPlaying && slot.currentRec && !video.paused) {
        const primary = pbSlots.find((s) => s.currentRec && !s.video.paused);
        if (primary === slot) {
          const masterSec = slot.currentRec._startSec + video.currentTime;
          const newSec = Math.floor(masterSec);
          if (newSec !== pbCurrentSec) {
            pbCurrentSec = newSec;
            // 主时钟走到新的一秒时，自动唤醒刚好进入录像区间的等待画面（传入精确浮点毫秒 masterSec）
            pbSlots.forEach((other) => {
              if (!other.currentRec) {
                const hit = pbRecordings.find(
                  (r) => r.device_id === other.device.id && masterSec >= r._startSec && masterSec <= r._endSec
                );
                if (hit) seekSinglePbSlot(other, masterSec, true);
              }
            });
          }
          // 无感微变速同步：副画面偏差 0.35~3.0s 时 ±6% 丝滑追平，绝不硬跳画面
          pbSlots.forEach((other) => {
            if (other === slot || !other.currentRec || other.video.paused) return;
            const otherSec = other.currentRec._startSec + other.video.currentTime;
            const drift = masterSec - otherSec;
            if (Math.abs(drift) > 0.35 && Math.abs(drift) <= 3.0) {
              const targetRate = wtSpeed * (drift > 0 ? 1.06 : 0.94);
              if (Math.abs(other.video.playbackRate - targetRate) > 0.01) {
                other.video.playbackRate = targetRate;
              }
            } else if (Math.abs(drift) <= 0.15) {
              if (Math.abs(other.video.playbackRate - wtSpeed) > 0.01) {
                other.video.playbackRate = wtSpeed;
              }
            }
          });
          drawWebTimeline();
        }
      }
    });

    video.addEventListener('ended', () => {
      if (!slot.currentRec) return;
      const endedId = slot.currentRec.id;
      const next = pbRecordings.find(
        (r) => r.device_id === dev.id && r.id !== endedId && pbCurrentSec >= r._startSec - 2 && pbCurrentSec <= r._endSec
      );
      if (next) {
        seekSinglePbSlot(slot, Math.max(pbCurrentSec, next._startSec), true);
      } else {
        setSlotNoRecording(slot, '该时段无录像');
      }
    });

    pbSlots.push(slot);
  });
}

function setSlotNoRecording(slot, text) {
  slot.currentRec = null;
  try {
    slot.video.pause();
    slot.video.removeAttribute('src');
    slot.video.load();
  } catch {}
  slot.video.classList.add('hidden-video');
  if (slot.overlayText) slot.overlayText.textContent = text;
  slot.overlay.classList.remove('hidden');
  slot.statusEl.textContent = '无录像';
}

function seekSinglePbSlot(slot, epochSec, autoPlay) {
  // 严格匹配当前时间点，绝不提前抢跑未来的录像
  const rec = pbRecordings.find(
    (r) => r.device_id === slot.device.id && epochSec >= r._startSec && epochSec <= r._endSec
  );

  if (!rec) {
    setSlotNoRecording(slot, '该时段无录像');
    return null;
  }

  const offsetSec = Math.max(0, epochSec - rec._startSec);
  const srcUrl = `${rec.file_url}?token=${encodeURIComponent(token)}`;
  slot.video.muted = pbMuted;
  slot.video.classList.remove('hidden-video');
  slot.overlay.classList.add('hidden');
  slot.statusEl.textContent = `${rec.started_at.slice(11)} · ${rec.size_text}`;

  if (slot.currentRec && slot.currentRec.id === rec.id && slot.video.src) {
    slot.video.currentTime = offsetSec;
    slot.video.playbackRate = wtSpeed;
    if (autoPlay) slot.video.play().catch(() => {});
  } else {
    slot.currentRec = rec;
    slot.video.src = srcUrl;
    slot.video.onloadedmetadata = () => {
      slot.video.currentTime = Math.min(offsetSec, Math.max(0, (slot.video.duration || offsetSec) - 0.5));
      slot.video.playbackRate = wtSpeed;
      if (autoPlay) slot.video.play().catch(() => {});
    };
  }
  return rec;
}

function seekAllPbSlotsToEpoch(epochSec, autoPlay = true) {
  pbCurrentSec = epochSec;
  pbIsPlaying = autoPlay;
  $('wtPlayPause').textContent = autoPlay ? '⏸ 暂停' : '▶ 播放';

  let firstRec = null;
  pbSlots.forEach((slot) => {
    const rec = seekSinglePbSlot(slot, epochSec, autoPlay);
    if (!firstRec && rec) firstRec = rec;
  });

  const dl = $('btnDownloadCurrent');
  if (firstRec) {
    dl.href = `${firstRec.file_url}?token=${encodeURIComponent(token)}`;
    dl.classList.remove('hidden');
    $('playbackMeta').textContent = `${pbSelectedDate} · 同步回放中 (${firstRec.device_name})`;
  } else {
    dl.classList.add('hidden');
    $('playbackMeta').textContent = `${pbSelectedDate} ${formatTimeSec(epochSec)} · 当前勾选画面在该时段无录像`;
  }
  drawWebTimeline();
}

function visiblePbRecordings() {
  const ids = new Set(pbSlots.map((s) => s.device.id));
  if (!ids.size) return [];
  return pbRecordings.filter((r) => ids.has(r.device_id));
}

function drawWebTimeline() {
  const canvas = $('webTimelineCanvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(rect.width);
  const h = 62;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);

  ctx.fillStyle = '#0d1118';
  ctx.fillRect(0, 0, w, h);

  const trackTop = 28;
  const trackBottom = 56;
  const trackH = trackBottom - trackTop;
  ctx.fillStyle = '#1e242e';
  ctx.fillRect(0, trackTop, w, trackH);

  const spp = wtSecondsPerPixel(w);
  const cx = w / 2;
  const nowSec = Math.floor(Date.now() / 1000);
  const leftSec = pbCurrentSec - cx * spp;
  const rightSec = pbCurrentSec + cx * spp;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, trackTop, w, trackH);
  ctx.clip();

  // Future dark shade
  const nowX = cx + (nowSec - pbCurrentSec) / spp;
  if (nowX < w) {
    ctx.fillStyle = '#141820';
    ctx.fillRect(Math.max(0, nowX), trackTop, w - Math.max(0, nowX), trackH);
  }

  // Recording bars
  for (const rec of visiblePbRecordings()) {
    if (rec._endSec < leftSec - 60 || rec._startSec > rightSec + 60) continue;
    const rawSx = cx + (rec._startSec - pbCurrentSec) / spp;
    const rawEx = cx + (rec._endSec - pbCurrentSec) / spp;
    const barW = Math.max(6, rawEx - rawSx);
    const sx = Math.max(0, rawSx);
    const ex = Math.min(w, rawSx + barW);
    if (ex <= 0 || sx >= w) continue;
    ctx.fillStyle = rec.type === 'motion' ? '#38b6ff' : '#22c55e';
    ctx.fillRect(sx, trackTop + 2, ex - sx, trackH - 4);
  }
  ctx.restore();

  // Track top/bottom borders
  ctx.strokeStyle = '#262e3a';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, trackTop);
  ctx.lineTo(w, trackTop);
  ctx.moveTo(0, trackBottom);
  ctx.lineTo(w, trackBottom);
  ctx.stroke();

  const majorMin = WT_MAJOR_STEPS[wtZoomIdx];
  const majorStep = majorMin * 60;
  const subDiv = majorMin === 1 ? 4 : (majorMin === 3 || majorMin === 30 ? 3 : 4);
  const minorStep = Math.max(15, Math.floor(majorStep / subDiv));
  const firstT = Math.floor(leftSec / minorStep) * minorStep;

  ctx.strokeStyle = '#64748b';
  ctx.fillStyle = '#94a3b8';
  ctx.font = '11px -apple-system, sans-serif';
  ctx.textAlign = 'center';

  for (let t = firstT; t <= rightSec + minorStep; t += minorStep) {
    const x = cx + (t - pbCurrentSec) / spp;
    if (x < -30 || x > w + 30) continue;
    const isMajor = (t % majorStep === 0);
    ctx.beginPath();
    ctx.moveTo(x, trackTop - (isMajor ? 6 : 3));
    ctx.lineTo(x, trackTop);
    ctx.stroke();
    if (isMajor) {
      const dt = new Date(t * 1000);
      const isMidnight = dt.getHours() === 0 && dt.getMinutes() === 0;
      if (isMidnight) {
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(`${String(dt.getMonth() + 1).padStart(2, '0')}/${String(dt.getDate()).padStart(2, '0')} 00:00`, x, trackTop - 9);
        ctx.fillStyle = '#94a3b8';
      } else {
        ctx.fillText(formatHmSec(t), x, trackTop - 9);
      }
    }
  }

  // Yellow/Gold playhead needle
  ctx.strokeStyle = '#facc15';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(cx, 2);
  ctx.lineTo(cx, trackBottom + 2);
  ctx.stroke();

  ctx.restore();
  $('wtTimeBubble').textContent = formatTimeSec(pbCurrentSec);
  syncCrossDayCursor(pbCurrentSec);
}

// ============================================================
// 右下月历（有录像日期绿色高亮）
// ============================================================
async function loadCalendarDates() {
  const ym = `${calViewYear}-${String(calViewMonth + 1).padStart(2, '0')}`;
  const ids = [...pbSelectedIds].join(',');
  try {
    const data = await api(`/api/v1/recordings/dates?month=${encodeURIComponent(ym)}&device_ids=${encodeURIComponent(ids)}`);
    pbRecDates = new Set(data.dates || []);
  } catch {
    pbRecDates = new Set();
  }
  renderCalendar();
}

function renderCalendar() {
  const grid = $('pbCalGrid');
  if (!grid) return;
  $('calMonthLabel').textContent = `${calViewMonth + 1}月`;
  $('calYearLabel').textContent = `${calViewYear}`;

  const firstDow = new Date(calViewYear, calViewMonth, 1).getDay(); // 0=Sun..6=Sat
  const daysInMonth = new Date(calViewYear, calViewMonth + 1, 0).getDate();
  const today = todayStr();

  let html = '';
  for (let i = 0; i < firstDow; i++) {
    html += '<div class="cal-day empty"></div>';
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${calViewYear}-${String(calViewMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const cls = ['cal-day'];
    if (pbRecDates.has(ds)) cls.push('has-rec');
    if (ds === pbSelectedDate) cls.push('selected');
    if (ds === today) cls.push('today');
    html += `<button type="button" class="${cls.join(' ')}" onclick="selectCalendarDate('${ds}')">${d}</button>`;
  }
  grid.innerHTML = html;
}

window.selectCalendarDate = function (dateStr) {
  pbSelectedDate = dateStr;
  renderCalendar();
  loadRecordings();
};

async function loadRecordings() {
  renderPbCameraList();
  rebuildPlaybackGrid();
  loadCalendarDates();

  pbRecordings = [];
  pbLoadedDates.clear();
  pbLoadingDates.clear();

  const prevDate = shiftDateStr(pbSelectedDate, -1);
  const nextDate = shiftDateStr(pbSelectedDate, 1);
  const [recs, evData] = await Promise.all([
    api(`/api/v1/recordings?start_date=${encodeURIComponent(prevDate)}&end_date=${encodeURIComponent(nextDate)}`),
    api(`/api/v1/events?date=${encodeURIComponent(pbSelectedDate)}`)
  ]);

  pbRecordings = recs.map((r) => {
    const s = r.started_at_ms ? (r.started_at_ms / 1000) : parseEpochSec(r.started_at);
    const e = r.ended_at_ms ? (r.ended_at_ms / 1000) : Math.max(s + (r.duration || 1), parseEpochSec(r.ended_at));
    return Object.assign({}, r, { _startSec: s, _endSec: e });
  }).sort((a, b) => a._startSec - b._startSec);

  pbLoadedDates.add(prevDate);
  pbLoadedDates.add(pbSelectedDate);
  pbLoadedDates.add(nextDate);

  pbEvents = (evData.list || []).map((ev) => Object.assign({}, ev, { _sec: parseEpochSec(ev.created_at) }))
    .sort((a, b) => a._sec - b._sec);

  const visToday = visiblePbRecordings().filter((r) => (r.started_at || '').startsWith(pbSelectedDate));
  if (!visToday.length) {
    pbCurrentSec = parseEpochSec(`${pbSelectedDate} 12:00:00`);
    $('playbackMeta').textContent = `${pbSelectedDate} · 当前勾选摄像机暂无录像（可左右拖动跨天查看）`;
    drawWebTimeline();
    return;
  }

  // 进入回放默认不自动播放，指针停在当天最新一段录像开头待命
  const latest = visToday[visToday.length - 1];
  pbCurrentSec = latest._startSec;
  $('btnDownloadCurrent').classList.add('hidden');
  $('playbackMeta').textContent = `${pbSelectedDate} · 共 ${visToday.length} 段录像，点击播放或拖动时间轴开始回放`;
  drawWebTimeline();
}

// Timeline canvas mouse click / drag + wheel zoom
const wtCanvas = $('webTimelineCanvas');
wtCanvas.addEventListener('mousedown', (e) => {
  if (wtSlideAnimId) cancelAnimationFrame(wtSlideAnimId);
  wtDragging = true;
  wtDragMoved = false;
  wtDownX = e.clientX;
  wtLastX = e.clientX;
});
window.addEventListener('mousemove', (e) => {
  if (!wtDragging) return;
  const dx = e.clientX - wtLastX;
  if (Math.abs(e.clientX - wtDownX) >= 4) wtDragMoved = true;
  wtLastX = e.clientX;
  const spp = wtSecondsPerPixel(wtCanvas.getBoundingClientRect().width);
  pbCurrentSec = Math.round(pbCurrentSec - dx * spp);
  drawWebTimeline();
});
window.addEventListener('mouseup', (e) => {
  if (!wtDragging) return;
  wtDragging = false;
  if (!wtDragMoved) {
    // Click-to-seek on timeline
    const rect = wtCanvas.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const spp = wtSecondsPerPixel(rect.width);
    const target = Math.round(pbCurrentSec + (clickX - rect.width / 2) * spp);
    wtAnimateToEpoch(target, true);
  } else {
    seekAllPbSlotsToEpoch(pbCurrentSec, true);
  }
});
wtCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.deltaY < 0) wtZoomIn();
  else wtZoomOut();
}, { passive: false });

// Camera selection shortcuts
$('btnPbSelectAll').onclick = () => {
  devicesCache.forEach((d) => pbSelectedIds.add(d.id));
  pbSingleDeviceId = null;
  renderPbCameraList();
  rebuildPlaybackGrid();
  loadCalendarDates();
  drawWebTimeline();
};
$('btnPbClearAll').onclick = () => {
  pbSelectedIds.clear();
  pbSingleDeviceId = null;
  renderPbCameraList();
  rebuildPlaybackGrid();
  loadCalendarDates();
  drawWebTimeline();
};

// Calendar navigation
$('calPrevMonth').onclick = () => {
  calViewMonth--;
  if (calViewMonth < 0) { calViewMonth = 11; calViewYear--; }
  loadCalendarDates();
};
$('calNextMonth').onclick = () => {
  calViewMonth++;
  if (calViewMonth > 11) { calViewMonth = 0; calViewYear++; }
  loadCalendarDates();
};
$('calPrevYear').onclick = () => { calViewYear--; loadCalendarDates(); };
$('calNextYear').onclick = () => { calViewYear++; loadCalendarDates(); };

// Playback transport controls
$('wtStop').onclick = () => stopAllPbSlots();
$('wtPlayPause').onclick = () => {
  if (!pbSlots.some((s) => s.currentRec)) {
    seekAllPbSlotsToEpoch(pbCurrentSec, true);
    return;
  }
  pbIsPlaying = !pbIsPlaying;
  pbSlots.forEach((s) => {
    if (s.currentRec) {
      if (pbIsPlaying) s.video.play().catch(() => {});
      else s.video.pause();
    }
  });
  $('wtPlayPause').textContent = pbIsPlaying ? '⏸ 暂停' : '▶ 播放';
};
$('wtSlowDown').onclick = () => {
  if (wtSpeedIdx > 0) {
    wtSpeedIdx--;
    updateSpeedUI();
  }
};
$('wtSpeedUp').onclick = () => {
  if (wtSpeedIdx < WT_SPEEDS.length - 1) {
    wtSpeedIdx++;
    updateSpeedUI();
  }
};
$('wtSpeedBadge').onclick = () => {
  wtSpeedIdx = 2; // 1.0x
  updateSpeedUI();
};
$('wtMute').onclick = () => {
  pbMuted = !pbMuted;
  $('wtMute').textContent = pbMuted ? '🔇' : '🔊';
  pbSlots.forEach((s) => { s.video.muted = pbMuted; });
};
$('wtLatest').onclick = () => {
  const vis = visiblePbRecordings();
  if (vis.length) wtAnimateToEpoch(vis[vis.length - 1]._startSec, true);
};
$('wtPrevEvent').onclick = () => {
  const starts = [...new Set(visiblePbRecordings().map((r) => r._startSec))].sort((a, b) => a - b);
  const prev = [...starts].reverse().find((s) => s < pbCurrentSec - 3);
  if (prev !== undefined) wtAnimateToEpoch(prev, true);
};
$('wtNextEvent').onclick = () => {
  const starts = [...new Set(visiblePbRecordings().map((r) => r._startSec))].sort((a, b) => a - b);
  const next = starts.find((s) => s > pbCurrentSec + 3);
  if (next !== undefined) wtAnimateToEpoch(next, true);
};
$('wtRewind10').onclick = () => wtAnimateToEpoch(pbCurrentSec - 10, true);
$('wtForward10').onclick = () => wtAnimateToEpoch(pbCurrentSec + 10, true);
$('wtZoomIn').onclick = wtZoomIn;
$('wtZoomOut').onclick = wtZoomOut;
window.addEventListener('resize', drawWebTimeline);

// Live layout / pagination controls
$('liveLayoutSelect').onchange = () => {
  liveLayoutSize = Number($('liveLayoutSelect').value) || 2;
  livePage = 0;
  renderLiveGrid();
};
$('btnLivePrevPage').onclick = () => {
  const total = Math.max(1, Math.ceil(devicesCache.length / liveLayoutSize));
  livePage = (livePage - 1 + total) % total;
  renderLiveGrid();
};
$('btnLiveNextPage').onclick = () => {
  const total = Math.max(1, Math.ceil(devicesCache.length / liveLayoutSize));
  livePage = (livePage + 1) % total;
  renderLiveGrid();
};

// ============================================================
// 移动侦测快照（与录像管理一致：日期树 + Windows 多选 + 右键菜单 + 点击图片弹窗播放录像）
// ============================================================
let evTreeData = { total: 0, days: [] };
let evExpandedDates = new Set();
let evFilterDate = '';
let evFilterPeriod = '';
let evAllItems = [];
let evVisibleItems = [];
let evSelectedIds = new Set();
let evAnchorIndex = -1;
let evSortDesc = true;
let evTreeCtxTarget = null;

function updateEvSelectionUI() {
  document.querySelectorAll('.ev-snap-card').forEach((card) => {
    const id = Number(card.dataset.evId);
    card.classList.toggle('selected', evSelectedIds.has(id));
  });
  const count = evSelectedIds.size;
  if ($('evBtnPlay')) $('evBtnPlay').disabled = count === 0;
  if ($('evBtnDownload')) $('evBtnDownload').disabled = count === 0;
  if ($('evDelSelected')) $('evDelSelected').disabled = count === 0;
  const st = $('evFooterStatus');
  if (st) {
    st.textContent = count > 0
      ? `共 ${evVisibleItems.length} 张快照 · 已选择 ${count} 张`
      : `${evVisibleItems.length} 张快照`;
  }
}

function renderEvDateTree() {
  const box = $('evDateTree');
  if (!box) return;
  let html = `
    <div class="rm-tree-row ${!evFilterDate ? 'active' : ''}"
         onclick="selectEvTree('', '')"
         oncontextmenu="handleEvTreeContextMenu('', '', event)">
      <span class="rm-tree-left"><span>所有日期</span></span>
      <span class="rm-tree-count">${evTreeData.total || 0}</span>
    </div>
  `;
  for (const day of (evTreeData.days || [])) {
    const expanded = evExpandedDates.has(day.date);
    const isDateActive = evFilterDate === day.date && !evFilterPeriod;
    html += `
      <div class="rm-tree-row ${isDateActive ? 'active' : ''}"
           onclick="selectEvTree('${day.date}', '')"
           oncontextmenu="handleEvTreeContextMenu('${day.date}', '', event)">
        <span class="rm-tree-left">
          <span class="rm-tree-arrow" onclick="event.stopPropagation(); toggleEvDateExpand('${day.date}')">${expanded ? '▼' : '▶'}</span>
          <span>${day.date}</span>
        </span>
        <span class="rm-tree-count">${day.total}</span>
      </div>
    `;
    if (expanded) {
      html += `
        <div class="rm-tree-row sub ${evFilterDate === day.date && evFilterPeriod === 'am' ? 'active' : ''}"
             onclick="selectEvTree('${day.date}', 'am')"
             oncontextmenu="handleEvTreeContextMenu('${day.date}', 'am', event)">
          <span>00 - 12</span>
          <span class="rm-tree-count">${day.am}</span>
        </div>
        <div class="rm-tree-row sub ${evFilterDate === day.date && evFilterPeriod === 'pm' ? 'active' : ''}"
             onclick="selectEvTree('${day.date}', 'pm')"
             oncontextmenu="handleEvTreeContextMenu('${day.date}', 'pm', event)">
          <span>12 - 24</span>
          <span class="rm-tree-count">${day.pm}</span>
        </div>
      `;
    }
  }
  box.innerHTML = html;
}

window.toggleEvDateExpand = function (dateStr) {
  if (evExpandedDates.has(dateStr)) evExpandedDates.delete(dateStr);
  else evExpandedDates.add(dateStr);
  renderEvDateTree();
};

window.selectEvTree = function (dateStr, period) {
  evFilterDate = dateStr;
  evFilterPeriod = period;
  if (dateStr) evExpandedDates.add(dateStr);
  renderEvDateTree();
  loadEvFiles();
};

function renderEvGrid() {
  const box = $('eventGrid');
  if (!box) return;
  const items = [...evAllItems].sort((a, b) => evSortDesc
    ? (b.created_at || '').localeCompare(a.created_at || '') || (b.id - a.id)
    : (a.created_at || '').localeCompare(b.created_at || '') || (a.id - b.id));
  evVisibleItems = items;

  const visSet = new Set(items.map((e) => e.id));
  [...evSelectedIds].forEach((id) => { if (!visSet.has(id)) evSelectedIds.delete(id); });

  if (!items.length) {
    box.innerHTML = '<div style="grid-column:1/-1;padding:40px;text-align:center;color:#64748b;font-size:13px;">该条件下暂无移动侦测快照</div>';
    updateEvSelectionUI();
    return;
  }

  box.innerHTML = items.map((ev, idx) => {
    const hasRec = Boolean(ev.recording);
    const badge = hasRec
      ? `<span class="ev-snap-badge">▶ ${formatDurationHms(ev.recording.duration)}</span>`
      : '<span class="ev-snap-badge norec">无关联录像</span>';
    return `
      <div class="ev-snap-card ${evSelectedIds.has(ev.id) ? 'selected' : ''}"
           data-ev-id="${ev.id}"
           data-idx="${idx}"
           onclick="handleEvCardClick(${idx}, ${ev.id}, event)"
           ondblclick="playEvRecording(${ev.id})"
           oncontextmenu="handleEvContextMenu(${idx}, ${ev.id}, event)">
        <div class="ev-snap-img-wrap" onclick="handleEvImgClick(${idx}, ${ev.id}, event)" title="${hasRec ? '点击播放对应录像' : '未找到对应录像'}">
          ${ev.snapshot_url ? `<img src="${ev.snapshot_url}" alt="snapshot" loading="lazy" />` : '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#475569;font-size:12px;">无快照图</div>'}
          <div class="ev-snap-play-mask"><div class="ev-snap-play-btn">▶</div></div>
          ${badge}
        </div>
        <div class="ev-snap-body">
          <div class="ev-snap-title">
            <span>${ev.device_name}</span>
            <span style="font-size:11px;color:#94a3b8;font-weight:400;">${ev.type_name || '移动侦测'}</span>
          </div>
          <div class="ev-snap-time">${ev.created_at}</div>
        </div>
      </div>
    `;
  }).join('');
  updateEvSelectionUI();
}

window.handleEvCardClick = function (idx, id, e) {
  hideRmContextMenu();
  if (e.shiftKey && evAnchorIndex >= 0 && evAnchorIndex < evVisibleItems.length) {
    if (!e.ctrlKey && !e.metaKey) evSelectedIds.clear();
    const start = Math.min(evAnchorIndex, idx);
    const end = Math.max(evAnchorIndex, idx);
    for (let i = start; i <= end; i++) evSelectedIds.add(evVisibleItems[i].id);
  } else if (e.ctrlKey || e.metaKey) {
    if (evSelectedIds.has(id)) evSelectedIds.delete(id);
    else evSelectedIds.add(id);
    evAnchorIndex = idx;
  } else {
    evSelectedIds.clear();
    evSelectedIds.add(id);
    evAnchorIndex = idx;
  }
  updateEvSelectionUI();
};

window.handleEvImgClick = function (idx, id, e) {
  if (e.ctrlKey || e.metaKey || e.shiftKey) return; // let card multi-select handle Ctrl/Shift
  e.stopPropagation();
  hideRmContextMenu();
  evSelectedIds.clear();
  evSelectedIds.add(id);
  evAnchorIndex = idx;
  updateEvSelectionUI();
  playEvRecording(id);
};

window.handleEvContextMenu = function (idx, id, e) {
  e.preventDefault();
  e.stopPropagation();
  hideRmContextMenu();
  if (!evSelectedIds.has(id)) {
    evSelectedIds.clear();
    evSelectedIds.add(id);
    evAnchorIndex = idx;
    updateEvSelectionUI();
  }
  const menu = $('evContextMenu');
  if (!menu) return;
  menu.classList.remove('hidden');
  const mw = menu.offsetWidth || 160;
  const mh = menu.offsetHeight || 130;
  menu.style.left = `${Math.max(8, Math.min(e.clientX, window.innerWidth - mw - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(e.clientY, window.innerHeight - mh - 8))}px`;
};

window.handleEvTreeContextMenu = function (dateStr, period, e) {
  e.preventDefault();
  e.stopPropagation();
  hideRmContextMenu();
  const devId = Number($('evDeviceFilter').value || 0);
  const label = !dateStr
    ? '所有日期'
    : (period === 'am' ? `${dateStr} (00 - 12)` : (period === 'pm' ? `${dateStr} (12 - 24)` : dateStr));
  evTreeCtxTarget = !dateStr
    ? { all: true, device_id: devId || undefined, label }
    : { date: dateStr, period, device_id: devId || undefined, label };
  const menu = $('evTreeContextMenu');
  if (!menu) return;
  menu.classList.remove('hidden');
  const mw = menu.offsetWidth || 160;
  const mh = menu.offsetHeight || 60;
  menu.style.left = `${Math.max(8, Math.min(e.clientX, window.innerWidth - mw - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(e.clientY, window.innerHeight - mh - 8))}px`;
};

window.playEvRecording = function (evId) {
  hideRmContextMenu();
  const ev = evAllItems.find((x) => x.id === evId);
  if (!ev) return;
  if (!ev.recording) {
    alert('未找到该快照对应的录像文件（可能已被清理或删除）。');
    return;
  }
  const rec = ev.recording;
  $('rmPlayerTitle').textContent = `${ev.device_name} · ${ev.created_at}`;
  $('rmPlayerInfo').textContent = `关联录像：${rec.started_at} · ${formatDurationHms(rec.duration)} · ${rec.size_text}${rec.locked ? ' · 🔒 已锁定' : ''}`;
  const url = `${rec.file_url}?token=${encodeURIComponent(token)}`;
  $('rmPlayerDownload').href = url;
  const v = $('rmPlayerVideo');
  v.src = url;
  v.onloadedmetadata = () => {
    const off = Number(rec.offset_sec || 0);
    if (off > 2 && v.duration && off < v.duration - 1) {
      v.currentTime = Math.max(0, off - 2);
    }
    v.play().catch(() => {});
  };
  $('rmPlayerModal').classList.remove('hidden');
};

function downloadSelectedSnapshots() {
  const selected = evVisibleItems.filter((e) => evSelectedIds.has(e.id) && e.snapshot_url);
  if (!selected.length) return;
  selected.forEach((ev, i) => {
    setTimeout(() => {
      const a = document.createElement('a');
      a.href = ev.snapshot_url;
      a.download = `${ev.device_name}_${(ev.created_at || '').replace(/[: ]/g, '-')}.jpg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }, i * 200);
  });
}

async function runEvBatchAction(action) {
  hideRmContextMenu();
  const ids = [...evSelectedIds];
  if (!ids.length) return;
  if (action === 'play') {
    playEvRecording(ids[0]);
    return;
  }
  if (action === 'download') {
    downloadSelectedSnapshots();
    return;
  }
  if (action === 'delete') {
    if (!confirm(`确定删除选中的 ${ids.length} 张移动侦测快照吗？（不会删除对应的录像文件）`)) return;
    try {
      await api('/api/v1/events/batch', { method: 'POST', body: JSON.stringify({ action: 'delete', ids }) });
      evSelectedIds.clear();
      evAnchorIndex = -1;
      await loadEvents();
    } catch (e) {
      alert(e.message);
    }
  }
}

async function runEvScopeDelete(scope, label) {
  hideRmContextMenu();
  if (!confirm(`确定删除【${label}】内的全部移动侦测快照吗？（不会删除对应的录像文件）`)) return;
  try {
    await api('/api/v1/events/batch', { method: 'POST', body: JSON.stringify({ action: 'delete', scope }) });
    evSelectedIds.clear();
    evAnchorIndex = -1;
    await loadEvents();
  } catch (e) {
    alert(e.message);
  }
}

async function loadEvFiles() {
  const params = [];
  if (evFilterDate) params.push(`date=${encodeURIComponent(evFilterDate)}`);
  if (evFilterPeriod) params.push(`period=${encodeURIComponent(evFilterPeriod)}`);
  const devId = $('evDeviceFilter') ? $('evDeviceFilter').value : '';
  if (devId) params.push(`device_id=${encodeURIComponent(devId)}`);
  const q = params.length ? `?${params.join('&')}` : '';
  const data = await api(`/api/v1/events${q}`);
  evAllItems = data.list || [];
  evSelectedIds.clear();
  evAnchorIndex = -1;
  renderEvGrid();
}

async function loadEvents() {
  const devId = $('evDeviceFilter') ? $('evDeviceFilter').value : '';
  const q = devId ? `?device_id=${encodeURIComponent(devId)}` : '';
  evTreeData = await api(`/api/v1/events/tree${q}`);
  if (evExpandedDates.size === 0 && evTreeData.days && evTreeData.days.length > 0) {
    evExpandedDates.add(evTreeData.days[0].date);
    if (!evFilterDate) evFilterDate = evTreeData.days[0].date;
  }
  renderEvDateTree();
  await loadEvFiles();
}

function renderTimeSyncStatus(info) {
  const box = $('timeSyncStatus');
  if (!box) return;
  if (!info) {
    box.textContent = '尚未执行同步';
    return;
  }
  const modeLabel = info.trigger === 'manual' ? '手动校时' : '自动校时';
  const detail = (info.results || []).map((r) =>
    r.ok ? `${r.name}: 成功` : `${r.name}: 失败(${r.error || '离线'})`
  ).join(' · ');
  box.innerHTML = `
    <div><strong>最后同步：</strong>${info.synced_at}（${modeLabel}）</div>
    <div><strong>时间来源：</strong>${info.source}</div>
    <div><strong>同步结果：</strong>${info.success}/${info.total} 成功${detail ? `（${detail}）` : ''}</div>
  `;
}

function renderCamFilterCards() {
  const box = $('camFilterGrid');
  if (!box) return;
  if (!devicesCache.length) {
    box.innerHTML = '<div style="color:#64748b;font-size:13px;">暂无摄像机，请先在「摄像机管理」中添加设备。</div>';
    return;
  }
  box.innerHTML = devicesCache.map((d) => {
    const irOn = Boolean(d.ir_glare_filter);
    const thresh = Math.max(180, Math.min(254, Number(d.ir_glare_threshold || 235)));
    const thinOn = Boolean(d.thin_line_filter);
    const isOnvif = d.motion_source === 'onvif';
    return `
      <div class="cam-filter-card" data-fdev="${d.id}">
        <div class="cam-filter-head">
          <div class="cam-filter-name">
            <span class="nvr-cam-dot ${d.status === 'online' ? 'online' : ''}"></span>
            <span>${d.name}</span>
            <span class="badge">${isOnvif ? '摄像机 ONVIF' : 'NAS 算法'}</span>
          </div>
          <span class="cam-filter-saved" id="fSaved_${d.id}">✓ 已生效</span>
        </div>

        <div class="cam-filter-row">
          <div class="cam-filter-label">
            <strong>忽略近距红外过曝反光</strong>
            <span>自动跳过死白高光像素变化（如晾衣架/支架）</span>
          </div>
          <label class="ui-switch">
            <input type="checkbox" ${irOn ? 'checked' : ''} onchange="saveCamFilter(${d.id}, { ir_glare_filter: this.checked })" />
            <span class="ui-switch-track"></span>
          </label>
        </div>

        <div class="cam-thresh-box ${irOn ? '' : 'disabled'}" id="fThreshBox_${d.id}">
          <div class="cam-thresh-top">
            <span>过曝亮度阈值（180 ~ 254，越低过滤越强）</span>
            <strong style="color:#60a5fa;" id="fThreshVal_${d.id}">${thresh}</strong>
          </div>
          <div class="cam-thresh-controls">
            <input type="range" min="180" max="254" value="${thresh}" class="cam-thresh-slider"
                   id="fRange_${d.id}"
                   oninput="syncCamThreshUI(${d.id}, this.value)"
                   onchange="saveCamFilter(${d.id}, { ir_glare_threshold: Number(this.value) })" />
            <input type="number" min="180" max="254" value="${thresh}" class="input cam-thresh-num"
                   id="fNum_${d.id}"
                   onchange="syncCamThreshUI(${d.id}, this.value); saveCamFilter(${d.id}, { ir_glare_threshold: Number(this.value) })" />
          </div>
        </div>

        <div class="cam-filter-row">
          <div class="cam-filter-label">
            <strong>过滤细线条与飞虫晃动</strong>
            <span>要求成片实心目标才触发，滤掉细线、蛛丝与飞虫</span>
          </div>
          <label class="ui-switch">
            <input type="checkbox" ${thinOn ? 'checked' : ''} onchange="saveCamFilter(${d.id}, { thin_line_filter: this.checked })" />
            <span class="ui-switch-track"></span>
          </label>
        </div>

        ${isOnvif ? '<div class="cam-filter-tip">当前为摄像机自带 ONVIF 侦测；如需启用本过滤，请在「摄像机管理 → 编辑 → 侦测与抗干扰」切为「NAS 本机算法」。</div>' : ''}
      </div>
    `;
  }).join('');
}

window.syncCamThreshUI = function (devId, val) {
  const v = Math.max(180, Math.min(254, parseInt(val, 10) || 235));
  const r = $(`fRange_${devId}`);
  const n = $(`fNum_${devId}`);
  const t = $(`fThreshVal_${devId}`);
  if (r) r.value = v;
  if (n) n.value = v;
  if (t) t.textContent = String(v);
};

window.saveCamFilter = async function (devId, patch) {
  if (patch.ir_glare_filter !== undefined) {
    const box = $(`fThreshBox_${devId}`);
    if (box) box.classList.toggle('disabled', !patch.ir_glare_filter);
  }
  try {
    const updated = await api(`/api/v1/devices/${devId}/motion-filter`, {
      method: 'PUT',
      body: JSON.stringify(patch)
    });
    const idx = devicesCache.findIndex((d) => d.id === devId);
    if (idx >= 0) devicesCache[idx] = updated;
    const saved = $(`fSaved_${devId}`);
    if (saved) {
      saved.classList.add('show');
      clearTimeout(saved._t);
      saved._t = setTimeout(() => saved.classList.remove('show'), 1800);
    }
  } catch (e) {
    alert(e.message);
  }
};

async function loadSettings() {
  const [s] = await Promise.all([
    api('/api/v1/settings'),
    loadDevices()
  ]);
  $('setSensitivity').value = s.motion_sensitivity;
  $('setStopDelay').value = s.motion_stop_delay;
  $('setPreRecord').value = s.pre_record_seconds !== undefined ? s.pre_record_seconds : 5;
  $('setQuality').value = s.record_quality;
  $('setKeepDays').value = s.keep_days;
  $('setMaxGb').value = s.max_storage_gb;
  renderCamFilterCards();
  try {
    const syncInfo = await api('/api/v1/system/sync-time');
    renderTimeSyncStatus(syncInfo);
  } catch {}
}

// Event bindings
$('btnLogin').onclick = doLogin;
$('loginPass').onkeydown = (e) => { if (e.key === 'Enter') doLogin(); };
$('btnLogout').onclick = logout;
$('btnRefreshLive').onclick = async () => { await loadDevices(); renderLiveGrid(); };
$('btnAddDevice').onclick = () => window.openDeviceModal(null);
$('btnCancelDev').onclick = () => $('deviceModal').classList.add('hidden');
$('tplImouMain').onclick = () => { $('devRtsp').value = 'rtsp://admin:安全码@192.168.10.34:554/cam/realmonitor?channel=1&subtype=0'; };
$('tplImouSub').onclick = () => { $('devRtsp').value = 'rtsp://admin:安全码@192.168.10.34:554/cam/realmonitor?channel=1&subtype=1'; };

$('btnSaveDev').onclick = async () => {
  const payload = {
    name: $('devName').value.trim(),
    rtsp_url: $('devRtsp').value.trim(),
    record_mode: $('devMode').value,
    schedule_enabled: $('devScheduleEnabled').checked,
    schedule: editSchedule,
    motion_source: $('devMotionSource').value,
    onvif_port: Number($('devOnvifPort').value) || 80,
    motion_roi: editRoi.join(''),
    anti_interference: $('devAntiInterference').checked,
    trigger_on_interference: $('devTriggerOnInterference').checked,
    stream_resolution: $('devStreamRes').value,
    stream_fps: Number($('devStreamFps').value) || 0,
    stream_quality: Number($('devStreamQuality').value) || 3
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
$('evBtnPlay').onclick = () => runEvBatchAction('play');
$('evBtnDownload').onclick = () => runEvBatchAction('download');
$('evBtnDeleteMenu').onclick = (e) => {
  e.stopPropagation();
  const menu = $('evDeleteMenu');
  const isOpen = !menu.classList.contains('hidden');
  hideRmContextMenu();
  if (!isOpen) menu.classList.remove('hidden');
};
$('evDelSelected').onclick = () => runEvBatchAction('delete');
$('evDelCategory').onclick = () => {
  const devId = Number($('evDeviceFilter').value || 0);
  const label = !evFilterDate
    ? '所有日期'
    : (evFilterPeriod === 'am' ? `${evFilterDate} (00 - 12)` : (evFilterPeriod === 'pm' ? `${evFilterDate} (12 - 24)` : evFilterDate));
  const scope = !evFilterDate
    ? { all: true, device_id: devId || undefined }
    : { date: evFilterDate, period: evFilterPeriod, device_id: devId || undefined };
  runEvScopeDelete(scope, label);
};
$('evDelAll').onclick = () => runEvScopeDelete({ all: true }, '所有日期全部快照');
$('evDeviceFilter').onchange = () => loadEvents();
$('evBtnSort').onclick = () => {
  evSortDesc = !evSortDesc;
  $('evBtnSort').textContent = evSortDesc ? '↓ 最新优先' : '↑ 最早优先';
  renderEvGrid();
};
$('evBtnRefresh').onclick = () => loadEvents();
document.querySelectorAll('#evContextMenu .rm-ctx-item').forEach((btn) => {
  btn.onclick = () => runEvBatchAction(btn.dataset.eact);
});
document.querySelectorAll('#evTreeContextMenu .rm-ctx-item').forEach((btn) => {
  btn.onclick = () => {
    if (!evTreeCtxTarget) return;
    const { label, ...scope } = evTreeCtxTarget;
    runEvScopeDelete(scope, label);
  };
});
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
$('btnSyncTimeAll').onclick = async () => {
  const btn = $('btnSyncTimeAll');
  const box = $('timeSyncStatus');
  btn.disabled = true;
  btn.textContent = '正在获取网络时间并同步...';
  if (box) box.textContent = '正在获取网络时间并同步全部摄像机...';
  try {
    const info = await api('/api/v1/system/sync-time', { method: 'POST' });
    renderTimeSyncStatus(info);
  } catch (e) {
    if (box) box.textContent = `同步失败：${e.message}`;
    alert(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '立即同步全部摄像机时间';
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

// ============================================================
// 录像管理界面（日期树 00-12 / 12-24 + Windows Ctrl/Shift 多选 + 右键菜单）
// ============================================================
let rmTreeData = { total: 0, days: [] };
let rmExpandedDates = new Set();
let rmFilterDate = '';   // '' = 所有日期
let rmFilterPeriod = ''; // '' = 全天, 'am' = 00-12, 'pm' = 12-24
let rmAllItems = [];
let rmVisibleItems = [];
let rmSelectedIds = new Set();
let rmAnchorIndex = -1;
let rmSortDesc = true;

function formatDurationHms(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

let rmTreeCtxTarget = null; // { all, date, period, label }

function hideRmContextMenu() {
  const ids = ['rmContextMenu', 'rmTreeContextMenu', 'rmDeleteMenu', 'evContextMenu', 'evTreeContextMenu', 'evDeleteMenu'];
  ids.forEach((id) => {
    const el = $(id);
    if (el) el.classList.add('hidden');
  });
}

function updateRmSelectionUI() {
  document.querySelectorAll('.rm-row').forEach((row) => {
    const id = Number(row.dataset.recId);
    row.classList.toggle('selected', rmSelectedIds.has(id));
  });
  const count = rmSelectedIds.size;
  $('rmBtnPlay').disabled = count === 0;
  $('rmBtnDownload').disabled = count === 0;
  $('rmBtnLock').disabled = count === 0;
  $('rmBtnUnlock').disabled = count === 0;
  if ($('rmDelSelected')) $('rmDelSelected').disabled = count === 0;
  const statusEl = $('rmFooterStatus');
  if (statusEl) {
    statusEl.textContent = count > 0
      ? `共 ${rmVisibleItems.length} 个项目 · 已选择 ${count} 个`
      : `${rmVisibleItems.length} 个项目`;
  }
}

function renderRmDateTree() {
  const box = $('rmDateTree');
  if (!box) return;
  let html = `
    <div class="rm-tree-row ${!rmFilterDate ? 'active' : ''}"
         onclick="selectRmTree('', '')"
         oncontextmenu="handleRmTreeContextMenu('', '', event)">
      <span class="rm-tree-left"><span>所有日期</span></span>
      <span class="rm-tree-count">${rmTreeData.total || 0}</span>
    </div>
  `;
  for (const day of (rmTreeData.days || [])) {
    const expanded = rmExpandedDates.has(day.date);
    const isDateActive = rmFilterDate === day.date && !rmFilterPeriod;
    html += `
      <div class="rm-tree-row ${isDateActive ? 'active' : ''}"
           onclick="selectRmTree('${day.date}', '')"
           oncontextmenu="handleRmTreeContextMenu('${day.date}', '', event)">
        <span class="rm-tree-left">
          <span class="rm-tree-arrow" onclick="event.stopPropagation(); toggleRmDateExpand('${day.date}')">${expanded ? '▼' : '▶'}</span>
          <span>${day.date}</span>
        </span>
        <span class="rm-tree-count">${day.total}</span>
      </div>
    `;
    if (expanded) {
      html += `
        <div class="rm-tree-row sub ${rmFilterDate === day.date && rmFilterPeriod === 'am' ? 'active' : ''}"
             onclick="selectRmTree('${day.date}', 'am')"
             oncontextmenu="handleRmTreeContextMenu('${day.date}', 'am', event)">
          <span>00 - 12</span>
          <span class="rm-tree-count">${day.am}</span>
        </div>
        <div class="rm-tree-row sub ${rmFilterDate === day.date && rmFilterPeriod === 'pm' ? 'active' : ''}"
             onclick="selectRmTree('${day.date}', 'pm')"
             oncontextmenu="handleRmTreeContextMenu('${day.date}', 'pm', event)">
          <span>12 - 24</span>
          <span class="rm-tree-count">${day.pm}</span>
        </div>
      `;
    }
  }
  box.innerHTML = html;
}

window.handleRmTreeContextMenu = function (dateStr, period, e) {
  e.preventDefault();
  e.stopPropagation();
  hideRmContextMenu();
  const label = !dateStr
    ? '所有日期'
    : (period === 'am' ? `${dateStr} (00 - 12)` : (period === 'pm' ? `${dateStr} (12 - 24)` : dateStr));
  rmTreeCtxTarget = !dateStr ? { all: true, label } : { date: dateStr, period, label };

  const menu = $('rmTreeContextMenu');
  if (!menu) return;
  menu.classList.remove('hidden');
  const mw = menu.offsetWidth || 150;
  const mh = menu.offsetHeight || 130;
  const x = Math.min(e.clientX, window.innerWidth - mw - 8);
  const y = Math.min(e.clientY, window.innerHeight - mh - 8);
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${Math.max(8, y)}px`;
};

async function runRmScopeAction(action, scope, label) {
  hideRmContextMenu();
  if (action === 'delete') {
    if (!confirm(`确定删除【${label}】内的全部录像吗？（已锁定的录像将被自动跳过）`)) return;
  }
  try {
    const res = await api('/api/v1/recordings/batch', {
      method: 'POST',
      body: JSON.stringify({ action, scope })
    });
    if (action === 'delete' && res.skipped_locked > 0) {
      alert(`已删除 ${res.affected} 条录像，另有 ${res.skipped_locked} 条已锁定录像受保护未删除。`);
    }
    if (action === 'delete') {
      rmSelectedIds.clear();
      rmAnchorIndex = -1;
    }
    await loadRecordingManager();
    refreshSystemInfo();
  } catch (e) {
    alert(e.message);
  }
}

window.toggleRmDateExpand = function (dateStr) {
  if (rmExpandedDates.has(dateStr)) rmExpandedDates.delete(dateStr);
  else rmExpandedDates.add(dateStr);
  renderRmDateTree();
};

window.selectRmTree = function (dateStr, period) {
  rmFilterDate = dateStr;
  rmFilterPeriod = period;
  if (dateStr) rmExpandedDates.add(dateStr);
  renderRmDateTree();
  loadRmFiles();
};

function renderRmFileList() {
  const box = $('rmFileList');
  if (!box) return;
  const kw = ($('rmSearch') ? $('rmSearch').value : '').trim().toLowerCase();
  let items = rmAllItems.filter((r) => {
    if (!kw) return true;
    return (r.device_name || '').toLowerCase().includes(kw) || (r.started_at || '').includes(kw);
  });
  items.sort((a, b) => rmSortDesc
    ? (b.started_at || '').localeCompare(a.started_at || '') || (b.id - a.id)
    : (a.started_at || '').localeCompare(b.started_at || '') || (a.id - b.id));
  rmVisibleItems = items;

  // Keep only visible IDs in selection
  const visSet = new Set(items.map((r) => r.id));
  [...rmSelectedIds].forEach((id) => { if (!visSet.has(id)) rmSelectedIds.delete(id); });

  if (!items.length) {
    box.innerHTML = '<div style="padding:40px;text-align:center;color:#64748b;font-size:13px;">该条件下暂无录像文件</div>';
    updateRmSelectionUI();
    return;
  }

  box.innerHTML = items.map((r, idx) => {
    const timeText = rmFilterDate ? (r.started_at || '').slice(11) : (r.started_at || '');
    const lockTag = r.locked ? '<span class="rm-lock-tag">🔒 已锁定</span>' : '';
    const typeCls = r.type === 'motion' ? 'motion' : 'auto';
    return `
      <div class="rm-row ${rmSelectedIds.has(r.id) ? 'selected' : ''}"
           data-rec-id="${r.id}"
           data-idx="${idx}"
           onclick="handleRmRowClick(${idx}, ${r.id}, event)"
           ondblclick="playRmRecording(${r.id})"
           oncontextmenu="handleRmContextMenu(${idx}, ${r.id}, event)">
        <div class="rm-row-left">
          <div class="rm-thumb" title="点击播放">
            <span class="rm-thumb-type ${typeCls}"></span>
            <button type="button" class="rm-play-tri" onclick="event.stopPropagation(); playRmRecording(${r.id})" title="播放录像">▶</button>
          </div>
          <div class="rm-meta">
            <div class="rm-cam-title"><span>${r.device_name}</span>${lockTag}</div>
            <div class="rm-time-sub">${timeText}</div>
          </div>
        </div>
        <div class="rm-row-right">
          <div class="rm-dur-size">${formatDurationHms(r.duration)} (${r.size_text})</div>
          <div class="rm-host-sub">[本地主机]</div>
        </div>
      </div>
    `;
  }).join('');
  updateRmSelectionUI();
}

window.handleRmRowClick = function (idx, id, e) {
  hideRmContextMenu();
  if (e.shiftKey && rmAnchorIndex >= 0 && rmAnchorIndex < rmVisibleItems.length) {
    if (!e.ctrlKey && !e.metaKey) rmSelectedIds.clear();
    const start = Math.min(rmAnchorIndex, idx);
    const end = Math.max(rmAnchorIndex, idx);
    for (let i = start; i <= end; i++) {
      rmSelectedIds.add(rmVisibleItems[i].id);
    }
  } else if (e.ctrlKey || e.metaKey) {
    if (rmSelectedIds.has(id)) rmSelectedIds.delete(id);
    else rmSelectedIds.add(id);
    rmAnchorIndex = idx;
  } else {
    rmSelectedIds.clear();
    rmSelectedIds.add(id);
    rmAnchorIndex = idx;
  }
  updateRmSelectionUI();
};

window.handleRmContextMenu = function (idx, id, e) {
  e.preventDefault();
  e.stopPropagation();
  if (!rmSelectedIds.has(id)) {
    rmSelectedIds.clear();
    rmSelectedIds.add(id);
    rmAnchorIndex = idx;
    updateRmSelectionUI();
  }
  const menu = $('rmContextMenu');
  if (!menu) return;
  const playItem = menu.querySelector('[data-act="play"]');
  if (playItem) playItem.disabled = rmSelectedIds.size === 0;
  menu.classList.remove('hidden');
  const mw = menu.offsetWidth || 160;
  const mh = menu.offsetHeight || 190;
  const x = Math.min(e.clientX, window.innerWidth - mw - 8);
  const y = Math.min(e.clientY, window.innerHeight - mh - 8);
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${Math.max(8, y)}px`;
};

window.playRmRecording = function (id) {
  hideRmContextMenu();
  const rec = rmAllItems.find((r) => r.id === id);
  if (!rec) return;
  $('rmPlayerTitle').textContent = `${rec.device_name} · ${rec.started_at}`;
  $('rmPlayerInfo').textContent = `${rec.type === 'motion' ? '移动侦测录像' : '连续录像'} · ${formatDurationHms(rec.duration)} · ${rec.size_text}${rec.locked ? ' · 🔒 已锁定' : ''}`;
  const url = `${rec.file_url}?token=${encodeURIComponent(token)}`;
  $('rmPlayerDownload').href = url;
  const v = $('rmPlayerVideo');
  v.src = url;
  $('rmPlayerModal').classList.remove('hidden');
  v.play().catch(() => {});
};

function closeRmPlayer() {
  const v = $('rmPlayerVideo');
  if (v) {
    try { v.pause(); v.removeAttribute('src'); v.load(); } catch {}
  }
  const m = $('rmPlayerModal');
  if (m) m.classList.add('hidden');
}

function downloadSelectedRecordings() {
  const selected = rmVisibleItems.filter((r) => rmSelectedIds.has(r.id));
  if (!selected.length) return;
  selected.forEach((rec, i) => {
    setTimeout(() => {
      const a = document.createElement('a');
      a.href = `${rec.file_url}?token=${encodeURIComponent(token)}`;
      a.download = `${rec.device_name}_${(rec.started_at || '').replace(/[: ]/g, '-')}.mp4`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }, i * 250);
  });
}

async function runRmBatchAction(action) {
  hideRmContextMenu();
  const ids = [...rmSelectedIds];
  if (!ids.length) return;
  if (action === 'play') {
    playRmRecording(ids[0]);
    return;
  }
  if (action === 'download') {
    downloadSelectedRecordings();
    return;
  }
  if (action === 'delete') {
    if (!confirm(`确定删除选中的 ${ids.length} 条录像吗？（已锁定的录像将被自动跳过）`)) return;
  }
  try {
    const res = await api('/api/v1/recordings/batch', {
      method: 'POST',
      body: JSON.stringify({ action, ids })
    });
    if (action === 'delete' && res.skipped_locked > 0) {
      alert(`已删除 ${res.affected} 条录像，另有 ${res.skipped_locked} 条已锁定录像受保护未删除。`);
    }
    if (action === 'delete') {
      rmSelectedIds.clear();
      rmAnchorIndex = -1;
    }
    await loadRecordingManager();
    refreshSystemInfo();
  } catch (e) {
    alert(e.message);
  }
}

async function loadRmFiles() {
  const params = [];
  if (rmFilterDate) params.push(`date=${encodeURIComponent(rmFilterDate)}`);
  if (rmFilterPeriod) params.push(`period=${encodeURIComponent(rmFilterPeriod)}`);
  const q = params.length ? `?${params.join('&')}` : '';
  rmAllItems = await api(`/api/v1/recordings${q}`);
  rmSelectedIds.clear();
  rmAnchorIndex = -1;
  renderRmFileList();
}

async function loadRecordingManager() {
  rmTreeData = await api('/api/v1/recordings/tree');
  if (rmExpandedDates.size === 0 && rmTreeData.days && rmTreeData.days.length > 0) {
    rmExpandedDates.add(rmTreeData.days[0].date);
    if (!rmFilterDate) rmFilterDate = rmTreeData.days[0].date;
  }
  renderRmDateTree();
  await loadRmFiles();
}

// Recording Manager button & context menu bindings
$('rmBtnPlay').onclick = () => runRmBatchAction('play');
$('rmBtnDownload').onclick = () => runRmBatchAction('download');
$('rmBtnLock').onclick = () => runRmBatchAction('lock');
$('rmBtnUnlock').onclick = () => runRmBatchAction('unlock');
$('rmBtnDeleteMenu').onclick = (e) => {
  e.stopPropagation();
  const menu = $('rmDeleteMenu');
  const isOpen = !menu.classList.contains('hidden');
  hideRmContextMenu();
  if (!isOpen) menu.classList.remove('hidden');
};
$('rmDelSelected').onclick = () => runRmBatchAction('delete');
$('rmDelCategory').onclick = () => {
  const label = !rmFilterDate
    ? '所有日期'
    : (rmFilterPeriod === 'am' ? `${rmFilterDate} (00 - 12)` : (rmFilterPeriod === 'pm' ? `${rmFilterDate} (12 - 24)` : rmFilterDate));
  const scope = !rmFilterDate ? { all: true } : { date: rmFilterDate, period: rmFilterPeriod };
  runRmScopeAction('delete', scope, label);
};
$('rmDelAll').onclick = () => runRmScopeAction('delete', { all: true }, '所有日期全部录像');
document.querySelectorAll('#rmTreeContextMenu .rm-ctx-item').forEach((btn) => {
  btn.onclick = () => {
    if (!rmTreeCtxTarget) return;
    const { label, ...scope } = rmTreeCtxTarget;
    runRmScopeAction(btn.dataset.tact, scope, label);
  };
});
$('rmBtnRefresh').onclick = () => loadRecordingManager();
$('rmBtnSort').onclick = () => {
  rmSortDesc = !rmSortDesc;
  $('rmBtnSort').textContent = rmSortDesc ? '↓ 最新优先' : '↑ 最早优先';
  renderRmFileList();
};
$('rmSearch').oninput = () => renderRmFileList();
$('rmPlayerClose').onclick = closeRmPlayer;
$('rmPlayerModal').onclick = (e) => { if (e.target === $('rmPlayerModal')) closeRmPlayer(); };
document.querySelectorAll('#rmContextMenu .rm-ctx-item').forEach((btn) => {
  btn.onclick = () => runRmBatchAction(btn.dataset.act);
});
window.addEventListener('click', hideRmContextMenu);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    hideRmContextMenu();
    closeRmPlayer();
  }
});

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.onclick = async () => {
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const tab = btn.dataset.tab;
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    $(`tab-${tab}`).classList.remove('hidden');
    hideRmContextMenu();
    if (tab !== 'playback') stopAllPbSlots();
    if (tab !== 'recordings' && tab !== 'events') closeRmPlayer();
    if (tab === 'live') { await loadDevices(); renderLiveGrid(); }
    if (tab === 'playback') { await loadRecordings(); setTimeout(drawWebTimeline, 50); }
    if (tab === 'recordings') await loadRecordingManager();
    if (tab === 'events') await loadEvents();
    if (tab === 'devices') await loadDevices();
    if (tab === 'settings') await loadSettings();
    refreshSystemInfo();
  };
});

loadRememberedCredentials();
if (token) {
  api('/api/v1/auth/me').then((u) => {
    $('currentUser').textContent = u.username;
    $('loginView').classList.add('hidden');
    $('appView').classList.remove('hidden');
    initApp();
  }).catch(() => logout());
}
