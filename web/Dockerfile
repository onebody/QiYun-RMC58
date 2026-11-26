# WIDSCAN58 单机 Web UI（repo/web）容器镜像。
# 纯静态前端：Vite build → dist/，然后用 serve.mjs 启动零依赖 http 服务器。
# serve.mjs 同时提供 WebSocket 串口桥（/serial）和端点列表（/api/endpoints）。
#
# 构建上下文：repo/web（前端目录自身）
#   docker build -f Dockerfile -t widscan58-web repo/web/
#   docker run -p 5199:5199 widscan58-web

FROM node:20-alpine AS builder
WORKDIR /app

# 依赖先装，利用 layer 缓存
COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund 2>/dev/null || npm install --no-audit --no-fund

# 源码 + 构建
COPY . .
RUN npm run build

# ── 运行时层（更小，只留构建产物 + serve.mjs）──
FROM node:20-alpine AS runtime
WORKDIR /app

# 只拷必需的：dist/ + serve.mjs + package.json（type: module）
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/serve.mjs ./serve.mjs
COPY --from=builder /app/package.json ./package.json

EXPOSE 5199
ENV WIDSCAN_PORT=5199 \
    WIDSCAN_HOST=0.0.0.0

CMD ["node", "serve.mjs", "--port", "5199", "--host", "0.0.0.0"]
