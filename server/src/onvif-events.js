const crypto = require('crypto');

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

module.exports = {
  createOnvifMotionWatcher
};
