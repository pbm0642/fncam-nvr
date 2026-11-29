const config = require('./config');

function pathName(deviceId) {
  return `cam_${deviceId}`;
}

function localRtspUrl(deviceId) {
  return `${config.mediamtxRtsp}/${pathName(deviceId)}`;
}

function publicHlsPath(deviceId) {
  return `/hls/${pathName(deviceId)}/index.m3u8`;
}

async function apiRequest(method, endpoint, body) {
  const url = `${config.mediamtxApi}${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch (err) {
    return { ok: false, status: 0, text: err.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 将摄像机 RTSP 源同步到 MediaMTX（一源多流，彻底解决乐橙单路 403 并发冲突）
 */
async function syncDevice(device, rtspUrl) {
  const name = pathName(device.id);
  if (!rtspUrl) return false;
  const payload = {
    source: rtspUrl,
    rtspTransport: 'tcp',
    sourceOnDemand: false
  };
  let res = await apiRequest('PATCH', `/v3/config/paths/patch/${name}`, payload);
  if (!res.ok) {
    res = await apiRequest('POST', `/v3/config/paths/add/${name}`, payload);
  }
  if (!res.ok) {
    console.warn(`[mediamtx] sync ${name} failed (${res.status}): ${res.text}`);
  }
  return res.ok;
}

async function removeDevice(deviceId) {
  const name = pathName(deviceId);
  await apiRequest('DELETE', `/v3/config/paths/delete/${name}`);
}

async function getPathStatus(deviceId) {
  const name = pathName(deviceId);
  const res = await apiRequest('GET', `/v3/paths/get/${name}`);
  if (!res.ok) return { ready: false };
  try {
    const data = JSON.parse(res.text);
    return {
      ready: Boolean(data.ready),
      readers: Array.isArray(data.readers) ? data.readers.length : 0,
      bytesReceived: data.bytesReceived || 0
    };
  } catch {
    return { ready: false };
  }
}

module.exports = {
  pathName,
  localRtspUrl,
  publicHlsPath,
  syncDevice,
  removeDevice,
  getPathStatus
};
