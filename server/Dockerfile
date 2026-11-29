FROM node:22-bookworm-slim

ENV TZ=Asia/Shanghai \
    PORT=8090 \
    DATA_DIR=/data \
    MEDIAMTX_VERSION=v1.9.3

# 使用国内镜像加速安装 ffmpeg 和 curl
RUN set -eux; \
    if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends ffmpeg curl ca-certificates tzdata; \
    rm -rf /var/lib/apt/lists/*

# 按 CPU 架构自动安装 MediaMTX
RUN set -eux; \
    ARCH="$(dpkg --print-architecture)"; \
    case "$ARCH" in \
      amd64) MTX_ARCH="linux_amd64" ;; \
      arm64) MTX_ARCH="linux_arm64v8" ;; \
      *) echo "Unsupported arch: $ARCH" && exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/bluenviron/mediamtx/releases/download/${MEDIAMTX_VERSION}/mediamtx_${MEDIAMTX_VERSION}_${MTX_ARCH}.tar.gz" \
      | tar -xz -C /usr/local/bin mediamtx; \
    chmod +x /usr/local/bin/mediamtx

WORKDIR /app
COPY package.json mediamtx.yml entrypoint.sh ./
COPY src ./src
COPY public ./public

RUN sed -i 's/\r$//' /app/entrypoint.sh && chmod +x /app/entrypoint.sh

EXPOSE 8090
VOLUME ["/data"]

ENTRYPOINT ["/app/entrypoint.sh"]
