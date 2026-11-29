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

function parseEpochSec(str) {
  if (!str) return 0;
  const t = new Date(str.replace(' ', 'T')).getTime();
  return Number.isNaN(t) ? 0 : Math.floor(t / 1000);
}

function formatTimeSec(sec) {
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatHmSec(sec) {
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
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
  const prevVal = sel.value;
  sel.innerHTML = '<option value="">全部摄像机</option>' +
    devicesCache.map((d) => `<option value="${d.id}">${d.name}</option>`).join('');
  if (prevVal) sel.value = prevVal;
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
// 仿群晖 4 标签页摄像机编辑器（串流 / 7x24计划 / 抗干扰 / 16x9区域）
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
// 仿群晖 DS cam Web 端交互式时间轴回放（9 档平滑缩放 + 鼠标拖拽）
// ============================================================
const WT_MAJOR_STEPS = [1, 3, 5, 10, 30, 60, 120, 240, 480];
let wtZoomIdx = 4; // 默认 30 分钟
let wtAnimMajorMin = 30;
let wtZoomAnimId = null;

let pbRecordings = [];
let pbEvents = [];
let pbCurrentSec = Math.floor(Date.now() / 1000);
let pbActiveRec = null;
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

function drawWebTimeline() {
  const canvas = $('webTimelineCanvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(rect.width);
  const h = 72;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);

  ctx.fillStyle = '#14171c';
  ctx.fillRect(0, 0, w, h);

  const trackTop = 32;
  const trackBottom = 68;
  ctx.fillStyle = '#2a2e35';
  ctx.fillRect(0, trackTop, w, trackBottom - trackTop);

  // Diagonal hatch pattern
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, trackTop, w, trackBottom - trackTop);
  ctx.clip();
  ctx.strokeStyle = '#383d46';
  ctx.lineWidth = 1.2;
  for (let hx = -h; hx < w + h; hx += 10) {
    ctx.beginPath();
    ctx.moveTo(hx, trackBottom);
    ctx.lineTo(hx + (trackBottom - trackTop), trackTop);
    ctx.stroke();
  }
  ctx.restore();

  const spp = wtSecondsPerPixel(w);
  const cx = w / 2;
  const leftSec = pbCurrentSec - cx * spp;
  const rightSec = pbCurrentSec + cx * spp;

  // Draw recording bars
  for (const rec of pbRecordings) {
    if (rec._endSec < leftSec || rec._startSec > rightSec) continue;
    const sx = Math.max(0, cx + (rec._startSec - pbCurrentSec) / spp);
    const ex = Math.min(w, Math.max(sx + 4, cx + (rec._endSec - pbCurrentSec) / spp));
    ctx.fillStyle = rec.type === 'motion' ? '#38bdf8' : '#2563eb';
    ctx.fillRect(sx, trackTop, ex - sx, trackBottom - trackTop);
  }

  // Draw event markers
  ctx.fillStyle = '#f59e0b';
  for (const ev of pbEvents) {
    if (ev._sec < leftSec || ev._sec > rightSec) continue;
    const ex = cx + (ev._sec - pbCurrentSec) / spp;
    ctx.fillRect(ex - 2, trackTop, 4, 7);
  }

  // Ticks & labels
  const majorMin = WT_MAJOR_STEPS[wtZoomIdx];
  const majorStep = majorMin * 60;
  const subDiv = majorMin === 1 ? 4 : (majorMin === 3 || majorMin === 30 ? 3 : 4);
  const minorStep = Math.max(15, Math.floor(majorStep / subDiv));
  const firstT = Math.floor(leftSec / minorStep) * minorStep;

  ctx.strokeStyle = '#76808c';
  ctx.fillStyle = '#9da6b2';
  ctx.font = '11px -apple-system, sans-serif';
  ctx.textAlign = 'center';

  for (let t = firstT; t <= rightSec + minorStep; t += minorStep) {
    const x = cx + (t - pbCurrentSec) / spp;
    if (x < -30 || x > w + 30) continue;
    const isMajor = (t % majorStep === 0);
    ctx.beginPath();
    ctx.moveTo(x, trackTop - (isMajor ? 9 : 4));
    ctx.lineTo(x, trackTop);
    ctx.stroke();
    if (isMajor) {
      ctx.fillText(formatHmSec(t), x, trackTop - 13);
    }
  }

  // White center needle
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(cx, trackTop - 4);
  ctx.lineTo(cx, trackBottom);
  ctx.stroke();

  ctx.restore();
  $('wtTimeBubble').textContent = formatTimeSec(pbCurrentSec);
}

function seekWebToEpoch(epochSec) {
  pbCurrentSec = epochSec;
  drawWebTimeline();

  const rec = pbRecordings.find((r) => epochSec >= r._startSec && epochSec <= r._endSec)
    || pbRecordings.find((r) => r._startSec >= epochSec && r._startSec - epochSec <= 30);

  const video = $('playbackVideo');
  const dl = $('btnDownloadCurrent');

  if (!rec) {
    pbActiveRec = null;
    video.pause();
    dl.classList.add('hidden');
    $('playbackMeta').textContent = `${formatTimeSec(epochSec)} · 该时段无录像`;
    highlightRecItem(null);
    return;
  }

  const offsetSec = Math.max(0, epochSec - rec._startSec);
  const srcUrl = `${rec.file_url}?token=${encodeURIComponent(token)}`;
  dl.href = srcUrl;
  dl.classList.remove('hidden');
  highlightRecItem(rec.id);

  if (pbActiveRec && pbActiveRec.id === rec.id && video.src) {
    video.currentTime = offsetSec;
    video.playbackRate = wtSpeed;
    video.play().catch(() => {});
  } else {
    pbActiveRec = rec;
    video.src = srcUrl;
    video.onloadedmetadata = () => {
      video.currentTime = Math.min(offsetSec, Math.max(0, (video.duration || offsetSec) - 0.5));
      video.playbackRate = wtSpeed;
      video.play().catch(() => {});
    };
  }
  $('playbackMeta').textContent = `正在回放：${rec.device_name} · ${rec.started_at} (${rec.type === 'motion' ? '移动侦测' : '连续录像'} · ${rec.size_text})`;
}

function highlightRecItem(id) {
  document.querySelectorAll('.rec-item').forEach((el) => {
    el.classList.toggle('active', Number(el.dataset.recId) === id);
  });
}

async function loadRecordings() {
  const date = $('recDate').value;
  const devId = $('recDevice').value;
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

  const latest = pbRecordings[pbRecordings.length - 1];
  if (latest) {
    seekWebToEpoch(latest._startSec);
  }
}

window.jumpRecById = function (id) {
  const rec = pbRecordings.find((r) => r.id === id);
  if (rec) seekWebToEpoch(rec._startSec);
};

// Timeline canvas mouse drag + wheel zoom
const wtCanvas = $('webTimelineCanvas');
wtCanvas.addEventListener('mousedown', (e) => {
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
  seekWebToEpoch(pbCurrentSec);
});
wtCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.deltaY < 0) wtZoomIn();
  else wtZoomOut();
}, { passive: false });

$('playbackVideo').addEventListener('timeupdate', () => {
  const v = $('playbackVideo');
  if (!wtDragging && pbActiveRec && !v.paused) {
    pbCurrentSec = Math.floor(pbActiveRec._startSec + v.currentTime);
    drawWebTimeline();
  }
});
$('playbackVideo').addEventListener('ended', () => {
  if (!pbActiveRec) return;
  const next = pbRecordings.find((r) => r.device_id === pbActiveRec.device_id && r._startSec >= pbActiveRec._endSec - 2 && r.id !== pbActiveRec.id);
  if (next) seekWebToEpoch(next._startSec);
});

$('wtPlayPause').onclick = () => {
  const v = $('playbackVideo');
  if (v.paused) { v.play().catch(() => {}); $('wtPlayPause').textContent = '⏸ 暂停'; }
  else { v.pause(); $('wtPlayPause').textContent = '▶ 播放'; }
};
$('wtSpeed').onclick = () => {
  wtSpeed = wtSpeed === 1.0 ? 2.0 : (wtSpeed === 2.0 ? 4.0 : (wtSpeed === 4.0 ? 0.5 : 1.0));
  $('wtSpeed').textContent = `${wtSpeed}x`;
  $('playbackVideo').playbackRate = wtSpeed;
};
$('wtLatest').onclick = () => {
  if (pbRecordings.length) seekWebToEpoch(pbRecordings[pbRecordings.length - 1]._startSec);
};
$('wtPrevEvent').onclick = () => {
  const prev = [...pbEvents].reverse().find((ev) => ev._sec < pbCurrentSec - 2);
  if (prev) seekWebToEpoch(prev._sec);
  else alert('没有更早的事件了');
};
$('wtNextEvent').onclick = () => {
  const next = pbEvents.find((ev) => ev._sec > pbCurrentSec + 2);
  if (next) seekWebToEpoch(next._sec);
  else alert('没有更晚的事件了');
};
$('wtRewind10').onclick = () => seekWebToEpoch(pbCurrentSec - 10);
$('wtForward10').onclick = () => seekWebToEpoch(pbCurrentSec + 10);
$('wtZoomIn').onclick = wtZoomIn;
$('wtZoomOut').onclick = wtZoomOut;
window.addEventListener('resize', drawWebTimeline);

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
    if (tab === 'playback') { await loadRecordings(); setTimeout(drawWebTimeline, 50); }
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
