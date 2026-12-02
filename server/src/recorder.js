const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const config = require('./config');
const store = require('./store');
const mediamtx = require('./mediamtx');
const { createOnvifMotionWatcher } = require('./onvif-events');

// Per-camera runtime state
const motionDetectors = new Map();   // deviceId -> { proc, onvifWatcher, motionSource, status, statusText, consecutiveHits, ... }
const preRecordBuffers = new Map();  // deviceId -> { proc, dir, stopped, restartTimer }
const continuousWorkers = new Map(); // deviceId -> { proc, currentRecId, stopped, restartTimer }
const activeRecProcs = new Map();    // recId -> { proc, filePath, deviceId, startedAtMs }
const appliedModes = new Map();      // deviceId -> 'motion' | 'continuous' | 'off'

function effectiveRecordMode(device) {
  if (device.schedule_enabled && Array.isArray(device.schedule) && device.schedule.length === 7) {
    const now = new Date();
    const dow = now.getDay(); // 0=周日 .. 6=周六
    const hr = now.getHours();
    const row = String(device.schedule[dow] || '');
    const ch = row[hr] || 'm';
    if (ch === 'c') return 'continuous';
    if (ch === 'o') return 'off';
    return 'motion';
  }
  return device.record_mode || 'motion';
}

function shmBaseDir() {
  return fs.existsSync('/dev/shm')
    ? path.join('/dev/shm', 'fncam_pre')
    : path.join(os.tmpdir(), 'fncam_pre');
}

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

function buildEncodeArgs(device, globalQuality) {
  const res = (device && device.stream_resolution) || 'original';
  const fps = Number((device && device.stream_fps) || 0);
  const qualityLevel = Math.max(1, Math.min(5, Number((device && device.stream_quality) || 3)));
  const needTranscode = globalQuality === 'compress' || (res && res !== 'original') || fps > 0;

  if (!needTranscode) {
    return ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k'];
  }

  const crfMap = { 5: '20', 4: '23', 3: '26', 2: '29', 1: '32' };
  const args = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', crfMap[qualityLevel] || '26', '-pix_fmt', 'yuv420p'];
  if (res === '1920x1080' || res === '1280x720' || res === '640x360') {
    const [w, h] = res.split('x');
    args.push('-vf', `scale=${w}:${h}`);
  }
  if (fps > 0) {
    args.push('-r', String(fps));
  } else if (globalQuality === 'compress') {
    args.push('-r', '15');
  }
  args.push('-c:a', 'aac', '-b:a', '64k');
  return args;
}

/**
 * 内存环形预录缓存（/dev/shm），平时不写 NAS 硬盘，持续生成无缝 2s 切片
 * 使用 temp_file 保证每个可见 .ts 切片都已完整写完，并保留原生 RTP 时间戳避免卡顿跳秒
 */
function startPreRecordBuffer(device) {
  stopPreRecordBuffer(device.id);
  const dir = path.join(shmBaseDir(), `cam_${device.id}`);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  } catch {}

  const state = { proc: null, dir, stopped: false, restartTimer: null };
  preRecordBuffers.set(device.id, state);

  const launch = () => {
    if (state.stopped) return;
    const db = store.getDb();
    const quality = db.settings.record_quality || 'copy';
    const playlist = path.join(dir, 'ring.m3u8');
    const segPattern = path.join(dir, 'pre_%06d.ts');

    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-fflags', '+nobuffer+genpts+discardcorrupt',
      '-flags', 'low_delay',
      '-probesize', '32768',
      '-analyzeduration', '500000',
      '-rtsp_transport', 'tcp',
      '-i', getInputUrl(device),
      '-map', '0:v:0', '-map', '0:a:0?',
      ...buildEncodeArgs(device, quality),
      '-f', 'hls',
      '-hls_time', '2',
      '-hls_list_size', '12',
      '-hls_flags', 'delete_segments+omit_endlist+temp_file',
      '-hls_segment_filename', segPattern,
      playlist
    ];

    const proc = spawn(config.ffmpegPath, args, { stdio: 'ignore' });
    state.proc = proc;
    proc.on('close', () => {
      if (!state.stopped) {
        state.restartTimer = setTimeout(launch, 5000);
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

function stopPreRecordBuffer(deviceId) {
  const state = preRecordBuffers.get(deviceId);
  if (!state) return;
  state.stopped = true;
  if (state.restartTimer) clearTimeout(state.restartTimer);
  safeKill(state.proc);
  preRecordBuffers.delete(deviceId);
  try { fs.rmSync(state.dir, { recursive: true, force: true }); } catch {}
}

function listCompletedRingSegments(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.tmp'))
      .map((f) => {
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          return { name: f, full, mtimeMs: st.mtimeMs, size: st.size };
        } catch {
          return null;
        }
      })
      .filter((f) => f && f.size > 1024)
      .sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function stitchSegmentsToMp4(tsFiles, outputMp4) {
  return new Promise((resolve) => {
    const valid = tsFiles.filter((f) => fs.existsSync(f) && fs.statSync(f).size > 1024);
    if (valid.length === 0) return resolve(false);

    const listPath = outputMp4 + '.concat.txt';
    const content = valid.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
    fs.writeFileSync(listPath, content, 'utf8');

    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-fflags', '+genpts',
      '-f', 'concat', '-safe', '0',
      '-i', listPath,
      '-c', 'copy',
      '-avoid_negative_ts', 'make_zero',
      '-movflags', '+faststart',
      outputMp4
    ];
    const p = spawn(config.ffmpegPath, args, { stdio: 'ignore' });
    p.on('close', (code) => {
      try { fs.unlinkSync(listPath); } catch {}
      resolve(code === 0 && fs.existsSync(outputMp4) && fs.statSync(outputMp4).size > 1024);
    });
    p.on('error', () => {
      try { fs.unlinkSync(listPath); } catch {}
      resolve(false);
    });
  });
}

function startMotionRecording(device) {
  const db = store.getDb();
  const preSec = Math.max(0, Math.min(15, Number(db.settings.pre_record_seconds ?? 5)));
  const dateDir = store.nowStr().slice(0, 10);
  const dir = path.join(config.recordingsDir, `cam_${device.id}`, dateDir);
  fs.mkdirSync(dir, { recursive: true });

  const workDir = path.join(shmBaseDir(), `job_${device.id}_${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  const ringState = preRecordBuffers.get(device.id);
  const triggerMs = Date.now();
  const collectedKeys = new Set();
  const copiedFiles = [];
  let lastSegMtimeMs = 0;
  let seq = 0;

  const copySegment = (seg) => {
    const key = `${seg.name}_${Math.floor(seg.mtimeMs)}`;
    if (collectedKeys.has(key)) return false;
    const dst = path.join(workDir, `seg_${String(seq++).padStart(6, '0')}.ts`);
    try {
      fs.copyFileSync(seg.full, dst);
      collectedKeys.add(key);
      copiedFiles.push(dst);
      if (seg.mtimeMs > lastSegMtimeMs) lastSegMtimeMs = seg.mtimeMs;
      return true;
    } catch {
      return false;
    }
  };

  // 从同一个常驻环形缓存取预录切片（0 断档、不另起第二路 FFmpeg）
  const existing = ringState ? listCompletedRingSegments(ringState.dir) : [];
  let baselineMtimeMs = triggerMs - 2500;
  if (preSec > 0 && existing.length > 0) {
    const maxPreSegments = Math.max(1, Math.ceil(preSec / 2));
    const picked = existing.slice(-maxPreSegments);
    picked.forEach(copySegment);
    baselineMtimeMs = picked[picked.length - 1].mtimeMs;
  } else if (existing.length > 0) {
    baselineMtimeMs = existing[existing.length - 1].mtimeMs;
  }

  const actualPreSec = preSec > 0 ? copiedFiles.length * 2 : 0;
  const effectiveStartMs = triggerMs - actualPreSec * 1000;

  const ts = store.nowStr(new Date(effectiveStartMs)).replace(/[: ]/g, '-');
  const fileName = `motion_${ts}.mp4`;
  const finalMp4Path = path.join(dir, fileName);

  const recId = store.allocId('recordings');
  const rec = {
    id: recId,
    device_id: device.id,
    device_name: device.name,
    name: `${device.name} 移动侦测录像`,
    type: 'motion',
    status: 'recording',
    file_path: finalMp4Path,
    duration: 0,
    size: 0,
    started_at: store.nowStr(new Date(effectiveStartMs)),
    ended_at: ''
  };
  db.recordings.push(rec);
  store.saveDb();

  const collectNewSegments = () => {
    const curRing = preRecordBuffers.get(device.id);
    if (!curRing) return;
    const files = listCompletedRingSegments(curRing.dir);
    for (const seg of files) {
      if (seg.mtimeMs >= baselineMtimeMs) {
        if (copySegment(seg)) {
          baselineMtimeMs = Math.max(baselineMtimeMs, seg.mtimeMs);
        }
      }
    }
  };

  const pollTimer = setInterval(collectNewSegments, 700);
  let finished = false;

  const stopAndFinish = async () => {
    if (finished) return;
    finished = true;
    clearInterval(pollTimer);
    activeRecProcs.delete(recId);
    collectNewSegments();
    await stitchSegmentsToMp4(copiedFiles, finalMp4Path);
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    await finalizeRecording(recId, finalMp4Path, effectiveStartMs, lastSegMtimeMs);
  };

  activeRecProcs.set(recId, {
    proc: null,
    stop: stopAndFinish,
    filePath: finalMp4Path,
    deviceId: device.id,
    startedAtMs: effectiveStartMs
  });

  console.log(`[recorder] 移动侦测开始录像(无缝切片): ${device.name} (含预录 ${actualPreSec}s) -> ${fileName}`);
  return recId;
}

function stopRecordingById(recId) {
  const entry = activeRecProcs.get(recId);
  if (!entry) return;
  if (typeof entry.stop === 'function') {
    entry.stop();
  } else if (entry.proc) {
    safeKill(entry.proc);
  }
}

function probeDurationSec(filePath) {
  return new Promise((resolve) => {
    const ffprobeBin = config.ffmpegPath && config.ffmpegPath.endsWith('ffmpeg')
      ? config.ffmpegPath.replace(/ffmpeg$/, 'ffprobe')
      : 'ffprobe';
    const args = [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath
    ];
    let out = '';
    const p = spawn(ffprobeBin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => safeKill(p), 5000);
    p.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    p.on('close', () => {
      clearTimeout(timer);
      const val = parseFloat(out.trim());
      resolve(Number.isFinite(val) && val > 0.5 ? val : null);
    });
    p.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

async function finalizeRecording(recId, filePath, startMs, exactEndMs = 0) {
  const db = store.getDb();
  const rec = db.recordings.find((r) => r.id === recId);
  if (!rec) return;
  const endMs = exactEndMs > 0 ? exactEndMs : Date.now();
  const exists = fs.existsSync(filePath);
  const size = exists ? fs.statSync(filePath).size : 0;
  if (!exists || size < 1024) {
    try { if (exists) fs.unlinkSync(filePath); } catch {}
    db.recordings = db.recordings.filter((r) => r.id !== recId);
    store.saveDb();
    return;
  }

  // 用 ffprobe 读出 MP4 真实精确时长，结合最后一个切片落盘时间反推真实起点，消除关键帧间隔导致的多路回放时间错位
  const probedSec = await probeDurationSec(filePath);
  const finalDurationSec = probedSec ? Math.max(1, Math.round(probedSec)) : Math.max(1, Math.round((endMs - startMs) / 1000));
  const finalStartMs = probedSec ? Math.round(endMs - probedSec * 1000) : startMs;

  rec.status = 'done';
  rec.size = size;
  rec.duration = finalDurationSec;
  rec.started_at = store.nowStr(new Date(finalStartMs));
  rec.ended_at = store.nowStr(new Date(endMs));
  store.saveDb();
  console.log(`[recorder] 录像完成 #${recId}: ${rec.started_at} ~ ${rec.ended_at} (${rec.duration}s, ${store.formatSize(size)})`);
}

function triggerMotionHit(device, state, detailText) {
  const db = store.getDb();
  const stopDelayMs = Math.max(10, Number(db.settings.motion_stop_delay || 20)) * 1000;
  const now = Date.now();

  state.lastMotionMs = now;
  if (state.stopTimer) {
    clearTimeout(state.stopTimer);
    state.stopTimer = null;
  }

  if (!state.activeRecId || !activeRecProcs.has(state.activeRecId)) {
    state.activeRecId = startMotionRecording(device);
  }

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

  state.stopTimer = setTimeout(() => {
    if (state.activeRecId) {
      stopRecordingById(state.activeRecId);
      state.activeRecId = null;
    }
    state.stopTimer = null;
  }, stopDelayMs);
}

function startMotionDetector(device) {
  stopMotionDetector(device.id);

  // Start lightweight RAM pre-record ring buffer
  startPreRecordBuffer(device);

  const motionSource = device.motion_source === 'onvif' ? 'onvif' : 'nvr';
  const state = {
    motionSource,
    proc: null,
    onvifWatcher: null,
    status: motionSource === 'onvif' ? 'connecting' : 'running',
    statusText: motionSource === 'onvif' ? '正在连接 ONVIF 事件...' : 'NAS 算法侦测中',
    stopped: false,
    prevFrame: null,
    consecutiveHits: 0,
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
  const liveDev = db.devices.find((d) => d.id === device.id) || device;
  const sensitivity = Math.max(1, Math.min(100, Number(db.settings.motion_sensitivity || 12)));
  const ratioThreshold = sensitivity / 1000;

  // 16x9 ROI 掩码（160x90 画面正好对应每格 10x10 像素）
  const roi = typeof liveDev.motion_roi === 'string' && liveDev.motion_roi.length === 144
    ? liveDev.motion_roi
    : null;

  const irGlareFilter = Boolean(liveDev.ir_glare_filter);
  const irGlareThreshold = Math.max(180, Math.min(254, Number(liveDev.ir_glare_threshold || 235)));
  const thinLineFilter = Boolean(liveDev.thin_line_filter);

  const W = 160;
  const H = 90;
  let activePixels = 0;
  let changed = 0;
  const diffMask = thinLineFilter ? new Uint8Array(W * H) : null;

  for (let y = 0; y < H; y++) {
    const cellRow = (y / 10) | 0;
    const rowOffset = y * W;
    for (let x = 0; x < W; x++) {
      if (roi) {
        const cellCol = (x / 10) | 0;
        if (roi[cellRow * 16 + cellCol] !== '1') continue;
      }
      const idx = rowOffset + x;
      const curVal = frame[idx];
      const prevVal = state.prevFrame[idx];
      // 忽略近距红外过曝死白反光区域（如镜头前晾衣架、支架反光）
      if (irGlareFilter && (curVal >= irGlareThreshold || prevVal >= irGlareThreshold)) {
        continue;
      }
      activePixels++;
      const diff = Math.abs(curVal - prevVal);
      if (diff > 24) {
        if (diffMask) diffMask[idx] = 1;
        else changed++;
      }
    }
  }

  // 过滤细线条（衣架/电线/蜘蛛丝）与孤立飞虫：要求 3x3 邻域内至少 5 个变化像素形成实心块
  if (diffMask) {
    for (let y = 1; y < H - 1; y++) {
      const row = y * W;
      for (let x = 1; x < W - 1; x++) {
        const idx = row + x;
        if (!diffMask[idx]) continue;
        const neighbors =
          diffMask[idx - W - 1] + diffMask[idx - W] + diffMask[idx - W + 1] +
          diffMask[idx - 1]     + 1                 + diffMask[idx + 1] +
          diffMask[idx + W - 1] + diffMask[idx + W] + diffMask[idx + W + 1];
        if (neighbors >= 5) changed++;
      }
    }
  }

  state.prevFrame = Buffer.from(frame);

  if (activePixels === 0) return;
  const ratio = changed / activePixels;

  // 抗干扰判断：>55% 区域瞬间突变通常是开灯/夜视红外切换/强车灯闪烁
  const antiInterference = liveDev.anti_interference !== false;
  const triggerOnInterference = Boolean(liveDev.trigger_on_interference);
  if (antiInterference && ratio >= 0.55) {
    if (!triggerOnInterference) {
      state.consecutiveHits = 0;
      return;
    }
  }

  if (ratio >= ratioThreshold) {
    state.consecutiveHits = (state.consecutiveHits || 0) + 1;
    // 抗干扰开启时要求连续 2 帧（2 秒）检测到移动，滤掉飞虫/瞬间闪光
    const minHits = antiInterference ? 2 : 1;
    if (state.consecutiveHits >= minHits) {
      triggerMotionHit(liveDev, state, `检测到画面移动 (${(ratio * 100).toFixed(1)}%)`);
    }
  } else {
    state.consecutiveHits = 0;
  }
}

function stopMotionDetector(deviceId) {
  stopPreRecordBuffer(deviceId);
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
      '-hide_banner', '-loglevel', 'error', '-y',
      '-fflags', '+nobuffer+genpts+discardcorrupt',
      '-flags', 'low_delay',
      '-probesize', '32768',
      '-analyzeduration', '500000',
      '-rtsp_transport', 'tcp',
      '-i', getInputUrl(device),
      '-t', String(segSec),
      '-map', '0:v:0', '-map', '0:a:0?',
      ...buildEncodeArgs(device, quality),
      '-avoid_negative_ts', 'make_zero',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      filePath
    ];

    const proc = spawn(config.ffmpegPath, args, { stdio: 'ignore' });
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

function applyDeviceWorkers(device, forceRestart = true) {
  const mode = effectiveRecordMode(device);
  if (!forceRestart && appliedModes.get(device.id) === mode) {
    return;
  }
  appliedModes.set(device.id, mode);

  stopMotionDetector(device.id);
  stopContinuousRecorder(device.id);

  if (mode === 'motion') {
    startMotionDetector(device);
  } else if (mode === 'continuous') {
    startContinuousRecorder(device);
  }
}

function tickSchedules() {
  const db = store.getDb();
  for (const dev of db.devices) {
    if (dev.schedule_enabled) {
      applyDeviceWorkers(dev, false);
    }
  }
}

function stopAllForDevice(deviceId) {
  appliedModes.delete(deviceId);
  stopMotionDetector(deviceId);
  stopContinuousRecorder(deviceId);
}

function runStorageCleanup() {
  const db = store.getDb();
  const keepDays = Number(db.settings.keep_days || 0);
  const maxBytes = Number(db.settings.max_storage_gb || 0) * 1024 * 1024 * 1024;
  const nowMs = Date.now();
  let removed = 0;

  if (keepDays > 0) {
    const cutoff = nowMs - keepDays * 86400 * 1000;
    const kept = [];
    for (const rec of db.recordings) {
      const t = new Date(rec.started_at.replace(' ', 'T')).getTime();
      if (rec.status !== 'recording' && !rec.locked && t > 0 && t < cutoff) {
        try { if (rec.file_path && fs.existsSync(rec.file_path)) fs.unlinkSync(rec.file_path); } catch {}
        removed++;
      } else {
        kept.push(rec);
      }
    }
    db.recordings = kept;
  }

  if (maxBytes > 0) {
    let total = db.recordings.reduce((sum, r) => sum + (Number(r.size) || 0), 0);
    if (total > maxBytes) {
      const sorted = [...db.recordings].sort((a, b) => a.id - b.id);
      const toDelete = new Set();
      for (const rec of sorted) {
        if (total <= maxBytes) break;
        if (rec.status === 'recording' || rec.locked) continue;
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
  tickSchedules,
  effectiveRecordMode,
  stopAllForDevice,
  captureSnapshot,
  runStorageCleanup,
  getDeviceRuntimeStatus
};
