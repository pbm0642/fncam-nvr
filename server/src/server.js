const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const config = require('./config');
const store = require('./store');
const mediamtx = require('./mediamtx');
const recorder = require('./recorder');
const onvifEvents = require('./onvif-events');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4'
};

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
}

function sendJson(res, statusCode, payload) {
  setCors(res);
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function ok(res, data = null, message = 'ok') {
  sendJson(res, 200, { code: 0, message, data });
}

function fail(res, message, status = 400, code = status) {
  sendJson(res, status, { code, message, data: null });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

function extractToken(req, urlObj) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return urlObj.searchParams.get('token') || '';
}

function requireAuth(req, res, urlObj) {
  const token = extractToken(req, urlObj);
  const user = store.verifyToken(token);
  if (!user) {
    fail(res, '未登录或登录已过期', 401, 401);
    return null;
  }
  return user;
}

function presentDevice(dev, pathStatus = null) {
  const rt = recorder.getDeviceRuntimeStatus(dev.id);
  const rtspUrl = store.decryptText(dev.rtsp_url_enc || '');
  let host = dev.host || '';
  if (!host && rtspUrl) {
    const m = rtspUrl.match(/@([^/:]+)/) || rtspUrl.match(/rtsp:\/\/([^/:]+)/i);
    if (m) host = m[1];
  }
  const defaultSchedule = Array(7).fill('m'.repeat(24));
  const defaultRoi = '1'.repeat(144);
  return {
    id: dev.id,
    name: dev.name,
    protocol: dev.protocol || 'rtsp',
    host,
    rtsp_url: rtspUrl,
    record_mode: dev.record_mode || 'motion',
    effective_mode: recorder.effectiveRecordMode(dev),
    schedule_enabled: Boolean(dev.schedule_enabled),
    schedule: Array.isArray(dev.schedule) && dev.schedule.length === 7 ? dev.schedule : defaultSchedule,
    motion_source: dev.motion_source || 'nvr',
    onvif_port: dev.onvif_port || 80,
    motion_roi: typeof dev.motion_roi === 'string' && dev.motion_roi.length === 144 ? dev.motion_roi : defaultRoi,
    anti_interference: dev.anti_interference !== false,
    trigger_on_interference: Boolean(dev.trigger_on_interference),
    ir_glare_filter: Boolean(dev.ir_glare_filter),
    ir_glare_threshold: Math.max(180, Math.min(254, Number(dev.ir_glare_threshold || 235))),
    thin_line_filter: Boolean(dev.thin_line_filter),
    stream_resolution: dev.stream_resolution || 'original',
    stream_fps: Number(dev.stream_fps || 0),
    stream_quality: Math.max(1, Math.min(5, Number(dev.stream_quality || 3))),
    status: pathStatus ? (pathStatus.ready ? 'online' : 'offline') : (dev.status || 'online'),
    recording: rt.recording,
    motion_watching: rt.motion_watching,
    motion_status: rt.motion_status,
    motion_status_text: rt.motion_status_text,
    hls_path: mediamtx.publicHlsPath(dev.id),
    created_at: dev.created_at
  };
}

function presentRecording(rec) {
  return {
    id: rec.id,
    device_id: rec.device_id,
    device_name: rec.device_name,
    name: rec.name,
    type: rec.type,
    status: rec.status,
    duration: rec.duration || 0,
    size: rec.size || 0,
    size_text: store.formatSize(rec.size || 0),
    started_at: rec.started_at,
    started_at_ms: Number(rec.started_at_ms || 0),
    ended_at: rec.ended_at || rec.started_at,
    ended_at_ms: Number(rec.ended_at_ms || 0),
    locked: Boolean(rec.locked),
    file_url: `/api/v1/recordings/${rec.id}/file`,
    play_url: `/api/v1/recordings/${rec.id}/play`
  };
}

function proxyToMediaMtxHls(req, res, subPath) {
  setCors(res);
  const targetUrl = new URL(config.mediamtxHls + subPath);
  const proxyReq = http.request(
    {
      hostname: targetUrl.hostname,
      port: targetUrl.port || 8888,
      path: targetUrl.pathname + targetUrl.search,
      method: req.method,
      headers: { host: targetUrl.host }
    },
    (proxyRes) => {
      const headers = Object.assign({}, proxyRes.headers);
      headers['access-control-allow-origin'] = '*';
      headers['cache-control'] = 'no-cache';
      res.writeHead(proxyRes.statusCode || 502, headers);
      proxyRes.pipe(res);
    }
  );
  proxyReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('HLS 流媒体网关未就绪');
    }
  });
  proxyReq.end();
}

function streamMp4WithRange(req, res, filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404);
    return res.end('File not found');
  }
  const stat = fs.statSync(filePath);
  const total = stat.size;
  setCors(res);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'video/mp4');

  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : total - 1;
    if (Number.isNaN(start) || start >= total || end >= total || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'Content-Length': total });
    fs.createReadStream(filePath).pipe(res);
  }
}

function serveStaticFile(res, filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ['.html', '.js', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=3600'
  });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

async function handleRequest(req, res) {
  if (req.method === 'OPTIONS') {
    setCors(res);
    res.writeHead(204);
    return res.end();
  }

  const urlObj = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = urlObj.pathname;
  const method = req.method.toUpperCase();

  // 1. Reverse proxy MediaMTX HLS under /hls/*
  if (pathname.startsWith('/hls/')) {
    return proxyToMediaMtxHls(req, res, pathname.slice(4) + urlObj.search);
  }

  // 2. Serve event snapshots
  if (pathname.startsWith('/snapshots/')) {
    const safeName = path.basename(pathname);
    const filePath = path.join(config.snapshotsDir, safeName);
    if (!serveStaticFile(res, filePath)) {
      res.writeHead(404);
      res.end('Not found');
    }
    return;
  }

  // 3. API Routes
  if (pathname.startsWith('/api/v1/')) {
    try {
      // Public routes
      if (pathname === '/api/v1/system/health' && method === 'GET') {
        return ok(res, { status: 'ok', version: '1.0.0' });
      }

      if (pathname === '/api/v1/auth/login' && method === 'POST') {
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        const db = store.getDb();
        const user = db.users.find((u) => u.username === username);
        if (!user || !store.verifyPassword(password, user.password)) {
          return fail(res, '账号或密码错误', 401, 401);
        }
        user.last_login = store.nowStr();
        store.saveDb();
        return ok(res, {
          token: store.signToken(user),
          user: {
            id: user.id,
            username: user.username,
            nickname: user.nickname,
            role: user.role
          }
        });
      }

      // Authenticated routes
      const authUser = requireAuth(req, res, urlObj);
      if (!authUser) return;

      if (pathname === '/api/v1/auth/me' && method === 'GET') {
        return ok(res, authUser);
      }

      if (pathname === '/api/v1/auth/password' && method === 'POST') {
        const body = await readJsonBody(req);
        const oldPwd = String(body.old_password || '');
        const newPwd = String(body.new_password || '');
        if (newPwd.length < 6) return fail(res, '新密码至少 6 位', 422);
        const db = store.getDb();
        const user = db.users.find((u) => u.id === authUser.uid);
        if (!user || !store.verifyPassword(oldPwd, user.password)) {
          return fail(res, '原密码不正确', 422);
        }
        user.password = store.hashPassword(newPwd);
        store.saveDb();
        return ok(res, null, '密码修改成功');
      }

      // Devices list & create
      if (pathname === '/api/v1/devices' && method === 'GET') {
        const db = store.getDb();
        const list = await Promise.all(
          db.devices.map(async (d) => {
            const st = await mediamtx.getPathStatus(d.id);
            return presentDevice(d, st);
          })
        );
        return ok(res, list);
      }

      if (pathname === '/api/v1/devices' && method === 'POST') {
        const body = await readJsonBody(req);
        const name = String(body.name || '').trim();
        const rtspUrl = String(body.rtsp_url || '').trim();
        const recordMode = ['motion', 'continuous', 'off'].includes(body.record_mode)
          ? body.record_mode
          : 'motion';
        const motionSource = body.motion_source === 'onvif' ? 'onvif' : 'nvr';
        const onvifPort = Math.max(1, Math.min(65535, parseInt(body.onvif_port || '80', 10) || 80));
        if (!name || !rtspUrl) return fail(res, '请填写摄像机名称和 RTSP 地址', 422);

        const db = store.getDb();
        const dev = {
          id: store.allocId('devices'),
          name,
          protocol: 'rtsp',
          rtsp_url_enc: store.encryptText(rtspUrl),
          record_mode: recordMode,
          schedule_enabled: Boolean(body.schedule_enabled),
          schedule: Array.isArray(body.schedule) && body.schedule.length === 7
            ? body.schedule.map((r) => String(r).padEnd(24, 'm').slice(0, 24))
            : Array(7).fill('m'.repeat(24)),
          motion_source: motionSource,
          onvif_port: onvifPort,
          motion_roi: typeof body.motion_roi === 'string' && body.motion_roi.length === 144
            ? body.motion_roi
            : '1'.repeat(144),
          anti_interference: body.anti_interference !== false,
          trigger_on_interference: Boolean(body.trigger_on_interference),
          stream_resolution: ['original', '1920x1080', '1280x720', '640x360'].includes(body.stream_resolution)
            ? body.stream_resolution
            : 'original',
          stream_fps: Math.max(0, Math.min(30, parseInt(body.stream_fps || '0', 10) || 0)),
          stream_quality: Math.max(1, Math.min(5, parseInt(body.stream_quality || '3', 10) || 3)),
          status: 'online',
          created_at: store.nowStr()
        };
        db.devices.push(dev);
        store.saveDb();

        await mediamtx.syncDevice(dev, rtspUrl);
        recorder.applyDeviceWorkers(dev);
        return ok(res, presentDevice(dev), '摄像机添加成功');
      }

      // Device by ID
      const devMatch = pathname.match(/^\/api\/v1\/devices\/(\d+)$/);
      if (devMatch) {
        const id = parseInt(devMatch[1], 10);
        const db = store.getDb();
        const dev = db.devices.find((d) => d.id === id);
        if (!dev) return fail(res, '设备不存在', 404);

        if (method === 'GET') {
          const st = await mediamtx.getPathStatus(id);
          return ok(res, presentDevice(dev, st));
        }

        if (method === 'PUT') {
          const body = await readJsonBody(req);
          if (body.name) dev.name = String(body.name).trim();
          if (body.rtsp_url) dev.rtsp_url_enc = store.encryptText(String(body.rtsp_url).trim());
          if (['motion', 'continuous', 'off'].includes(body.record_mode)) {
            dev.record_mode = body.record_mode;
          }
          if (['nvr', 'onvif'].includes(body.motion_source)) {
            dev.motion_source = body.motion_source;
          }
          if (body.onvif_port !== undefined) {
            dev.onvif_port = Math.max(1, Math.min(65535, parseInt(body.onvif_port, 10) || 80));
          }
          if (body.schedule_enabled !== undefined) {
            dev.schedule_enabled = Boolean(body.schedule_enabled);
          }
          if (Array.isArray(body.schedule) && body.schedule.length === 7) {
            dev.schedule = body.schedule.map((r) => String(r).padEnd(24, 'm').slice(0, 24));
          }
          if (typeof body.motion_roi === 'string' && body.motion_roi.length === 144) {
            dev.motion_roi = body.motion_roi;
          }
          if (body.anti_interference !== undefined) {
            dev.anti_interference = Boolean(body.anti_interference);
          }
          if (body.trigger_on_interference !== undefined) {
            dev.trigger_on_interference = Boolean(body.trigger_on_interference);
          }
          if (body.ir_glare_filter !== undefined) {
            dev.ir_glare_filter = Boolean(body.ir_glare_filter);
          }
          if (body.ir_glare_threshold !== undefined) {
            dev.ir_glare_threshold = Math.max(180, Math.min(254, parseInt(body.ir_glare_threshold, 10) || 235));
          }
          if (body.thin_line_filter !== undefined) {
            dev.thin_line_filter = Boolean(body.thin_line_filter);
          }
          if (['original', '1920x1080', '1280x720', '640x360'].includes(body.stream_resolution)) {
            dev.stream_resolution = body.stream_resolution;
          }
          if (body.stream_fps !== undefined) {
            dev.stream_fps = Math.max(0, Math.min(30, parseInt(body.stream_fps, 10) || 0));
          }
          if (body.stream_quality !== undefined) {
            dev.stream_quality = Math.max(1, Math.min(5, parseInt(body.stream_quality, 10) || 3));
          }
          store.saveDb();

          const rtspUrl = store.decryptText(dev.rtsp_url_enc);
          await mediamtx.syncDevice(dev, rtspUrl);
          recorder.applyDeviceWorkers(dev);
          return ok(res, presentDevice(dev), '摄像机已更新');
        }

        if (method === 'DELETE') {
          recorder.stopAllForDevice(id);
          await mediamtx.removeDevice(id);
          db.devices = db.devices.filter((d) => d.id !== id);
          store.saveDb();
          return ok(res, null, '摄像机已删除');
        }
      }

      // Hot-update per-camera IR glare & thin-line/insect filter (zero FFmpeg restart)
      const motionFilterMatch = pathname.match(/^\/api\/v1\/devices\/(\d+)\/motion-filter$/);
      if (motionFilterMatch && method === 'PUT') {
        const id = parseInt(motionFilterMatch[1], 10);
        const body = await readJsonBody(req);
        const db = store.getDb();
        const dev = db.devices.find((d) => d.id === id);
        if (!dev) return fail(res, '设备不存在', 404);
        if (body.ir_glare_filter !== undefined) {
          dev.ir_glare_filter = Boolean(body.ir_glare_filter);
        }
        if (body.ir_glare_threshold !== undefined) {
          dev.ir_glare_threshold = Math.max(180, Math.min(254, parseInt(body.ir_glare_threshold, 10) || 235));
        }
        if (body.thin_line_filter !== undefined) {
          dev.thin_line_filter = Boolean(body.thin_line_filter);
        }
        store.saveDb();
        return ok(res, presentDevice(dev), '过滤参数已实时生效');
      }

      // Start live stream (Web & Android compatible)
      const streamStartMatch = pathname.match(/^\/api\/v1\/devices\/(\d+)\/streams$/);
      if (streamStartMatch && method === 'POST') {
        const id = parseInt(streamStartMatch[1], 10);
        const db = store.getDb();
        const dev = db.devices.find((d) => d.id === id);
        if (!dev) return fail(res, '设备不存在', 404);

        const rtspUrl = store.decryptText(dev.rtsp_url_enc);
        await mediamtx.syncDevice(dev, rtspUrl);
        return ok(res, {
          key: mediamtx.pathName(id),
          device_id: id,
          mode: 'hls',
          status: 'running',
          hls_path: mediamtx.publicHlsPath(id),
          flv_path: '',
          error: ''
        });
      }

      // Stop live stream (no-op because MediaMTX maintains 1 shared source)
      if (pathname.startsWith('/api/v1/streams/') && method === 'DELETE') {
        return ok(res, null, 'ok');
      }

      // Snapshot
      const snapMatch = pathname.match(/^\/api\/v1\/devices\/(\d+)\/snapshot$/);
      if (snapMatch && method === 'GET') {
        const id = parseInt(snapMatch[1], 10);
        const dev = store.getDb().devices.find((d) => d.id === id);
        if (!dev) return fail(res, '设备不存在', 404);
        const url = await recorder.captureSnapshot(dev);
        if (!url) return fail(res, '抓拍失败，请确认摄像机在线', 500);
        return ok(res, { snapshot_url: url });
      }

      // Recording dates for calendar green highlight
      if (pathname === '/api/v1/recordings/dates' && method === 'GET') {
        const db = store.getDb();
        const month = urlObj.searchParams.get('month') || '';
        const devIdsRaw = urlObj.searchParams.get('device_ids') || '';
        const devIdSet = devIdsRaw
          ? new Set(devIdsRaw.split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0))
          : null;
        const dateSet = new Set();
        for (const r of db.recordings) {
          if (r.status !== 'done') continue;
          if (devIdSet && devIdSet.size > 0 && !devIdSet.has(r.device_id)) continue;
          const d = (r.started_at || '').slice(0, 10);
          if (!d) continue;
          if (month && !d.startsWith(month)) continue;
          dateSet.add(d);
        }
        return ok(res, { dates: [...dateSet].sort() });
      }

      // Recording date tree (all dates with 00-12 / 12-24 counts)
      if (pathname === '/api/v1/recordings/tree' && method === 'GET') {
        const db = store.getDb();
        const byDate = new Map();
        let total = 0;
        for (const r of db.recordings) {
          if (r.status !== 'done') continue;
          const s = r.started_at || '';
          const d = s.slice(0, 10);
          if (!d) continue;
          const hr = parseInt(s.slice(11, 13), 10) || 0;
          total++;
          let entry = byDate.get(d);
          if (!entry) {
            entry = { date: d, total: 0, am: 0, pm: 0 };
            byDate.set(d, entry);
          }
          entry.total++;
          if (hr < 12) entry.am++;
          else entry.pm++;
        }
        const days = [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
        return ok(res, { total, days });
      }

      // Batch recording actions (delete / lock / unlock) by ids OR by scope { all, date, period }
      if (pathname === '/api/v1/recordings/batch' && method === 'POST') {
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        const idSet = new Set((Array.isArray(body.ids) ? body.ids : []).map((x) => parseInt(x, 10)).filter((x) => x > 0));
        const scope = body.scope && typeof body.scope === 'object' ? body.scope : null;
        if (!idSet.size && !scope) return fail(res, '未选择任何录像', 400);

        const matchesTarget = (rec) => {
          if (rec.status !== 'done') return false;
          if (idSet.size > 0) return idSet.has(rec.id);
          if (!scope) return false;
          if (scope.all) return true;
          const s = rec.started_at || '';
          const d = s.slice(0, 10);
          if (scope.date && d !== scope.date) return false;
          if (scope.period === 'am' || scope.period === 'pm') {
            const hr = parseInt(s.slice(11, 13), 10) || 0;
            if (scope.period === 'am' && hr >= 12) return false;
            if (scope.period === 'pm' && hr < 12) return false;
          }
          return true;
        };

        const db = store.getDb();
        let affected = 0;
        let skippedLocked = 0;

        if (action === 'lock' || action === 'unlock') {
          const val = action === 'lock';
          for (const rec of db.recordings) {
            if (matchesTarget(rec)) {
              rec.locked = val;
              affected++;
            }
          }
          store.saveDb();
          return ok(res, { affected, skipped_locked: 0 }, val ? `已锁定 ${affected} 条录像` : `已解锁 ${affected} 条录像`);
        }

        if (action === 'delete') {
          const kept = [];
          for (const rec of db.recordings) {
            if (matchesTarget(rec)) {
              if (rec.locked) {
                skippedLocked++;
                kept.push(rec);
              } else {
                try { if (rec.file_path && fs.existsSync(rec.file_path)) fs.unlinkSync(rec.file_path); } catch {}
                affected++;
              }
            } else {
              kept.push(rec);
            }
          }
          db.recordings = kept;
          store.saveDb();
          return ok(res, { affected, skipped_locked: skippedLocked }, `已删除 ${affected} 条录像`);
        }

        return fail(res, '不支持的操作类型', 400);
      }

      // Recordings list (supports single date, start_date~end_date cross-day, period=am|pm)
      if (pathname === '/api/v1/recordings' && method === 'GET') {
        const db = store.getDb();
        const date = urlObj.searchParams.get('date') || '';
        const startDate = urlObj.searchParams.get('start_date') || '';
        const endDate = urlObj.searchParams.get('end_date') || '';
        const period = urlObj.searchParams.get('period') || '';
        const deviceId = parseInt(urlObj.searchParams.get('device_id') || '0', 10);
        const list = db.recordings
          .filter((r) => r.status === 'done')
          .filter((r) => {
            const d = (r.started_at || '').slice(0, 10);
            if (startDate && endDate) return d >= startDate && d <= endDate;
            if (date) return d === date;
            return true;
          })
          .filter((r) => {
            if (!period) return true;
            const hr = parseInt((r.started_at || '').slice(11, 13), 10) || 0;
            return period === 'am' ? hr < 12 : hr >= 12;
          })
          .filter((r) => (!deviceId || r.device_id === deviceId))
          .sort((a, b) => b.id - a.id)
          .slice(0, 2000)
          .map(presentRecording);
        return ok(res, list);
      }

      // Recording play info
      const recPlayMatch = pathname.match(/^\/api\/v1\/recordings\/(\d+)\/play$/);
      if (recPlayMatch && method === 'GET') {
        const id = parseInt(recPlayMatch[1], 10);
        const rec = store.getDb().recordings.find((r) => r.id === id);
        if (!rec || !rec.file_path || !fs.existsSync(rec.file_path)) {
          return fail(res, '录像文件不存在', 404);
        }
        return ok(res, {
          mode: 'file',
          url: `/api/v1/recordings/${id}/file`,
          codec: 'h264'
        });
      }

      // Recording MP4 file streaming
      const recFileMatch = pathname.match(/^\/api\/v1\/recordings\/(\d+)\/file$/);
      if (recFileMatch && method === 'GET') {
        const id = parseInt(recFileMatch[1], 10);
        const rec = store.getDb().recordings.find((r) => r.id === id);
        if (!rec) {
          res.writeHead(404);
          return res.end('Not found');
        }
        return streamMp4WithRange(req, res, rec.file_path);
      }

      // Delete recording
      const recDelMatch = pathname.match(/^\/api\/v1\/recordings\/(\d+)$/);
      if (recDelMatch && method === 'DELETE') {
        const id = parseInt(recDelMatch[1], 10);
        const db = store.getDb();
        const rec = db.recordings.find((r) => r.id === id);
        if (rec) {
          try { if (rec.file_path && fs.existsSync(rec.file_path)) fs.unlinkSync(rec.file_path); } catch {}
          db.recordings = db.recordings.filter((r) => r.id !== id);
          store.saveDb();
        }
        return ok(res, null, '录像已删除');
      }

      // Events date tree (all dates with 00-12 / 12-24 counts)
      if (pathname === '/api/v1/events/tree' && method === 'GET') {
        const db = store.getDb();
        const deviceId = parseInt(urlObj.searchParams.get('device_id') || '0', 10);
        const byDate = new Map();
        let total = 0;
        for (const e of db.events) {
          if (deviceId && e.device_id !== deviceId) continue;
          const s = e.created_at || '';
          const d = s.slice(0, 10);
          if (!d) continue;
          const hr = parseInt(s.slice(11, 13), 10) || 0;
          total++;
          let entry = byDate.get(d);
          if (!entry) {
            entry = { date: d, total: 0, am: 0, pm: 0 };
            byDate.set(d, entry);
          }
          entry.total++;
          if (hr < 12) entry.am++;
          else entry.pm++;
        }
        const days = [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
        return ok(res, { total, days });
      }

      // Batch delete events (by ids OR scope { all, date, period, device_id })
      if (pathname === '/api/v1/events/batch' && method === 'POST') {
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        if (action !== 'delete') return fail(res, '不支持的操作类型', 400);
        const idSet = new Set((Array.isArray(body.ids) ? body.ids : []).map((x) => parseInt(x, 10)).filter((x) => x > 0));
        const scope = body.scope && typeof body.scope === 'object' ? body.scope : null;
        if (!idSet.size && !scope) return fail(res, '未选择任何快照', 400);

        const matchesEvent = (ev) => {
          if (idSet.size > 0) return idSet.has(ev.id);
          if (!scope) return false;
          if (scope.device_id && ev.device_id !== Number(scope.device_id)) return false;
          if (scope.all) return true;
          const s = ev.created_at || '';
          const d = s.slice(0, 10);
          if (scope.date && d !== scope.date) return false;
          if (scope.period === 'am' || scope.period === 'pm') {
            const hr = parseInt(s.slice(11, 13), 10) || 0;
            if (scope.period === 'am' && hr >= 12) return false;
            if (scope.period === 'pm' && hr < 12) return false;
          }
          return true;
        };

        const db = store.getDb();
        let affected = 0;
        const kept = [];
        for (const ev of db.events) {
          if (matchesEvent(ev)) {
            if (ev.snapshot_url) {
              const snapPath = path.join(config.snapshotsDir, path.basename(ev.snapshot_url));
              try { if (fs.existsSync(snapPath)) fs.unlinkSync(snapPath); } catch {}
            }
            affected++;
          } else {
            kept.push(ev);
          }
        }
        db.events = kept;
        store.saveDb();
        return ok(res, { affected }, `已删除 ${affected} 张快照`);
      }

      // Events list (with period filter & matched recording metadata)
      if (pathname === '/api/v1/events' && method === 'GET') {
        const db = store.getDb();
        const date = urlObj.searchParams.get('date') || '';
        const period = urlObj.searchParams.get('period') || '';
        const deviceId = parseInt(urlObj.searchParams.get('device_id') || '0', 10);

        // Pre-index done recordings by device_id for fast matching
        const recsByDev = new Map();
        for (const r of db.recordings) {
          if (r.status !== 'done') continue;
          const sMs = Date.parse((r.started_at || '').replace(' ', 'T')) || 0;
          const eMs = Math.max(sMs + (Number(r.duration) || 1) * 1000, Date.parse((r.ended_at || '').replace(' ', 'T')) || sMs);
          if (!recsByDev.has(r.device_id)) recsByDev.set(r.device_id, []);
          recsByDev.get(r.device_id).push({ rec: r, sMs, eMs });
        }

        const findMatchedRec = (ev) => {
          const list = recsByDev.get(ev.device_id);
          if (!list || !list.length) return null;
          const evMs = Date.parse((ev.created_at || '').replace(' ', 'T')) || 0;
          if (!evMs) return null;
          let hit = list.find((item) => evMs >= item.sMs - 5000 && evMs <= item.eMs + 5000);
          if (!hit) {
            let bestDiff = 30001;
            for (const item of list) {
              const diff = Math.abs(item.sMs - evMs);
              if (diff < bestDiff) {
                bestDiff = diff;
                hit = item;
              }
            }
          }
          if (!hit) return null;
          const offsetSec = Math.max(0, Math.floor((evMs - hit.sMs) / 1000));
          return {
            id: hit.rec.id,
            file_url: `/api/v1/recordings/${hit.rec.id}/file`,
            started_at: hit.rec.started_at,
            duration: hit.rec.duration || 0,
            size_text: store.formatSize(hit.rec.size || 0),
            type: hit.rec.type,
            locked: Boolean(hit.rec.locked),
            offset_sec: offsetSec
          };
        };

        const filtered = db.events
          .filter((e) => (!date || (e.created_at || '').startsWith(date)))
          .filter((e) => {
            if (!period) return true;
            const hr = parseInt((e.created_at || '').slice(11, 13), 10) || 0;
            return period === 'am' ? hr < 12 : hr >= 12;
          })
          .filter((e) => (!deviceId || e.device_id === deviceId))
          .sort((a, b) => b.id - a.id);

        return ok(res, {
          list: filtered.slice(0, 1000).map((ev) => Object.assign({}, ev, { recording: findMatchedRec(ev) })),
          total: filtered.length
        });
      }

      if (pathname === '/api/v1/events' && method === 'DELETE') {
        const db = store.getDb();
        for (const ev of db.events) {
          if (ev.snapshot_url) {
            const snapPath = path.join(config.snapshotsDir, path.basename(ev.snapshot_url));
            try { if (fs.existsSync(snapPath)) fs.unlinkSync(snapPath); } catch {}
          }
        }
        db.events = [];
        store.saveDb();
        return ok(res, null, '已清空快照');
      }

      // Settings
      if (pathname === '/api/v1/settings' && method === 'GET') {
        return ok(res, store.getDb().settings);
      }

      if (pathname === '/api/v1/settings' && method === 'PUT') {
        const body = await readJsonBody(req);
        const db = store.getDb();
        const s = db.settings;
        if (body.motion_sensitivity !== undefined) {
          s.motion_sensitivity = Math.max(1, Math.min(100, Number(body.motion_sensitivity) || 12));
        }
        if (body.motion_stop_delay !== undefined) {
          s.motion_stop_delay = Math.max(10, Math.min(600, Number(body.motion_stop_delay) || 20));
        }
        if (body.pre_record_seconds !== undefined) {
          s.pre_record_seconds = Math.max(0, Math.min(15, Number(body.pre_record_seconds) || 0));
        }
        if (['copy', 'compress'].includes(body.record_quality)) {
          s.record_quality = body.record_quality;
        }
        if (body.segment_seconds !== undefined) {
          s.segment_seconds = Math.max(60, Math.min(1800, Number(body.segment_seconds) || 300));
        }
        if (body.keep_days !== undefined) {
          s.keep_days = Math.max(0, Math.min(365, Number(body.keep_days) || 0));
        }
        if (body.max_storage_gb !== undefined) {
          s.max_storage_gb = Math.max(0, Math.min(10000, Number(body.max_storage_gb) || 0));
        }
        store.saveDb();
        return ok(res, s, '设置已保存');
      }

      // System time sync (network NTP -> all cameras simultaneously)
      if (pathname === '/api/v1/system/sync-time' && method === 'GET') {
        return ok(res, lastTimeSync || store.getDb().last_time_sync || null);
      }

      if (pathname === '/api/v1/system/sync-time' && method === 'POST') {
        const result = await syncAllCamerasTime('manual');
        return ok(res, result, '时间同步完成');
      }

      // System info
      if (pathname === '/api/v1/system/info' && method === 'GET') {
        const db = store.getDb();
        const totalBytes = db.recordings.reduce((sum, r) => sum + (Number(r.size) || 0), 0);
        return ok(res, {
          name: 'FnCam NVR (飞牛监控套件)',
          version: '1.0.0',
          devices_count: db.devices.length,
          recordings_count: db.recordings.filter((r) => r.status === 'done').length,
          events_count: db.events.length,
          storage_used_bytes: totalBytes,
          storage_used_text: store.formatSize(totalBytes)
        });
      }

      return fail(res, '接口不存在', 404);
    } catch (err) {
      console.error('[api] error:', err);
      return fail(res, err.message || '服务器内部错误', 500);
    }
  }

  // 4. Static Web Console
  const rel = pathname === '/' ? '/index.html' : pathname;
  const target = path.normalize(path.join(PUBLIC_DIR, rel));
  if (target.startsWith(PUBLIC_DIR) && serveStaticFile(res, target)) {
    return;
  }
  serveStaticFile(res, path.join(PUBLIC_DIR, 'index.html'));
}

let lastTimeSync = null;

function formatLocalDateTime(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function syncAllCamerasTime(trigger = 'auto') {
  const db = store.getDb();
  const netTime = await onvifEvents.fetchNetworkTime();
  const fetchedAt = Date.now();
  const devices = db.devices || [];

  const results = await Promise.all(
    devices.map(async (dev) => {
      const rtsp = store.decryptText(dev.rtsp_url_enc);
      const targetDate = new Date(netTime.epochMs + (Date.now() - fetchedAt));
      const r = await onvifEvents.syncCameraTime(rtsp, dev.onvif_port || 80, targetDate);
      return {
        id: dev.id,
        name: dev.name,
        ok: r.ok,
        error: r.error || ''
      };
    })
  );

  const successCount = results.filter((r) => r.ok).length;
  lastTimeSync = {
    synced_at: formatLocalDateTime(new Date(netTime.epochMs)),
    source: netTime.source,
    trigger,
    total: results.length,
    success: successCount,
    results
  };
  db.last_time_sync = lastTimeSync;
  store.saveDb();
  console.log(
    `[time-sync] (${trigger}) ${lastTimeSync.synced_at} [${lastTimeSync.source}] -> ${successCount}/${results.length} 成功`
  );
  return lastTimeSync;
}

async function bootstrapDevices() {
  const db = store.getDb();
  // Clean up any stale "recording" rows from previous unexpected shutdown
  db.recordings.forEach((r) => {
    if (r.status === 'recording') {
      r.status = fs.existsSync(r.file_path) ? 'done' : 'error';
      if (r.status === 'done') {
        r.size = fs.statSync(r.file_path).size;
      }
    }
  });
  db.recordings = db.recordings.filter((r) => r.status !== 'error');
  store.saveDb();

  // Wait briefly for MediaMTX API to come up, then sync all cameras
  await new Promise((r) => setTimeout(r, 2000));
  for (const dev of db.devices) {
    const rtsp = store.decryptText(dev.rtsp_url_enc);
    await mediamtx.syncDevice(dev, rtsp);
    recorder.applyDeviceWorkers(dev);
  }
  // Sync all cameras to network time once after startup
  syncAllCamerasTime('startup').catch((e) => console.error('[time-sync] startup error:', e.message));
  // One-time background repair of historical recording timestamps
  recorder.repairHistoricalRecordings().catch((e) => console.error('[repair] error:', e.message));
}

const server = http.createServer(handleRequest);
server.listen(config.port, '0.0.0.0', () => {
  console.log(`[FnCam NVR] 服务已启动: http://0.0.0.0:${config.port}`);
  console.log('[FnCam NVR] 默认管理员账号: admin / admin123（首次登录后请修改密码）');
  bootstrapDevices();
  setInterval(() => recorder.tickSchedules(), 60 * 1000);
  setInterval(() => recorder.runStorageCleanup(), 10 * 60 * 1000);
  setInterval(() => {
    syncAllCamerasTime('auto').catch((e) => console.error('[time-sync] auto error:', e.message));
  }, 6 * 60 * 60 * 1000);
});
