# FnCam NVR（飞牛 NAS 仿群晖监控套件 + 仿 DS cam 手机端）

## 一、通过 GitHub Actions 云端一键生成「飞牛镜像 + 手机 APK」

1. 在 GitHub 新建一个仓库（例如 `fncam-nvr`）。
2. 将 `F:\fncam-nvr` 里的 `server` 和 `android` 两个文件夹上传到仓库。
3. 在仓库 **Actions → set up a workflow yourself** 粘贴 `.github/workflows/build-all.yml` 的内容并提交。
4. 等待约 2 分钟构建完成后，打开仓库首页右侧 **Releases**，直接下载两个成品：
   - **`fncam-nvr-amd64.tar`**：飞牛 NAS Docker 镜像包（免解压直接导入）
   - **`fncam-dscam.apk`**：安卓手机端（仿群晖 DS cam）

## 二、飞牛 NAS 10 秒部署

1. 在飞牛 **Docker → 镜像 → 添加镜像 → 从本地导入**，选中下载好的 `fncam-nvr-amd64.tar`（导入后镜像名为 `fncam-nvr:latest`）。
2. 在飞牛 **Docker → Compose → 新增项目**，选一个存放配置的目录，直接粘贴 [server/docker-compose.yml](server/docker-compose.yml) 内容并启动：
   ```yaml
   services:
     fncam-nvr:
       image: fncam-nvr:latest
       container_name: fncam-nvr
       restart: unless-stopped
       ports:
         - "8090:8090"
       environment:
         - TZ=Asia/Shanghai
         - PORT=8090
         - DATA_DIR=/data
       volumes:
         - ./data:/data
         - /vol2/1000/NVR:/data/recordings
   ```
3. 浏览器打开 `http://你的飞牛IP:8090`（默认 `admin / admin123`），在「摄像机管理」添加你的乐橙 RTSP 地址即可使用。
