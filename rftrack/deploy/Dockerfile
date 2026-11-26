# RF Track 容器镜像（S9 部署物，次形态；主形态是 venv+systemd，见 README.md）。
# 构建上下文必须是仓库根：docker build -f rftrack/deploy/Dockerfile .
#
# 目录对齐仓库根结构：
#   /app/rftrack/backend/   ← rftrack/backend/
#   /app/plugin_host/       ← plugin_host/
#   /app/widscan_plugins/   ← widscan_plugins/

FROM python:3.13-slim

WORKDIR /app/rftrack/backend

# 依赖先装，利用 docker layer 缓存
COPY rftrack/requirements.txt /app/rftrack/requirements.txt
RUN pip install --no-cache-dir -r /app/rftrack/requirements.txt

# rftrack 自身（backend + frontend workbench 静态）
COPY rftrack/backend /app/rftrack/backend
COPY rftrack/frontend /app/rftrack/frontend

# 跨宿主共享包：plugin_host（router.py / manager.py / loader.py / spec.py / capabilities.py / isolation.py）
# backend/_bootstrap_plugin_host.py 用 parents[2] 定位仓库根 —— 容器里 /app/rftrack/backend → /app，
# 所以 plugin_host 必须在 /app/plugin_host/
COPY plugin_host /app/plugin_host

# 预置示例插件；/data 卷首次挂载时会把这些目录复制进空卷。
COPY widscan_plugins /data/plugins

# 数据只进卷：镜像层永远无状态。compose 里挂 /data。
# PYTHONPATH=/app 供顶层 plugin_host 与后端包导入；插件入口由 loader 按文件路径加载。
# 同时兼容 _bootstrap_plugin_host.py 的仓库根查找（容器里 parents[2]=/app）。
ENV PYTHONPATH=/app \
    RFTRACK_DB_PATH=/data/rftrack.sqlite3 \
    RFTRACK_BIND=0.0.0.0 \
    RFTRACK_PORT=9000 \
    RFTRACK_PLUGIN_DIR=/data/plugins
VOLUME /data
EXPOSE 9000

CMD ["python", "serve.py"]
