const path = require('path');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));

module.exports = {
  port: parseInt(process.env.PORT || '8090', 10),
  dataDir: DATA_DIR,
  recordingsDir: path.join(DATA_DIR, 'recordings'),
  snapshotsDir: path.join(DATA_DIR, 'snapshots'),
  dbFile: path.join(DATA_DIR, 'db.json'),
  secretFile: path.join(DATA_DIR, '.secret_key'),
  mediamtxApi: (process.env.MEDIAMTX_API || 'http://127.0.0.1:9997').replace(/\/+$/, ''),
  mediamtxRtsp: (process.env.MEDIAMTX_RTSP || 'rtsp://127.0.0.1:8554').replace(/\/+$/, ''),
  mediamtxHls: (process.env.MEDIAMTX_HLS || 'http://127.0.0.1:8888').replace(/\/+$/, ''),
  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
  tokenTtlSec: 30 * 86400
};
