# 山海足迹 · 多阶段镜像（Node 22 bookworm-slim）
#
# 构建阶段：npm ci 安装全部工作区依赖并构建 shared / api / web。
# 运行阶段：只保留 api/shared 生产依赖与其 dist、web 构建产物和包文件；
#           以非 root（UID 1000）运行，/data 持久化且可写。
# API 只监听容器内网，由 Caddy 反向代理；不对宿主直接暴露端口。
#
# 构建与运行都不内置任何 Key / 密码 / 管理员示例种子。
#
# 使用 Docker 内置标准 frontend，不声明外部 # syntax=docker/dockerfile:1 指令，
# 避免构建阶段再次尝试从 DockerHub 下载 frontend 镜像（服务器 HEAD 超时）。

# ---------- build ----------
FROM node:22-bookworm-slim AS build

# 可选 APT 镜像源：默认保持 Debian 官方源，构建时可用
# --build-arg DEBIAN_MIRROR=http://mirrors.tuna.tsinghua.edu.cn 切换加速。
ARG DEBIAN_MIRROR=http://deb.debian.org
WORKDIR /app

# 先只复制清单，最大化利用 npm ci 缓存层。
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/

# better-sqlite3 13.0.3 无预编译二进制时会退回 node-gyp，需要 python3/make/g++。
# 先按 ARG 替换 debian.sources 的官方域名（/debian 与 /debian-security 同域），
# 保留标准 APT 签名验证，不关闭 TLS/签名校验。
RUN sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && npm ci

# 复制源码并构建（含 shared 的 dist、api 的 dist、web 的 dist）。
COPY . .
RUN npm run build

# ---------- runtime ----------
FROM node:22-bookworm-slim AS runtime

# 与 build 阶段一致的可选 APT 镜像源，需在各自 FROM 阶段重新声明。
ARG DEBIAN_MIRROR=http://deb.debian.org
ENV NODE_ENV=production

# 基础镜像已内置 node 用户/组（UID/GID 1000），直接复用，避免重复创建导致 UID 冲突。
WORKDIR /app

# 运行期只需要 api 与其依赖 shared 的生产依赖；不安装 web 前端依赖。
# better-sqlite3 需编译，故同一 RUN 内装编译工具→npm ci→卸载工具并清缓存，
# 避免最终镜像保留 python3/make/g++。
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && npm ci --omit=dev --workspace @mytravel/api --workspace @mytravel/shared \
  && apt-get purge -y --auto-remove python3 make g++ \
  && rm -rf /var/lib/apt/lists/* \
  && npm cache clean --force

# 构建产物：api/shared 的 dist 与 web 的静态构建目录。
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/web/dist apps/web/dist

# findRepoRoot 需要根 package.json 与 .env.example 同时存在。
COPY .env.example .env.example

# 数据、媒体、备份全部落在 /data，持久化且对运行用户可写。
RUN mkdir -p /data \
  && chown -R node:node /app /data

USER node

# 容器内网监听；真实值由 compose 通过环境变量提供，不放宽默认隐私策略。
ENV API_HOST=0.0.0.0 \
    API_PORT=3000 \
    CONTAINER_MODE=true \
    DATA_DIR=/data \
    MEDIA_DIR=/data/media \
    BACKUP_DIR=/data/backups

EXPOSE 3000

# 探测真实存活路由 /api/v1/health/live，并校验 JSON data.status === 'ok'；
# 不把 SPA 的 HTML 200 当作健康，也不泄露内部信息。
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||'3000')+'/api/v1/health/live').then((r)=>r.ok?r.json():Promise.reject(new Error('status'))).then((b)=>process.exit(b&&b.data&&b.data.status==='ok'?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/api/dist/index.js"]
