"""插件动态加载器 — importlib 热加载 + 卸载。"""

from __future__ import annotations

import importlib
import io
import json
import logging
import shutil
import stat
import sys
import tempfile
import traceback
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .spec import PluginManifest

LOG = logging.getLogger("plugin_host.loader")

MAX_UPLOAD_BYTES = 10 * 1024 * 1024
MAX_EXTRACTED_BYTES = 50 * 1024 * 1024
MAX_ARCHIVE_FILES = 1000


class ArchiveLimitError(ValueError):
    pass


def extract_zip(
    content: bytes,
    root: Path,
    *,
    max_upload_bytes: int = MAX_UPLOAD_BYTES,
    max_extracted_bytes: int = MAX_EXTRACTED_BYTES,
    max_archive_files: int = MAX_ARCHIVE_FILES,
) -> None:
    if len(content) > max_upload_bytes:
        raise ArchiveLimitError("插件包超过大小限制")
    root = root.resolve()
    extracted_bytes = 0
    with zipfile.ZipFile(io.BytesIO(content)) as archive:
        members = archive.infolist()
        if len(members) > max_archive_files:
            raise ArchiveLimitError("插件包文件数超过限制")
        if sum(member.file_size for member in members) > max_extracted_bytes:
            raise ArchiveLimitError("插件包解压后超过大小限制")
        for member in members:
            if "\\" in member.filename or stat.S_ISLNK(member.external_attr >> 16):
                raise ValueError("插件包不能包含符号链接或反斜杠路径")
            target = (root / member.filename).resolve()
            target.relative_to(root)
            if member.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(member) as source, target.open("wb") as destination:
                while chunk := source.read(64 * 1024):
                    extracted_bytes += len(chunk)
                    if extracted_bytes > max_extracted_bytes:
                        raise ArchiveLimitError("插件包解压后超过大小限制")
                    destination.write(chunk)


@dataclass
class LoadedPlugin:
    manifest: PluginManifest
    plugin_dir: Path
    instance: Any
    module_name: str


class PluginLoadError(Exception):
    def __init__(self, message: str, *, plugin_id: str | None = None, trace: str = "") -> None:
        super().__init__(message)
        self.plugin_id = plugin_id
        self.trace = trace


def scan(plugin_dir: Path) -> list[tuple[Path, PluginManifest]]:
    results: list[tuple[Path, PluginManifest]] = []
    if not plugin_dir.is_dir():
        LOG.warning("插件目录不存在，跳过扫描: %s", plugin_dir)
        return results
    for entry in sorted(plugin_dir.iterdir()):
        if entry.name.startswith(".") or entry.name == "__pycache__" or entry.is_symlink():
            continue
        if entry.is_dir():
            mf = entry / "manifest.json"
            if not mf.is_file():
                continue
            try:
                manifest = PluginManifest.from_dict(json.loads(mf.read_text(encoding="utf-8")))
            except Exception as exc:  # noqa: BLE001
                LOG.warning("manifest.json 解析失败 %s: %s", mf, exc)
                continue
            results.append((entry, manifest))
        elif entry.suffix == ".zip":
            target = plugin_dir / ".unzipped" / entry.stem
            temporary: Path | None = None
            try:
                if entry.stem in (".", ".."):
                    raise ValueError("zip 文件名不能作为解压目录名")
                unzipped = plugin_dir / ".unzipped"
                if unzipped.is_symlink() or target.is_symlink():
                    raise ValueError("zip 解压目录不能是符号链接")
                if entry.stat().st_size > MAX_UPLOAD_BYTES:
                    raise ArchiveLimitError("插件包超过大小限制")
                temporary = Path(tempfile.mkdtemp(prefix=f".{entry.stem}-", dir=plugin_dir))
                extract_zip(
                    entry.read_bytes(),
                    temporary,
                    max_upload_bytes=MAX_UPLOAD_BYTES,
                    max_extracted_bytes=MAX_EXTRACTED_BYTES,
                    max_archive_files=MAX_ARCHIVE_FILES,
                )
                mf = temporary / "manifest.json"
                if not mf.is_file():
                    continue
                manifest = PluginManifest.from_dict(json.loads(mf.read_text(encoding="utf-8")))
                unzipped.mkdir(exist_ok=True)
                if unzipped.is_symlink() or target.is_symlink():
                    raise ValueError("zip 解压目录不能是符号链接")
                backup: Path | None = None
                if target.exists():
                    backup = Path(tempfile.mkdtemp(prefix=f".{entry.stem}-backup-", dir=unzipped))
                    backup.rmdir()
                    target.rename(backup)
                try:
                    temporary.rename(target)
                except Exception:
                    if backup is not None:
                        backup.rename(target)
                        backup = None
                    raise
                temporary = None
                if backup is not None:
                    shutil.rmtree(backup, ignore_errors=True)
                results.append((target, manifest))
            except Exception as exc:  # noqa: BLE001
                LOG.warning("zip 包解压/解析失败 %s: %s", entry, exc)
                continue
            finally:
                if temporary is not None:
                    shutil.rmtree(temporary, ignore_errors=True)
    return results


def load(plugin_dir: Path, manifest: PluginManifest) -> LoadedPlugin:
    """按 manifest.entry 动态导入并实例化。

    关键设计：给每个插件一个**唯一的模块名** (`_plugin_<safe_id>_<module_name>`)，
    避免三个插件都叫 `plugin:create_plugin` 时 importlib 缓存串台。
    """
    if ":" not in manifest.entry:
        raise PluginLoadError(
            f"entry 格式错，应为 'module:factory_fn'，收到 {manifest.entry!r}",
            plugin_id=manifest.id,
        )
    module_path, factory_name = manifest.entry.split(":", 1)

    try:
        plugin_root = plugin_dir.resolve()
        module_file = (plugin_dir / (module_path + ".py")).resolve()
        init_file = (plugin_dir / module_path / "__init__.py").resolve()
        module_file.relative_to(plugin_root)
        init_file.relative_to(plugin_root)
    except (OSError, ValueError) as exc:
        raise PluginLoadError(
            f"entry {manifest.entry!r} 的模块路径不能逃出插件目录",
            plugin_id=manifest.id,
        ) from exc

    str_dir = str(plugin_dir)
    path_inserted = str_dir not in sys.path
    if path_inserted:
        sys.path.insert(0, str_dir)

    # 构造唯一模块名：_plugin_com_example_foo_plugin
    safe_id = manifest.id.replace(".", "_").replace("-", "_")
    unique_module_name = f"_plugin_{safe_id}_{module_path}"

    try:
        # 强制从 plugin_dir/module_path.py（或 package）加载，不给 importlib 复用缓存的机会
        if module_file.is_file():
            spec = importlib.util.spec_from_file_location(unique_module_name, str(module_file))
        elif init_file.is_file():
            spec = importlib.util.spec_from_file_location(
                unique_module_name, str(init_file), submodule_search_locations=[str(init_file.parent)]
            )
        else:
            raise PluginLoadError(
                f"找不到 {module_path}.py 或 {module_path}/__init__.py in {plugin_dir}",
                plugin_id=manifest.id,
            )
        if spec is None:
            raise PluginLoadError(f"importlib 无法为 {module_path} 生成 spec", plugin_id=manifest.id)

        # 清掉可能残留的同名模块（unload 没调过时防炸）
        sys.modules.pop(unique_module_name, None)
        importlib.invalidate_caches()

        module = importlib.util.module_from_spec(spec)
        sys.modules[unique_module_name] = module
        spec.loader.exec_module(module)

        factory = getattr(module, factory_name, None)
        if factory is None or not callable(factory):
            raise PluginLoadError(
                f"{module_path} 里找不到可调用的工厂函数 {factory_name!r}",
                plugin_id=manifest.id,
            )
        instance = factory()
        if instance is None:
            raise PluginLoadError(
                f"{manifest.id}:{manifest.version} 的工厂返回了 None",
                plugin_id=manifest.id,
            )
    except PluginLoadError:
        raise
    except (Exception, SystemExit) as exc:  # noqa: BLE001
        raise PluginLoadError(
            f"加载 {manifest.id}:{manifest.version} 失败: {type(exc).__name__}: {exc}",
            plugin_id=manifest.id, trace=traceback.format_exc(),
        ) from exc
    finally:
        if path_inserted and str_dir in sys.path:
            sys.path.remove(str_dir)

    return LoadedPlugin(
        manifest=manifest, plugin_dir=plugin_dir, instance=instance, module_name=unique_module_name,
    )


def unload(loaded: LoadedPlugin) -> None:
    prefix = loaded.module_name.split(".")[0]
    to_remove = [
        name for name in list(sys.modules)
        if name == loaded.module_name or name.startswith(prefix + ".")
    ]
    for name in to_remove:
        sys.modules.pop(name, None)
    importlib.invalidate_caches()
    import gc
    gc.collect()
    LOG.info("已卸载 %s（移除 %d 个模块）", loaded.manifest.id, len(to_remove))
