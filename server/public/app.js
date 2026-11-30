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
  const prevVal = sel.value;
  sel.innerHTML = '<option value="">全部摄像机</option>' +
    devicesCache.map((d) => `<option value="${d.id}">${d.name}</option>`).join('');
  if (prevVal) sel.value = prevVal;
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
// Web 端多画面同步时间轴回放（不自动播放 + 平滑滑动）
// ============================================================
const WT_MAJOR_STEPS = [1, 3, 5, 10, 30, 60, 120, 240, 480];
let wtZoomIdx = 4; // 默认 30 分钟
let wtAnimMajorMin = 30;
let wtZoomAnimId = null;
let wtSlideAnimId = null;

let pbLayoutSize = 2;
let pbPage = 0;
let pbSlots = []; // { device, video, overlay, currentRec }
let pbRecordings = [];
let pbEvents = [];
let pbCurrentSec = Math.floor(Date.now() / 1000);
let pbIsPlaying = false;
let wtDragging = false;
let wtLastX = 0;
let wtSpeed = 1.0;

function wtZoomLabel(m) {
  return m >= 60 ? `${m / 60} 小时` : `${m} 分钟`;
}

function wtAnimateZoom(targetMin) {
  if (wtZoomAnimId) cancelAnimationFrame(wtZoomAnimId);
  const startVal = wtAnimMajorMin;
  const startTs = performance.now();
  const duration = 260;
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
  const duration = 320;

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
  return (wtAnimMajorMin * 3.2 * 60) / Math.max(1, canvasWidth);
}

function stopAllPbSlots() {
  pbIsPlaying = false;
  pbSlots.forEach((s) => {
    try {
      s.video.pause();
      s.video.removeAttribute('src');
      s.video.load();
    } catch {}
    s.video.classList.add('hidden-video');
    s.overlay.classList.remove('hidden');
    s.currentRec = null;
  });
  if ($('wtPlayPause')) $('wtPlayPause').textContent = '▶ 播放';
}

function rebuildPlaybackGrid() {
  stopAllPbSlots();
  const grid = $('playbackGrid');
  grid.className = `pb-grid grid-${pbLayoutSize}`;
  grid.innerHTML = '';
  pbSlots = [];

  const filterDevId = Number($('recDevice').value || 0);
  const targetDevs = filterDevId
    ? devicesCache.filter((d) => d.id === filterDevId)
    : devicesCache;

  if (!targetDevs.length) {
    $('pbPageLabel').textContent = '1 / 1';
    grid.innerHTML = '<div style="padding:40px;text-align:center;color:#94a3b8;">暂无摄像机</div>';
    return;
  }

  const totalPages = Math.max(1, Math.ceil(targetDevs.length / pbLayoutSize));
  if (pbPage >= totalPages) pbPage = 0;
  $('pbPageLabel').textContent = `${pbPage + 1} / ${totalPages}`;

  const visibleDevs = targetDevs.slice(pbPage * pbLayoutSize, (pbPage + 1) * pbLayoutSize);
const FILM_ICON_SVG = '<svg viewBox="0 0 24 24"><path d="M18,4v1h-2V4H8v1H6V4H4v16h2v-1h2v1h8v-1h2v1h2V4h-2zM8,17H6v-2h2v2zM8,13H6v-2h2v2zM8,9H6V7h2v2zM14,17h-4v-4h4v4zM14,11h-4V7h4v4zM18,17h-2v-2h2v2zM18,13h-2v-2h2v2zM18,9h-2V7h2v2z"/></svg>';

  visibleDevs.forEach((dev) => {
    const cell = document.createElement('div');
    cell.className = 'pb-cell';
    cell.innerHTML = `
      <div class="pb-cell-head">
        <span>${dev.name}</span>
        <span class="pb-cell-status" style="color:#94a3b8;">待命</span>
      </div>
      <div class="pb-cell-stage">
        <video class="hidden-video" playsinline></video>
        <div class="pb-empty-overlay">${FILM_ICON_SVG}<span class="pb-empty-text">拖动时间轴或点击录像开始回放</span></div>
      </div>
    `;
    grid.appendChild(cell);

    const video = cell.querySelector('video');
    const overlay = cell.querySelector('.pb-empty-overlay');
    const overlayText = cell.querySelector('.pb-empty-text');
    const statusEl = cell.querySelector('.pb-cell-status');
    const slot = { device: dev, video, overlay, overlayText, statusEl, currentRec: null };

    video.addEventListener('timeupdate', () => {
      if (!wtDragging && pbIsPlaying && slot.currentRec && !video.paused) {
        // Drive timeline from the first actively playing slot
        const primary = pbSlots.find((s) => s.currentRec && !s.video.paused);
        if (primary === slot) {
          pbCurrentSec = Math.floor(slot.currentRec._startSec + video.currentTime);
          drawWebTimeline();
        }
      }
    });

    video.addEventListener('ended', () => {
      if (!slot.currentRec) return;
      const next = pbRecordings.find(
        (r) => r.device_id === dev.id && r._startSec >= slot.currentRec._endSec - 2 && r.id !== slot.currentRec.id
      );
      if (next) {
        seekSinglePbSlot(slot, next._startSec, true);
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
  const rec = pbRecordings.find(
    (r) => r.device_id === slot.device.id && epochSec >= r._startSec && epochSec <= r._endSec
  ) || pbRecordings.find(
    (r) => r.device_id === slot.device.id && r._startSec >= epochSec && r._startSec - epochSec <= 30
  );

  if (!rec) {
    setSlotNoRecording(slot, '该时段无录像');
    return null;
  }

  const offsetSec = Math.max(0, epochSec - rec._startSec);
  const srcUrl = `${rec.file_url}?token=${encodeURIComponent(token)}`;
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
    highlightRecItem(firstRec.id);
    $('playbackMeta').textContent = `同步回放中 · ${formatTimeSec(epochSec)} (${firstRec.device_name})`;
  } else {
    dl.classList.add('hidden');
    highlightRecItem(null);
    $('playbackMeta').textContent = `${formatTimeSec(epochSec)} · 当前所有画面在该时段均无录像`;
  }
  drawWebTimeline();
}

function visiblePbRecordings() {
  const ids = new Set(pbSlots.map((s) => s.device.id));
  if (!ids.size) return pbRecordings;
  return pbRecordings.filter((r) => ids.has(r.device_id));
}

function visiblePbEvents() {
  const ids = new Set(pbSlots.map((s) => s.device.id));
  if (!ids.size) return pbEvents;
  return pbEvents.filter((e) => ids.has(e.device_id));
}

function drawWebTimeline() {
  const canvas = $('webTimelineCanvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(rect.width);
  const h = 74;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);

  ctx.fillStyle = '#111316';
  ctx.fillRect(0, 0, w, h);

  const trackTop = 32;
  const trackBottom = 70;
  const trackH = trackBottom - trackTop;
  ctx.fillStyle = '#2b2f36';
  ctx.fillRect(0, trackTop, w, trackH);

  const spp = wtSecondsPerPixel(w);
  const cx = w / 2;
  const nowSec = Math.floor(Date.now() / 1000);
  const leftSec = pbCurrentSec - cx * spp;
  const rightSec = pbCurrentSec + cx * spp;

  // Fine 45-degree diagonal hatch + future dark area + crisp sky-blue recording blocks
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, trackTop, w, trackH);
  ctx.clip();

  ctx.strokeStyle = '#393e47';
  ctx.lineWidth = 1.2;
  for (let hx = -trackH; hx < w + trackH; hx += 7) {
    ctx.beginPath();
    ctx.moveTo(hx, trackBottom);
    ctx.lineTo(hx + trackH, trackTop);
    ctx.stroke();
  }

  const nowX = cx + (nowSec - pbCurrentSec) / spp;
  if (nowX < w) {
    ctx.fillStyle = '#21242a';
    ctx.fillRect(Math.max(0, nowX), trackTop, w - Math.max(0, nowX), trackH);
  }

  for (const rec of visiblePbRecordings()) {
    if (rec._endSec < leftSec - 60 || rec._startSec > rightSec + 60) continue;
    const rawSx = cx + (rec._startSec - pbCurrentSec) / spp;
    const rawEx = cx + (rec._endSec - pbCurrentSec) / spp;
    const barW = Math.max(6, rawEx - rawSx);
    const sx = Math.max(0, rawSx);
    const ex = Math.min(w, rawSx + barW);
    if (ex <= 0 || sx >= w) continue;
    ctx.fillStyle = rec.type === 'motion' ? '#38b6ff' : '#2563eb';
    ctx.fillRect(sx, trackTop, ex - sx, trackH);
  }
  ctx.restore();

  // Track top/bottom borders
  ctx.strokeStyle = '#1c1f25';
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

  ctx.strokeStyle = '#6e7681';
  ctx.fillStyle = '#8c95a0';
  ctx.font = '11.5px -apple-system, sans-serif';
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
      ctx.fillText(formatHmSec(t), x, trackTop - 10);
    }
  }

  // Flush white center needle with subtle shadow
  ctx.strokeStyle = 'rgba(0,0,0,0.45)';
  ctx.lineWidth = 4.5;
  ctx.beginPath();
  ctx.moveTo(cx, trackTop);
  ctx.lineTo(cx, trackBottom);
  ctx.stroke();

  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(cx, trackTop);
  ctx.lineTo(cx, trackBottom);
  ctx.stroke();

  ctx.restore();
  $('wtTimeBubble').textContent = formatTimeSec(pbCurrentSec);
}

function highlightRecItem(id) {
  document.querySelectorAll('.rec-item').forEach((el) => {
    el.classList.toggle('active', Number(el.dataset.recId) === id);
  });
}

async function loadRecordings() {
  const date = $('recDate').value;
  const devId = $('recDevice').value;
  rebuildPlaybackGrid();

  const [recs, evData] = await Promise.all([
    api(`/api/v1/recordings?date=${encodeURIComponent(date)}&device_id=${devId}`),
    api(`/api/v1/events?date=${encodeURIComponent(date)}&device_id=${devId}`)
  ]);

  pbRecordings = recs.map((r) => {
    const s = parseEpochSec(r.started_at);
    const e = Math.max(s + (r.duration || 1), parseEpochSec(r.ended_at));
    return Object.assign({}, r, { _startSec: s, _endSec: e });
  }).sort((a, b) => a._startSec - b._startSec);

  pbEvents = (evData.list || []).map((ev) => Object.assign({}, ev, { _sec: parseEpochSec(ev.created_at) }))
    .sort((a, b) => a._sec - b._sec);

  const box = $('recList');
  if (!pbRecordings.length) {
    box.innerHTML = '<div style="padding:16px;color:#94a3b8">该日期暂无录像</div>';
    drawWebTimeline();
    return;
  }

  box.innerHTML = [...pbRecordings].reverse().map((r) => `
    <div class="rec-item" data-rec-id="${r.id}" onclick="jumpRecById(${r.id})">
      <div>
        <div><strong>${r.device_name}</strong> · ${r.started_at.slice(11)}</div>
        <div style="font-size:12px;color:#94a3b8">${r.type === 'motion' ? '移动侦测' : '连续录像'} · ${r.duration}秒 · ${r.size_text}</div>
      </div>
      <a class="btn small" href="${r.file_url}?token=${encodeURIComponent(token)}" download onclick="event.stopPropagation()">下载</a>
    </div>
  `).join('');

  // 进入回放界面默认不自动播放：只将时间轴指针停在最新录像处待命
  const latest = pbRecordings[pbRecordings.length - 1];
  if (latest) {
    pbCurrentSec = latest._startSec;
  }
  $('btnDownloadCurrent').classList.add('hidden');
  $('playbackMeta').textContent = `已加载 ${pbRecordings.length} 条录像，拖动时间轴或点击右侧录像开始播放`;
  drawWebTimeline();
}

window.jumpRecById = function (id) {
  const rec = pbRecordings.find((r) => r.id === id);
  if (rec) wtAnimateToEpoch(rec._startSec, true);
};

// Timeline canvas mouse drag + wheel zoom
const wtCanvas = $('webTimelineCanvas');
wtCanvas.addEventListener('mousedown', (e) => {
  if (wtSlideAnimId) cancelAnimationFrame(wtSlideAnimId);
  wtDragging = true;
  wtLastX = e.clientX;
});
window.addEventListener('mousemove', (e) => {
  if (!wtDragging) return;
  const dx = e.clientX - wtLastX;
  wtLastX = e.clientX;
  const spp = wtSecondsPerPixel(wtCanvas.getBoundingClientRect().width);
  pbCurrentSec = Math.round(pbCurrentSec - dx * spp);
  drawWebTimeline();
});
window.addEventListener('mouseup', () => {
  if (!wtDragging) return;
  wtDragging = false;
  seekAllPbSlotsToEpoch(pbCurrentSec, true);
});
wtCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.deltaY < 0) wtZoomIn();
  else wtZoomOut();
}, { passive: false });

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
$('wtSpeedSelect').onchange = () => {
  wtSpeed = Number($('wtSpeedSelect').value) || 1.0;
  pbSlots.forEach((s) => { s.video.playbackRate = wtSpeed; });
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

// Live & Playback layout / pagination controls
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

$('pbLayoutSelect').onchange = () => {
  pbLayoutSize = Number($('pbLayoutSelect').value) || 2;
  pbPage = 0;
  rebuildPlaybackGrid();
  drawWebTimeline();
};
$('btnPbPrevPage').onclick = () => {
  const filterDevId = Number($('recDevice').value || 0);
  const cnt = filterDevId ? 1 : devicesCache.length;
  const total = Math.max(1, Math.ceil(cnt / pbLayoutSize));
  pbPage = (pbPage - 1 + total) % total;
  rebuildPlaybackGrid();
  drawWebTimeline();
};
$('btnPbNextPage').onclick = () => {
  const filterDevId = Number($('recDevice').value || 0);
  const cnt = filterDevId ? 1 : devicesCache.length;
  const total = Math.max(1, Math.ceil(cnt / pbLayoutSize));
  pbPage = (pbPage + 1) % total;
  rebuildPlaybackGrid();
  drawWebTimeline();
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

function renderTimeSyncStatus(info) {
  const box = $('timeSyncStatus');
  if (!box) return;
  if (!info) {
    box.textContent = '尚未执行同步';
    return;
  }
  const triggerMap = { startup: '启动自动校时', auto: '6小时定时校时', manual: '手动校时' };
  const detail = (info.results || []).map((r) =>
    r.ok ? `${r.name}: 成功` : `${r.name}: 失败(${r.error || '离线'})`
  ).join(' · ');
  box.innerHTML = `
    <div><strong>最近同步：</strong>${info.synced_at}（${triggerMap[info.trigger] || info.trigger}）</div>
    <div><strong>时间来源：</strong>${info.source}</div>
    <div><strong>同步结果：</strong>${info.success}/${info.total} 成功${detail ? `（${detail}）` : ''}</div>
  `;
}

async function loadSettings() {
  const s = await api('/api/v1/settings');
  $('setSensitivity').value = s.motion_sensitivity;
  $('setStopDelay').value = s.motion_stop_delay;
  $('setPreRecord').value = s.pre_record_seconds !== undefined ? s.pre_record_seconds : 5;
  $('setQuality').value = s.record_quality;
  $('setKeepDays').value = s.keep_days;
  $('setMaxGb').value = s.max_storage_gb;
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
$('btnSyncTimeAll').onclick = async () => {
  const btn = $('btnSyncTimeAll');
  btn.disabled = true;
  btn.textContent = '正在获取网络时间并同步...';
  try {
    const info = await api('/api/v1/system/sync-time', { method: 'POST' });
    renderTimeSyncStatus(info);
  } catch (e) {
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

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.onclick = async () => {
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const tab = btn.dataset.tab;
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    $(`tab-${tab}`).classList.remove('hidden');
    if (tab !== 'playback') stopAllPbSlots();
    if (tab === 'live') { await loadDevices(); renderLiveGrid(); }
    if (tab === 'playback') { await loadRecordings(); setTimeout(drawWebTimeline, 50); }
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
