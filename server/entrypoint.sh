#!/bin/sh
set -e

mkdir -p /data/recordings /data/snapshots

echo "[FnCam NVR] 启动 MediaMTX 流媒体中继..."
/usr/local/bin/mediamtx /app/mediamtx.yml &
MTX_PID=$!

trap 'kill $MTX_PID 2>/dev/null || true' EXIT INT TERM

echo "[FnCam NVR] 启动 Node.js NVR 核心服务..."
exec node /app/src/server.js
