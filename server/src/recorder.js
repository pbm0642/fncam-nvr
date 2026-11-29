const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('./config');
const store = require('./store');
const mediamtx = require('./mediamtx');
const { createOnvifMotionWatcher } = require('./onvif-events');

// Per-camera runtime state
const motionDetectors = new Map();   // deviceId -> { proc, onvifWatcher, motionSource, status, statusText, ... }
const continuousWorkers = new Map(); // deviceId -> { proc, dir, startedAt, currentRecId }
const activeRecProcs = new Map();    // recId -> { proc, filePath, deviceId, startedAtMs }

function safeKill(proc) {
  if (!proc || proc.killed) return;
  try {
    proc.kill('SIGINT');
    setTimeout(() => {
      if (!proc.killed) {
        try { proc.kill('SIGKILL'); } catch {}
      }
    }, 2500);
  } catch {}
}

function getInputUrl(device) {
  // Always read from MediaMTX local relay to avoid 403 concurrent limits on Imou/Dahua cameras
  return mediamtx.localRtspUrl(device.id);
}

function captureSnapshot(device) {
  return new Promise((resolve) => {
    const fileName = `snap_${device.id}_${Date.now()}.jpg`;
    const filePath = path.join(config.snapshotsDir, fileName);
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-rtsp_transport', 'tcp',
      '-i', getInputUrl(device),
      '-frames:v', '1',
      '-q:v', '5',
      filePath
    ];
    const p = spawn(config.ffmpegPath, args, { stdio: 'ignore' });
    const timer = setTimeout(() => safeKill(p), 8000);
    p.on('close', () => {
      clearTimeout(timer);
      if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
        resolve(`/snapshots/${fileName}`);
      } else {
        resolve('');
      }
    });
    p.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
  });
}

function buildEncodeArgs(quality) {
  if (quality === 'compress') {
    return [
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-r', '15',
      '-b:v', '900k',
      '-maxrate', '1200k',
      '-bufsize', '2400k',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '64k'
    ];
  }
  return ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k'];
}

function startMotionRecording(device) {
  const db = store.getDb();
  const quality = db.settings.record_quality || 'copy';
  const dateDir = store.nowStr().slice(0, 10);
  const dir = path.join(config.recordingsDir, `cam_${device.id}`, dateDir);
  fs.mkdirSync(dir, { recursive: true });

  const startMs = Date.now();
  const ts = store.nowStr(new Date(startMs)).replace(/[: ]/g, '-');
  const fileName = `motion_${ts}.mp4`;
  const filePath = path.join(dir, fileName);

  const recId = store.allocId('recordings');
  const rec = {
    id: recId,
    device_id: device.id,
    device_name: device.name,
    name: `${device.name} 移动侦测录像`,
    type: 'motion',
    status: 'recording',
    file_path: filePath,
    duration: 0,
    size: 0,
    started_at: store.nowStr(new Date(startMs)),
    ended_at: ''
  };
  db.recordings.push(rec);
  store.saveDb();

  const args = [
    '-hide_banner', '-loglevel', 'warning', '-y',
    '-use_wallclock_as_timestamps', '1',
    '-rtsp_transport', 'tcp',
    '-i', getInputUrl(device),
    '-map', '0:v:0', '-map', '0:a:0?',
    ...buildEncodeArgs(quality),
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    filePath
  ];

  const proc = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  activeRecProcs.set(recId, { proc, filePath, deviceId: device.id, startedAtMs: startMs });

  proc.on('close', () => {
    activeRecProcs.delete(recId);
    finalizeRecording(recId, filePath, startMs);
  });
  proc.on('error', (err) => {
    console.error(`[recorder] motion rec error cam_${device.id}:`, err.message);
    activeRecProcs.delete(recId);
    finalizeRecording(recId, filePath, startMs);
  });

  console.log(`[recorder] 移动侦测开始录像: ${device.name} -> ${fileName}`);
  return recId;
}

function stopRecordingById(recId) {
  const entry = activeRecProcs.get(recId);
  if (entry) {
    safeKill(entry.proc);
  }
}

function finalizeRecording(recId, filePath, startMs) {
  const db = store.getDb();
  const rec = db.recordings.find((r) => r.id === recId);
  if (!rec) return;
  const endMs = Date.now();
  const exists = fs.existsSync(filePath);
  const size = exists ? fs.statSync(filePath).size : 0;
  if (!exists || size < 1024) {
    try { if (exists) fs.unlinkSync(filePath); } catch {}
    db.recordings = db.recordings.filter((r) => r.id !== recId);
    store.saveDb();
    return;
  }
  rec.status = 'done';
  rec.size = size;
  rec.duration = Math.max(1, Math.round((endMs - startMs) / 1000));
  rec.ended_at = store.nowStr(new Date(endMs));
  store.saveDb();
  console.log(`[recorder] 录像完成 #${recId}: ${rec.duration}s (${store.formatSize(size)})`);
}

/**
 * 统一触发移动侦测录像与事件记录（供 NAS 本机算法 与 摄像机 ONVIF 事件 共用）
 */
function triggerMotionHit(device, state, detailText) {
  const db = store.getDb();
  const stopDelayMs = Math.max(10, Number(db.settings.motion_stop_delay || 20)) * 1000;
  const now = Date.now();

  state.lastMotionMs = now;
  if (state.stopTimer) {
    clearTimeout(state.stopTimer);
    state.stopTimer = null;
  }

  // Start recording if not already recording
  if (!state.activeRecId || !activeRecProcs.has(state.activeRecId)) {
    state.activeRecId = startMotionRecording(device);
  }

  // Record motion event (at most 1 event every 15s per camera to avoid spam)
  if (now - state.lastEventMs >= 15000) {
    state.lastEventMs = now;
    captureSnapshot(device).then((snapUrl) => {
      const d = store.getDb();
      const evId = store.allocId('events');
      d.events.push({
        id: evId,
        device_id: device.id,
        device_name: device.name,
        type: 'motion',
        type_name: state.motionSource === 'onvif' ? '摄像机移动侦测' : 'NAS 移动侦测',
        title: `${device.name} ${detailText}`,
        snapshot_url: snapUrl,
        created_at: store.nowStr(new Date(now))
      });
      if (d.events.length > 5000) {
        d.events = d.events.slice(-3000);
      }
      store.saveDb();
    });
  }

  // Schedule auto-stop after silence
  state.stopTimer = setTimeout(() => {
    if (state.activeRecId) {
      stopRecordingById(state.activeRecId);
      state.activeRecId = null;
    }
    state.stopTimer = null;
  }, stopDelayMs);
}

/**
 * 移动侦测引擎：支持 'onvif'（摄像机内置 ONVIF 事件）或 'nvr'（NAS 本机 160x90 灰度对比）
 */
function startMotionDetector(device) {
  stopMotionDetector(device.id);

  const motionSource = device.motion_source === 'onvif' ? 'onvif' : 'nvr';
  const state = {
    motionSource,
    proc: null,
    onvifWatcher: null,
    status: motionSource === 'onvif' ? 'connecting' : 'running',
    statusText: motionSource === 'onvif' ? '正在连接 ONVIF 事件...' : 'NAS 算法侦测中',
    stopped: false,
    prevFrame: null,
    activeRecId: null,
    lastMotionMs: 0,
    lastEventMs: 0,
    stopTimer: null,
    restartTimer: null
  };
  motionDetectors.set(device.id, state);

  if (motionSource === 'onvif') {
    const rtspUrl = store.decryptText(device.rtsp_url_enc || '');
    state.onvifWatcher = createOnvifMotionWatcher({
      rtspUrl,
      onvifPort: device.onvif_port || 80,
      onMotion: () => {
        if (!state.stopped) {
          triggerMotionHit(device, state, '摄像机触发移动侦测 (ONVIF)');
        }
      },
      onStatus: (st, detail) => {
        state.status = st;
        state.statusText = detail;
      }
    });
    return;
  }

  const W = 160;
  const H = 90;
  const FRAME_SIZE = W * H;

  const launch = () => {
    if (state.stopped) return;
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-rtsp_transport', 'tcp',
      '-i', getInputUrl(device),
      '-vf', `fps=1,scale=${W}:${H},format=gray`,
      '-f', 'rawvideo',
      'pipe:1'
    ];
    const proc = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    state.proc = proc;
    let buf = Buffer.alloc(0);

    proc.stdout.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= FRAME_SIZE) {
        const frame = buf.subarray(0, FRAME_SIZE);
        buf = buf.subarray(FRAME_SIZE);
        analyzeFrame(device, state, frame);
      }
    });

    proc.on('close', () => {
      state.prevFrame = null;
      if (!state.stopped) {
        state.restartTimer = setTimeout(launch, 6000);
      }
    });
    proc.on('error', () => {
      if (!state.stopped) {
        state.restartTimer = setTimeout(launch, 8000);
      }
    });
  };

  launch();
}

function analyzeFrame(device, state, frame) {
  if (!state.prevFrame) {
    state.prevFrame = Buffer.from(frame);
    return;
  }

  const db = store.getDb();
  const sensitivity = Math.max(1, Math.min(100, Number(db.settings.motion_sensitivity || 12)));
  const ratioThreshold = sensitivity / 1000;

  let changed = 0;
  const len = frame.length;
  for (let i = 0; i < len; i++) {
    const diff = Math.abs(frame[i] - state.prevFrame[i]);
    if (diff > 24) changed++;
  }
  state.prevFrame = Buffer.from(frame);

  const ratio = changed / len;
  if (ratio >= ratioThreshold) {
    triggerMotionHit(device, state, `检测到画面移动 (${(ratio * 100).toFixed(1)}%)`);
  }
}

function stopMotionDetector(deviceId) {
  const state = motionDetectors.get(deviceId);
  if (!state) return;
  state.stopped = true;
  if (state.restartTimer) clearTimeout(state.restartTimer);
  if (state.stopTimer) clearTimeout(state.stopTimer);
  if (state.activeRecId) stopRecordingById(state.activeRecId);
  if (state.onvifWatcher) state.onvifWatcher.stop();
  safeKill(state.proc);
  motionDetectors.delete(deviceId);
}

/**
 * 24小时连续分段录像引擎（每 5 分钟保存一个标准 MP4）
 */
function startContinuousRecorder(device) {
  stopContinuousRecorder(device.id);

  const state = {
    stopped: false,
    proc: null,
    currentRecId: null,
    restartTimer: null
  };
  continuousWorkers.set(device.id, state);

  const runSegment = () => {
    if (state.stopped) return;
    const db = store.getDb();
    const segSec = Math.max(60, Number(db.settings.segment_seconds || 300));
    const quality = db.settings.record_quality || 'copy';
    const dateDir = store.nowStr().slice(0, 10);
    const dir = path.join(config.recordingsDir, `cam_${device.id}`, dateDir);
    fs.mkdirSync(dir, { recursive: true });

    const startMs = Date.now();
    const ts = store.nowStr(new Date(startMs)).replace(/[: ]/g, '-');
    const filePath = path.join(dir, `auto_${ts}.mp4`);
    const recId = store.allocId('recordings');
    state.currentRecId = recId;

    db.recordings.push({
      id: recId,
      device_id: device.id,
      device_name: device.name,
      name: `${device.name} 连续录像`,
      type: 'auto',
      status: 'recording',
      file_path: filePath,
      duration: 0,
      size: 0,
      started_at: store.nowStr(new Date(startMs)),
      ended_at: ''
    });
    store.saveDb();

    const args = [
      '-hide_banner', '-loglevel', 'warning', '-y',
      '-use_wallclock_as_timestamps', '1',
      '-rtsp_transport', 'tcp',
      '-i', getInputUrl(device),
      '-t', String(segSec),
      '-map', '0:v:0', '-map', '0:a:0?',
      ...buildEncodeArgs(quality),
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      filePath
    ];

    const proc = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    state.proc = proc;
    activeRecProcs.set(recId, { proc, filePath, deviceId: device.id, startedAtMs: startMs });

    proc.on('close', () => {
      activeRecProcs.delete(recId);
      finalizeRecording(recId, filePath, startMs);
      if (!state.stopped) {
        state.restartTimer = setTimeout(runSegment, 1500);
      }
    });
    proc.on('error', () => {
      activeRecProcs.delete(recId);
      finalizeRecording(recId, filePath, startMs);
      if (!state.stopped) {
        state.restartTimer = setTimeout(runSegment, 5000);
      }
    });
  };

  runSegment();
}

function stopContinuousRecorder(deviceId) {
  const state = continuousWorkers.get(deviceId);
  if (!state) return;
  state.stopped = true;
  if (state.restartTimer) clearTimeout(state.restartTimer);
  if (state.currentRecId) stopRecordingById(state.currentRecId);
  safeKill(state.proc);
  continuousWorkers.delete(deviceId);
}

function applyDeviceWorkers(device) {
  stopMotionDetector(device.id);
  stopContinuousRecorder(device.id);

  const mode = device.record_mode || 'motion';
  if (mode === 'motion') {
    startMotionDetector(device);
  } else if (mode === 'continuous') {
    startContinuousRecorder(device);
  }
}

function stopAllForDevice(deviceId) {
  stopMotionDetector(deviceId);
  stopContinuousRecorder(deviceId);
}

/**
 * 定时循环清理：同时支持“按保留天数”与“按最大容量 GB”防爆盘
 */
function runStorageCleanup() {
  const db = store.getDb();
  const keepDays = Number(db.settings.keep_days || 0);
  const maxBytes = Number(db.settings.max_storage_gb || 0) * 1024 * 1024 * 1024;
  const nowMs = Date.now();
  let removed = 0;

  // 1. Delete expired recordings by keep_days
  if (keepDays > 0) {
    const cutoff = nowMs - keepDays * 86400 * 1000;
    const kept = [];
    for (const rec of db.recordings) {
      const t = new Date(rec.started_at.replace(' ', 'T')).getTime();
      if (rec.status !== 'recording' && t > 0 && t < cutoff) {
        try { if (rec.file_path && fs.existsSync(rec.file_path)) fs.unlinkSync(rec.file_path); } catch {}
        removed++;
      } else {
        kept.push(rec);
      }
    }
    db.recordings = kept;
  }

  // 2. Delete oldest recordings if total size exceeds max_storage_gb
  if (maxBytes > 0) {
    let total = db.recordings.reduce((sum, r) => sum + (Number(r.size) || 0), 0);
    if (total > maxBytes) {
      const sorted = [...db.recordings].sort((a, b) => a.id - b.id);
      const toDelete = new Set();
      for (const rec of sorted) {
        if (total <= maxBytes) break;
        if (rec.status === 'recording') continue;
        toDelete.add(rec.id);
        total -= (Number(rec.size) || 0);
        try { if (rec.file_path && fs.existsSync(rec.file_path)) fs.unlinkSync(rec.file_path); } catch {}
        removed++;
      }
      db.recordings = db.recordings.filter((r) => !toDelete.has(r.id));
    }
  }

  if (removed > 0) {
    store.saveDb();
    console.log(`[cleanup] 自动清理了 ${removed} 条旧录像`);
  }
}

function getDeviceRuntimeStatus(deviceId) {
  const motion = motionDetectors.get(deviceId);
  const cont = continuousWorkers.get(deviceId);
  const isRecording = Boolean(
    (motion && motion.activeRecId && activeRecProcs.has(motion.activeRecId)) ||
    (cont && cont.currentRecId && activeRecProcs.has(cont.currentRecId))
  );
  return {
    recording: isRecording,
    motion_watching: Boolean(motion && !motion.stopped),
    motion_status: motion ? motion.status : 'idle',
    motion_status_text: motion ? motion.statusText : ''
  };
}

module.exports = {
  applyDeviceWorkers,
  stopAllForDevice,
  captureSnapshot,
  runStorageCleanup,
  getDeviceRuntimeStatus
};
