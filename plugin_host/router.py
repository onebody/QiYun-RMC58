"""跨宿主通用插件管理 REST API。

三个宿主都 include_router(router)，统一暴露：
    GET    /api/v1/ext/plugins                    列出
    GET    /api/v1/ext/plugins/{id}               详情
    POST   /api/v1/ext/plugins/install            安装（zip 上传 OR source_path OR multipart）
    DELETE /api/v1/ext/plugins/{id}               卸载
    POST   /api/v1/ext/plugins/{id}/enable        启用
    POST   /api/v1/ext/plugins/{id}/disable       停用
    POST   /api/v1/ext/plugins/{id}/reload        热重载

宿主需要在 app.state 上挂 plugin_manager。
"""

from __future__ import annotations

import asyncio
import hmac
import json
import os
import shutil
import tempfile
import zipfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel

from .loader import ArchiveLimitError, PluginLoadError, extract_zip

router = APIRouter(prefix="/api/v1/ext/plugins", tags=["ext-plugins"])

MAX_UPLOAD_BYTES = 10 * 1024 * 1024
MAX_EXTRACTED_BYTES = 50 * 1024 * 1024
MAX_ARCHIVE_FILES = 1000
MAX_REQUEST_OVERHEAD_BYTES = 64 * 1024


class InstallRequest(BaseModel):
    source_path: str | None = None
    file_name: str | None = None
    force: bool = False


def _require_admin(request: Request) -> None:
    settings = request.app.state.settings
    token = getattr(settings, "plugin_admin_token", None)
    if token:
        supplied = request.headers.get("authorization", "")
        if not hmac.compare_digest(supplied.encode(), f"Bearer {token}".encode()):
            raise HTTPException(403, "plugin admin authorization required")
        return
    if request.client is None or request.client.host not in ("127.0.0.1", "::1"):
        raise HTTPException(403, "plugin admin authorization required")


# ---------------------------------------------------------------------------
# list / detail
# ---------------------------------------------------------------------------

@router.get("")
def list_plugins(request: Request) -> list[dict[str, Any]]:
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured on this host")
    return pm.list()


@router.get("/{plugin_id}")
def get_plugin(plugin_id: str, request: Request) -> dict[str, Any]:
    """返回插件详情（manifest 全字段 + 运行时状态 + 文件树 + 预览入口）。

    比 list 的 entry 多：
      plugin_dir        —— 插件包绝对路径（调试用）
      files             —— 目录文件树（深度 ≤3，防止泄露大目录）
      stats             —— enabled 的 rule 插件返回 stats() 结果（其他类型是 null）
      panel_preview_url —— web-panel 插件可直接 iframe 打开的 URL（空串=无面板）
    """
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured on this host")
    entry_dict = pm.get(plugin_id)
    if entry_dict is None:
        raise HTTPException(404, f"plugin {plugin_id} 未安装")

    entry = pm._entries.get(plugin_id)
    if entry is None:
        return entry_dict  # 防御性兜底（理论上 pm.get 刚返回过）

    # --- 文件树 ----------------------------------------------------------------
    files = _build_file_tree(entry.plugin_dir, max_depth=3)

    # --- stats（仅 enabled 的 rule 插件） -------------------------------------
    stats = None
    if entry.status.value == "enabled" and "rule" in entry.manifest.caps and entry.loaded is not None:
        inst = entry.loaded.instance
        if hasattr(inst, "stats") and callable(inst.stats):
            try:
                stats = inst.stats()
            except Exception as exc:  # noqa: BLE001
                stats = {"error": str(exc)}

    # --- 面板预览 URL ---------------------------------------------------------
    panel_preview_url = ""
    if "web-panel" in entry.manifest.caps:
        mount = entry.extra.get("panel_mount")
        if mount:
            panel_preview_url = mount.rstrip("/") + "/"
        else:
            panel_preview_url = f"/api/v1/ext/plugins/{plugin_id}/panel/index.html"

    return {
        **entry_dict,
        "plugin_dir": str(entry.plugin_dir),
        "files": files,
        "stats": stats,
        "panel_preview_url": panel_preview_url,
    }


@router.get("/{plugin_id}/files")
def get_plugin_files(plugin_id: str, request: Request, depth: int = 3) -> dict[str, Any]:
    """只返回文件树（详情接口已经给过，这里单独出来是给大目录懒加载用）。"""
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured on this host")
    entry = pm._entries.get(plugin_id)
    if entry is None:
        raise HTTPException(404, f"plugin {plugin_id} 未安装")
    safe_depth = max(1, min(depth, 5))
    return {
        "plugin_id": plugin_id,
        "plugin_dir": str(entry.plugin_dir),
        "files": _build_file_tree(entry.plugin_dir, max_depth=safe_depth),
    }


@router.get("/{plugin_id}/stats")
def get_plugin_stats(plugin_id: str, request: Request) -> dict[str, Any]:
    """实时取插件 stats（rule 插件 stats() 返回什么就给什么；其他类型返回空）。"""
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured on this host")
    entry = pm._entries.get(plugin_id)
    if entry is None:
        raise HTTPException(404, f"plugin {plugin_id} 未安装")

    if entry.status.value != "enabled":
        return {"plugin_id": plugin_id, "enabled": False, "stats": None}
    if "rule" not in entry.manifest.caps or entry.loaded is None:
        return {"plugin_id": plugin_id, "enabled": True, "stats": None, "note": "非 rule 插件无 stats"}

    inst = entry.loaded.instance
    if hasattr(inst, "stats") and callable(inst.stats):
        try:
            return {"plugin_id": plugin_id, "enabled": True, "stats": inst.stats()}
        except Exception as exc:  # noqa: BLE001
            return {"plugin_id": plugin_id, "enabled": True, "stats": None, "error": str(exc)}
    return {"plugin_id": plugin_id, "enabled": True, "stats": None, "note": "插件未实现 stats()"}


def _build_file_tree(root: Path, *, max_depth: int) -> list[dict[str, Any]]:
    """递归构建文件树。

    安全：
      - 所有路径都先 resolved 再检查是否在 root.resolve() 内（防 symlink 穿越）
      - 跳过隐藏文件（.开头）和 __pycache__
      - 超过 max_depth 不递归下去（只返回 dir 节点 + truncated=True 标记）
    """
    try:
        safe_root = root.resolve()
    except OSError:
        return []
    if not safe_root.is_dir():
        return []

    def _walk(cur: Path, depth: int) -> list[dict[str, Any]]:
        try:
            entries = sorted(cur.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
        except OSError:
            return []
        out = []
        for p in entries:
            name = p.name
            if name.startswith(".") or name == "__pycache__":
                continue
            try:
                resolved = p.resolve()
            except OSError:
                continue
            # symlink 不能跳出 root
            try:
                resolved.relative_to(safe_root)
            except ValueError:
                continue

            is_dir = resolved.is_dir()
            node: dict[str, Any] = {
                "name": name,
                "path": str(resolved.relative_to(safe_root)),
                "is_dir": is_dir,
            }
            if is_dir:
                if depth >= max_depth:
                    node["children"] = []
                    node["truncated"] = True
                else:
                    node["children"] = _walk(resolved, depth + 1)
            else:
                try:
                    node["size"] = resolved.stat().st_size
                except OSError:
                    node["size"] = 0
            out.append(node)
        return out

    return _walk(safe_root, 1)


# ---------------------------------------------------------------------------
# install（三模式共存：zip multipart / source_path / 已解压目录）
# ---------------------------------------------------------------------------

@router.post("/install")
async def install_plugin(request: Request) -> dict[str, Any]:
    """安装插件（三模式共存，自动识别请求类型）：
      1) multipart + file (zip/whl)       → 上传安装，可选 force / source_path
      2) JSON body {source_path, force}   → 从 host 本机路径安装
      3) Form source_path=... force=...   → 兜底表单
    """
    _require_admin(request)
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured")

    # --- 统一请求解析 --------------------------------------------------------
    content_type = (request.headers.get("content-type") or "").lower()
    content_length = request.headers.get("content-length")
    request_limit = MAX_UPLOAD_BYTES + MAX_REQUEST_OVERHEAD_BYTES
    if content_length is not None:
        try:
            declared_size = int(content_length)
        except ValueError:
            raise HTTPException(400, "Content-Length 无效")
        if declared_size > request_limit:
            raise HTTPException(413, "上传请求超过大小限制")
    body_chunks = []
    received_bytes = 0
    async for chunk in request.stream():
        received_bytes += len(chunk)
        if received_bytes > request_limit:
            raise HTTPException(413, "上传请求超过大小限制")
        body_chunks.append(chunk)
    body = b"".join(body_chunks)
    body_sent = False

    async def replay_receive():
        nonlocal body_sent
        if body_sent:
            return {"type": "http.disconnect"}
        body_sent = True
        return {"type": "http.request", "body": body, "more_body": False}

    request = Request(request.scope, receive=replay_receive)
    form_or_file = None
    body_json = {}

    if "multipart" in content_type or "application/x-www-form-urlencoded" in content_type:
        form_or_file = await request.form(
            max_files=1, max_fields=4, max_part_size=request_limit
        )
    elif "application/json" in content_type:
        try:
            body_json = await request.json()
        except HTTPException:
            raise
        except Exception:
            body_json = {}
    else:
        # 兜底：先试 form 再试 json，最宽松
        try:
            form_or_file = await request.form(
                max_files=1, max_fields=4, max_part_size=request_limit
            )
        except HTTPException:
            raise
        except Exception:
            try: body_json = await request.json()
            except Exception: pass

    # 从 form 或 json 里提取三个字段
    async def _raw(name):
        if form_or_file is not None:
            val = form_or_file.get(name)
            if val is None:
                return None
            if hasattr(val, "filename") and hasattr(val, "read"):
                if name == "file":
                    return val   # 这是真正的上传文件
                # force/source_path 也被 TestClient 当成 UploadFile 传进来了：
                #   filename 会是 "upload"，content 才是真正的值
                # 读一下它的 content（一般只有几个字节，比如 b"true"）
                try:
                    raw = await val.read()
                    return raw.decode("utf-8").strip()
                except Exception:
                    return None
            return val
        return body_json.get(name)

    file_obj = None
    if form_or_file is not None:
        file_obj = form_or_file.get("file")   # 这是 UploadFile（正确）
    source_path = await _raw("source_path")
    force_raw = await _raw("force")

    def _parse_force(raw) -> bool:
        if raw is None or raw is False or raw == "": return False
        if raw is True: return True
        return str(raw).lower() in ("true", "1", "yes", "on")

    force_bool = _parse_force(force_raw)

    # --- 1. zip 上传（multipart） ----------------------------------------
    if file_obj is not None and getattr(file_obj, "filename", None):
        if not (file_obj.filename.endswith(".zip") or file_obj.filename.endswith(".whl")):
            raise HTTPException(400, "只支持 .zip / .whl 包")
        if getattr(file_obj, "size", 0) > MAX_UPLOAD_BYTES:
            await file_obj.close()
            raise HTTPException(413, "上传文件超过大小限制")
        try:
            content = await file_obj.read()
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(400, f"上传读取失败：{exc}")
        finally:
            await file_obj.close()
        source, temp_root = await asyncio.to_thread(_unzip_to_temp, content)
        try:
            manifest = await asyncio.to_thread(_install_extracted, pm, source, force=force_bool)
        finally:
            await asyncio.to_thread(shutil.rmtree, temp_root, ignore_errors=True)
        return {"installed": True, "plugin": pm.get(manifest.id), "source": "upload"}

    # --- 2. 从路径安装 ---------------------------------------------------
    sp = source_path or body_json.get("source_path")
    if sp:
        source = Path(sp)
        if not source.exists():
            raise HTTPException(404, f"路径不存在: {source}")
        manifest = await asyncio.to_thread(_install_path, pm, source, force=force_bool)
        return {"installed": True, "plugin": pm.get(manifest.id), "source": "path"}

    raise HTTPException(400, "需要 zip 文件上传或 source_path")


def _unzip_to_temp(content: bytes) -> tuple[Path, Path]:
    """把 zip bytes 解压到临时目录，返回 (插件目录, 待清理的临时根目录)。

    zip 里可以直接放 manifest.json / plugin.py，也可以放 plugin_id/ 子目录。
    """
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "上传文件超过大小限制")
    tmp = Path(tempfile.mkdtemp(prefix="pfx-install-"))
    try:
        extract_zip(
            content,
            tmp,
            max_upload_bytes=MAX_UPLOAD_BYTES,
            max_extracted_bytes=MAX_EXTRACTED_BYTES,
            max_archive_files=MAX_ARCHIVE_FILES,
        )
    except ArchiveLimitError as exc:
        shutil.rmtree(tmp, ignore_errors=True)
        raise HTTPException(413, str(exc)) from exc
    except (zipfile.BadZipFile, OSError, RuntimeError, ValueError, EOFError, NotImplementedError) as exc:
        shutil.rmtree(tmp, ignore_errors=True)
        raise HTTPException(400, f"不是有效的 zip 包：{exc}") from exc

    # 如果 tmp/manifest.json 在根 → 直接用 tmp；
    # 如果 tmp/<pkg>/manifest.json 在根 → 用 tmp/<pkg>
    if (tmp / "manifest.json").is_file():
        return tmp, tmp
    children = [p for p in tmp.iterdir() if p.is_dir()]
    if len(children) == 1 and (children[0] / "manifest.json").is_file():
        return children[0], tmp
    shutil.rmtree(tmp, ignore_errors=True)
    raise HTTPException(400, "zip 里找不到 manifest.json")


def _install_extracted(pm, source: Path, *, force: bool):
    """校验 manifest 后交给 PluginManager 统一完成安装、加载与登记回调。"""
    import json as _json
    from plugin_host.spec import PluginManifest

    mf = source / "manifest.json"
    if not mf.is_file():
        raise HTTPException(400, "manifest.json 缺失")
    try:
        manifest = PluginManifest.from_dict(_json.loads(mf.read_text(encoding="utf-8")))
    except (OSError, TypeError, ValueError) as exc:
        raise HTTPException(400, f"manifest.json 无效: {exc}") from exc

    target = pm._plugin_dir / manifest.id
    same_path = source.resolve() == target.resolve()
    if target.exists() and not force:
        raise HTTPException(409, f"插件 {manifest.id} 已存在，加 force=true 覆盖")
    if same_path:
        if manifest.id not in pm.entries:
            raise HTTPException(409, f"插件 {manifest.id} 尚未加载，不能就地覆盖")
        try:
            return pm.replace(source)
        except PluginLoadError as exc:
            raise HTTPException(400, str(exc)) from exc
    if manifest.id in pm.entries:
        try:
            return pm.replace(source)
        except PluginLoadError as exc:
            raise HTTPException(400, str(exc)) from exc
    return pm.install(source)


def _install_path(pm, source: Path, *, force: bool):
    try:
        source.resolve().relative_to(pm._plugin_dir.resolve())
    except (OSError, ValueError):
        raise HTTPException(403, "source_path escapes the managed plugin directory")
    if source.suffix == ".zip":
        if source.stat().st_size > MAX_UPLOAD_BYTES:
            raise HTTPException(413, "上传文件超过大小限制")
        content = source.read_bytes()
        extracted, temp_root = _unzip_to_temp(content)
        try:
            return _install_extracted(pm, extracted, force=force)
        finally:
            shutil.rmtree(temp_root, ignore_errors=True)
    if not source.exists():
        raise HTTPException(404, f"路径不存在: {source}")
    return _install_extracted(pm, source, force=force)


# ---------------------------------------------------------------------------
# uninstall / enable / disable / reload
# ---------------------------------------------------------------------------

@router.delete("/{plugin_id}")
def uninstall_plugin(plugin_id: str, request: Request, force: bool = False) -> dict[str, Any]:
    _require_admin(request)
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured")
    entry = pm.entries.get(plugin_id)
    if entry is None:
        raise HTTPException(404, f"plugin {plugin_id} 未安装")
    if entry.status == "enabled" and not force:
        raise HTTPException(
            409, f"插件 {plugin_id} 还在运行中，先停用或传 ?force=true 强制卸载"
        )
    try:
        pm.uninstall(plugin_id)
    except KeyError:
        raise HTTPException(404, f"plugin {plugin_id} 未安装")
    return {"uninstalled": True, "plugin_id": plugin_id}


@router.post("/{plugin_id}/enable")
def enable_plugin(plugin_id: str, request: Request) -> dict[str, Any]:
    _require_admin(request)
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured")
    try:
        pm.enable(plugin_id)
    except KeyError:
        raise HTTPException(404, f"plugin {plugin_id} 未安装")
    except RuntimeError as exc:
        raise HTTPException(400, str(exc))
    return pm.get(plugin_id) or {}


@router.post("/{plugin_id}/disable")
def disable_plugin(plugin_id: str, request: Request) -> dict[str, Any]:
    _require_admin(request)
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured")
    try:
        pm.disable(plugin_id)
    except KeyError:
        raise HTTPException(404, f"plugin {plugin_id} 未安装")
    return pm.get(plugin_id) or {}


@router.post("/{plugin_id}/reload")
def reload_plugin(plugin_id: str, request: Request) -> dict[str, Any]:
    _require_admin(request)
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured")
    try:
        pm.reload(plugin_id)
    except KeyError:
        raise HTTPException(404, f"plugin {plugin_id} 未安装")
    except PluginLoadError as exc:
        raise HTTPException(400, str(exc)) from exc
    return pm.get(plugin_id) or {}


# ---------------------------------------------------------------------------
# panel 静态文件
# ---------------------------------------------------------------------------

@router.get("/{plugin_id}/panel/{panel_path:path}")
def get_panel(plugin_id: str, panel_path: str, request: Request):
    """动态文件返回 web-panel 插件的静态资源（宿主也可能走 FastAPI mount）。"""
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured")
    entry = pm._entries.get(plugin_id)
    if entry is None or "web-panel" not in entry.manifest.caps:
        raise HTTPException(404, "plugin or panel not found")
    from fastapi.responses import FileResponse
    panel_dir_name = entry.manifest.panel_path or "panel"
    try:
        plugin_root = entry.plugin_dir.resolve()
        panel_root = (entry.plugin_dir / panel_dir_name).resolve()
        panel_root.relative_to(plugin_root)
        target = (panel_root / panel_path).resolve()
        target.relative_to(panel_root)
    except (OSError, ValueError):
        raise HTTPException(403, "path escape")
    if not target.is_file():
        raise HTTPException(404, "file not found")
    return FileResponse(str(target), media_type="application/javascript" if target.suffix == ".js" else None)


# ---------------------------------------------------------------------------
# frontend hooks 静态文件（caps 里带 web-panel 的插件，manifest.frontend_hooks 声明的 hook.js）
# ---------------------------------------------------------------------------

@router.get("/{plugin_id}/hooks/{hook_name}.js")
def get_hook(plugin_id: str, hook_name: str, request: Request):
    """serve {plugin_dir}/hooks/{hook_name}.js — 前端 workbench boot 时动态 import。"""
    pm = getattr(request.app.state, "plugin_manager", None)
    if pm is None:
        raise HTTPException(503, "plugin_manager not configured")
    entry = pm._entries.get(plugin_id)
    if entry is None:
        raise HTTPException(404, "plugin not found")
    target = entry.plugin_dir / "hooks" / f"{hook_name}.js"
    # 安全：resolve 后必须仍在 plugin_dir 下（防 symlink 穿越）
    try:
        target_resolved = target.resolve()
        target_resolved.relative_to(entry.plugin_dir.resolve())
    except Exception:
        raise HTTPException(403, "path escape")
    if not target_resolved.is_file():
        raise HTTPException(404, "hook not found")
    from fastapi.responses import FileResponse
    return FileResponse(str(target_resolved), media_type="application/javascript")
