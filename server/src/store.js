const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

function ensureDirs() {
  [config.dataDir, config.recordingsDir, config.snapshotsDir].forEach((dir) => {
    fs.mkdirSync(dir, { recursive: true });
  });
}

function loadOrCreateSecret() {
  ensureDirs();
  if (process.env.APP_SECRET && process.env.APP_SECRET.length >= 16) {
    return process.env.APP_SECRET;
  }
  if (fs.existsSync(config.secretFile)) {
    const val = fs.readFileSync(config.secretFile, 'utf8').trim();
    if (val.length >= 16) return val;
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(config.secretFile, secret, { mode: 0o600 });
  return secret;
}

const SECRET_KEY = loadOrCreateSecret();
const ENC_KEY = crypto.createHash('sha256').update(SECRET_KEY).digest();

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith('scrypt:')) return false;
  const parts = stored.split(':');
  if (parts.length !== 3) return false;
  const derived = crypto.scryptSync(password, parts[1], 64);
  const expected = Buffer.from(parts[2], 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function encryptText(plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'gcm:' + Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptText(payload) {
  if (!payload) return '';
  if (!payload.startsWith('gcm:')) return payload;
  try {
    const raw = Buffer.from(payload.slice(4), 'base64');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const enc = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function signToken(user) {
  const payload = {
    uid: user.id,
    username: user.username,
    role: user.role,
    exp: Math.floor(Date.now() / 1000) + config.tokenTtlSec
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET_KEY).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SECRET_KEY).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

function nowStr(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function defaultDb() {
  return {
    nextId: { users: 2, devices: 1, recordings: 1, events: 1 },
    users: [
      {
        id: 1,
        username: 'admin',
        nickname: '管理员',
        role: 'admin',
        password: hashPassword('admin123'),
        created_at: nowStr(),
        last_login: null
      }
    ],
    devices: [],
    recordings: [],
    events: [],
    settings: {
      motion_sensitivity: 12,      // 1-100, 越小越灵敏（默认 12 表示约 1.2% 像素发生明显变化触发）
      motion_stop_delay: 20,       // 画面静止多少秒后停止移动侦测录像
      pre_record_seconds: 5,       // 事件前预录秒数（0-15 秒，内存环形缓存）
      record_quality: 'copy',      // 'copy' 原画直存 | 'compress' 压缩省空间 (H.264 15fps 900k)
      segment_seconds: 300,        // 连续录像单段时长（秒）
      keep_days: 7,                // 录像保留天数（0=不按天清理）
      max_storage_gb: 50           // 最大占用空间 GB（0=不按容量清理）
    }
  };
}

let db = null;

function loadDb() {
  ensureDirs();
  if (fs.existsSync(config.dbFile)) {
    try {
      db = JSON.parse(fs.readFileSync(config.dbFile, 'utf8'));
      db.nextId = Object.assign({ users: 2, devices: 1, recordings: 1, events: 1 }, db.nextId || {});
      db.users = db.users || [];
      db.devices = db.devices || [];
      db.recordings = db.recordings || [];
      db.events = db.events || [];
      db.settings = Object.assign(defaultDb().settings, db.settings || {});
      if (db.users.length === 0) {
        db.users = defaultDb().users;
      }
      return db;
    } catch (err) {
      console.error('[store] db.json parse error, recreating:', err.message);
    }
  }
  db = defaultDb();
  saveDb();
  return db;
}

function saveDb() {
  ensureDirs();
  const tmp = config.dbFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, config.dbFile);
}

function getDb() {
  if (!db) loadDb();
  return db;
}

function allocId(table) {
  const d = getDb();
  const id = d.nextId[table] || 1;
  d.nextId[table] = id + 1;
  return id;
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

module.exports = {
  getDb,
  saveDb,
  allocId,
  hashPassword,
  verifyPassword,
  encryptText,
  decryptText,
  signToken,
  verifyToken,
  nowStr,
  formatSize
};
