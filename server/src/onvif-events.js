const crypto = require('crypto');
const dgram = require('dgram');

function parseRtspCredentials(rtspUrl) {
  if (!rtspUrl) return null;
  try {
    const u = new URL(rtspUrl);
    return {
      host: u.hostname,
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || '')
    };
  } catch {
    const m = rtspUrl.match(/^rtsp:\/\/(?:([^:@]+):([^@]*)@)?([^:/]+)/i);
    if (!m) return null;
    return {
      username: m[1] || '',
      password: m[2] || '',
      host: m[3] || ''
    };
  }
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildHeader(username, password, action = '', toUrl = '') {
  const wsa = action
    ? `<wsa:Action s:mustUnderstand="1">${escapeXml(action)}</wsa:Action><wsa:To s:mustUnderstand="1">${escapeXml(toUrl)}</wsa:To>`
    : '';

  let sec = '';
  if (username) {
    const nonceBuf = crypto.randomBytes(16);
    const created = new Date().toISOString();
    const sha1 = crypto.createHash('sha1');
    sha1.update(nonceBuf);
    sha1.update(created, 'utf8');
    sha1.update(password || '', 'utf8');
    const digest = sha1.digest('base64');
    const nonceB64 = nonceBuf.toString('base64');

    sec = `<Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
      <UsernameToken>
        <Username>${escapeXml(username)}</Username>
        <Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>
        <Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonceB64}</Nonce>
        <Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>
      </UsernameToken>
    </Security>`;
  }

  return `<s:Header>${wsa}${sec}</s:Header>`;
}

function wrapSoap(headerXml, bodyXml) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"
            xmlns:tds="http://www.onvif.org/ver10/device/wsdl"
            xmlns:tt="http://www.onvif.org/ver10/schema"
            xmlns:tev="http://www.onvif.org/ver10/events/wsdl"
            xmlns:wsnt="http://docs.oasis-open.org/wsn/b-2"
            xmlns:wsa="http://www.w3.org/2005/08/addressing">
  ${headerXml}
  <s:Body>${bodyXml}</s:Body>
</s:Envelope>`;
}

async function soapPost(url, xml, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/soap+xml; charset=utf-8'
      },
      body: xml,
      signal: controller.signal
    });
    const text = await res.text();
    const hasFault = /<(?:[a-zA-Z0-9_-]+:)?Fault\b/i.test(text);
    return { ok: res.ok && !hasFault, status: res.status, hasFault, text };
  } catch (err) {
    return { ok: false, status: 0, hasFault: false, text: err.message || 'network error' };
  } finally {
    clearTimeout(timer);
  }
}

function extractTag(xml, tagLocalName) {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagLocalName}[^>]*>([^<]+)</(?:[a-zA-Z0-9_-]+:)?${tagLocalName}>`, 'i');
  const m = xml.match(re);
  return m ? m[1].trim() : '';
}

function hasMotionTrue(xml) {
  // Split per NotificationMessage so we only match motion-related topics when possible
  const messages = xml.match(/<(?:[a-zA-Z0-9_-]+:)?NotificationMessage[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?NotificationMessage>/gi) || [xml];
  for (const msg of messages) {
    const isMotionTopic = /Motion|CellMotionDetector|VideoAnalytics|RuleEngine/i.test(msg);
    if (!isMotionTopic) continue;
    if (/SimpleItem[^>]*Name=["'](IsMotion|State|LogicalState|Active)["'][^>]*Value=["'](true|1)["']/i.test(msg)) {
      return true;
    }
    if (/SimpleItem[^>]*Value=["'](true|1)["'][^>]*Name=["'](IsMotion|State|LogicalState|Active)["']/i.test(msg)) {
      return true;
    }
  }
  return false;
}

/**
 * 创建 ONVIF PullPoint 移动侦测监听器（完整兼容大华/乐橙 WS-Addressing 规范）
 */
function createOnvifMotionWatcher(opts) {
  const creds = parseRtspCredentials(opts.rtspUrl);
  const port = Number(opts.onvifPort || 80);
  let stopped = false;

  const setStatus = (state, detail = '') => {
    if (opts.onStatus) opts.onStatus(state, detail);
  };

  if (!creds || !creds.host) {
    setStatus('error', '无法从 RTSP 解析摄像机 IP');
    return { stop: () => { stopped = true; } };
  }

  const deviceServiceUrl = `http://${creds.host}:${port}/onvif/device_service`;

  const discoverEventUrl = async () => {
    const body = `<tds:GetCapabilities><tds:Category>Events</tds:Category></tds:GetCapabilities>`;
    const xml = wrapSoap(buildHeader(creds.username, creds.password), body);
    const res = await soapPost(deviceServiceUrl, xml, 8000);
    if (res.ok) {
      const eventsBlock = res.text.match(/<(?:[a-zA-Z0-9_-]+:)?Events[^>]*>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?Events>/i);
      if (eventsBlock) {
        const xaddr = extractTag(eventsBlock[0], 'XAddr');
        if (xaddr) return xaddr;
      }
    }
    return `http://${creds.host}:${port}/onvif/event_service`;
  };

  const subscribe = async (eventUrl) => {
    const action = 'http://www.onvif.org/ver10/events/wsdl/EventPortType/CreatePullPointSubscriptionRequest';
    const body = `<tev:CreatePullPointSubscription><tev:InitialTerminationTime>PT10M</tev:InitialTerminationTime></tev:CreatePullPointSubscription>`;
    const xml = wrapSoap(buildHeader(creds.username, creds.password, action, eventUrl), body);
    const res = await soapPost(eventUrl, xml, 10000);
    if (!res.ok) {
      throw new Error(`订阅失败 (HTTP ${res.status})`);
    }
    const addr = extractTag(res.text, 'Address');
    if (!addr) {
      throw new Error('设备未返回 ONVIF 事件订阅地址');
    }
    return addr;
  };

  const pullOnce = async (subUrl) => {
    const action = 'http://www.onvif.org/ver10/events/wsdl/PullPointSubscription/PullMessagesRequest';
    const body = `<tev:PullMessages><tev:Timeout>PT10S</tev:Timeout><tev:MessageLimit>20</tev:MessageLimit></tev:PullMessages>`;
    const xml = wrapSoap(buildHeader(creds.username, creds.password, action, subUrl), body);
    return soapPost(subUrl, xml, 16000);
  };

  const loop = async () => {
    setStatus('connecting', '正在连接 ONVIF 事件服务...');
    while (!stopped) {
      try {
        const eventUrl = await discoverEventUrl();
        if (stopped) break;
        const subUrl = await subscribe(eventUrl);
        if (stopped) break;
        setStatus('subscribed', 'ONVIF 事件已连接');

        const subStart = Date.now();
        while (!stopped && Date.now() - subStart < 8 * 60 * 1000) {
          const res = await pullOnce(subUrl);
          if (stopped) break;
          if (!res.ok) {
            break;
          }
          if (hasMotionTrue(res.text)) {
            if (opts.onMotion) opts.onMotion();
          }
        }
      } catch (err) {
        const msg = err.message || 'ONVIF 事件订阅失败';
        setStatus('unsupported', msg);
        await new Promise((r) => setTimeout(r, 12000));
      }
    }
  };

  loop();

  return {
    stop() {
      stopped = true;
    }
  };
}

function queryNtpTime(host, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const client = dgram.createSocket('udp4');
    const packet = Buffer.alloc(48);
    packet[0] = 0x1b; // LI=0, VN=3, Mode=3 (Client)
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { client.close(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`NTP timeout (${host})`)), timeoutMs);
    client.once('error', (err) => finish(err));
    client.once('message', (msg) => {
      if (!msg || msg.length < 48) {
        return finish(new Error('Invalid NTP response'));
      }
      const ntpEpochOffset = 2208988800; // 1900 -> 1970
      const secs = msg.readUInt32BE(40) - ntpEpochOffset;
      const frac = msg.readUInt32BE(44);
      if (secs < 1700000000) {
        return finish(new Error('Invalid NTP timestamp'));
      }
      const ms = Math.round((frac * 1000) / 0x100000000);
      finish(null, secs * 1000 + ms);
    });
    client.send(packet, 0, packet.length, 123, host, (err) => {
      if (err) finish(err);
    });
  });
}

async function fetchNetworkTime() {
  const ntpServers = ['ntp.aliyun.com', 'ntp.tencent.com', 'cn.pool.ntp.org', 'time.apple.com'];
  for (const host of ntpServers) {
    try {
      const epochMs = await queryNtpTime(host, 3000);
      return { epochMs, source: `NTP (${host})` };
    } catch {
      // try next NTP server
    }
  }
  // HTTP Date header fallback if UDP 123 is blocked
  for (const url of ['https://www.baidu.com', 'http://www.baidu.com']) {
    try {
      const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(3000) });
      const dateHdr = r.headers.get('date');
      if (dateHdr) {
        const ms = Date.parse(dateHdr);
        if (!Number.isNaN(ms) && ms > 1700000000000) {
          return { epochMs: ms, source: 'HTTP 网络时间' };
        }
      }
    } catch {
      // ignore
    }
  }
  return { epochMs: Date.now(), source: 'NAS 本机时间（离线回退）' };
}

async function syncCameraTime(rtspUrl, onvifPort = 80, targetDate = new Date()) {
  const creds = parseRtspCredentials(rtspUrl);
  if (!creds || !creds.host) {
    return { ok: false, error: '无法从 RTSP 解析摄像机 IP' };
  }
  const url = `http://${creds.host}:${Number(onvifPort || 80)}/onvif/device_service`;
  const d = targetDate instanceof Date ? targetDate : new Date(targetDate);
  const body = `<tds:SetSystemDateAndTime>
    <tds:DateTimeType>Manual</tds:DateTimeType>
    <tds:DaylightSavings>false</tds:DaylightSavings>
    <tds:TimeZone><tt:TZ>GMT+08:00</tt:TZ></tds:TimeZone>
    <tds:UTCDateTime>
      <tt:Time>
        <tt:Hour>${d.getUTCHours()}</tt:Hour>
        <tt:Minute>${d.getUTCMinutes()}</tt:Minute>
        <tt:Second>${d.getUTCSeconds()}</tt:Second>
      </tt:Time>
      <tt:Date>
        <tt:Year>${d.getUTCFullYear()}</tt:Year>
        <tt:Month>${d.getUTCMonth() + 1}</tt:Month>
        <tt:Day>${d.getUTCDate()}</tt:Day>
      </tt:Date>
    </tds:UTCDateTime>
  </tds:SetSystemDateAndTime>`;
  const xml = wrapSoap(buildHeader(creds.username, creds.password), body);
  const res = await soapPost(url, xml, 6000);
  if (res.ok) {
    return { ok: true };
  }
  const reason = extractTag(res.text, 'Text') || `HTTP ${res.status}`;
  return { ok: false, error: reason };
}

module.exports = {
  createOnvifMotionWatcher,
  fetchNetworkTime,
  syncCameraTime
};
