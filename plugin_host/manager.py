"""PluginManager — 跨宿主插件热插拔总入口。

架构变化（关键）：PluginManager **不 import 任何宿主内部模块**。
宿主在构造 PluginManager 时传入 HookSlots 里的 callbacks，管理器只调用这些 callbacks。

HookSlots 里的每条 hook 都是可选的 —— 宿主按自己的需求传。例如：
- rftrack：rule_enable / rule_disable → 改 IMPLEMENTATIONS； after_toggle → PluginRuntime.refresh()
- gateway-agent：event_subscribe / event_unsubscribe → EventBus
- site-server：panel_mount / panel_unmount → FastAPI StaticFiles mount

生命周期状态机：
    INSTALLED → LOADED ⇄ ENABLED ⇄ DISABLED → BROKEN（终态）
"""

from __future__ import annotations

import logging
import shutil
import tempfile
import threading
from dataclasses import dataclass, field
from enum import Enum
from functools import wraps
from pathlib import Path
from typing import Any, Callable

from . import loader, isolation
from .capabilities import (
    ActionPlugin, DataSourcePlugin, EventHandlerPlugin, RulePlugin,
)
from .loader import LoadedPlugin, PluginLoadError
from .spec import PluginManifest

LOG = logging.getLogger("plugin_host.manager")


def _locked(method):
    @wraps(method)
    def call(self, *args, **kwargs):
        with self._lock:
            return method(self, *args, **kwargs)
    return call


class PluginStatus(str, Enum):
    INSTALLED = "installed"      # 包在 plugin_dir 里，还没 load()
    LOADED = "loaded"            # importlib 加载并实例化成功
    ENABLED = "enabled"          # 已挂到宿主钩子
    DISABLED = "disabled"        # 曾启用但钩子被摘掉（实例仍在内存）
    BROKEN = "broken"            # load 或启用时崩了


# ---------------------------------------------------------------------------
# HookSlots —— 宿主传给 PluginManager 的 callbacks 集合（全部可选）
# ---------------------------------------------------------------------------

@dataclass
class HookSlots:
    """宿主传给 PluginManager 的钩子集合。

    每个 hook 都是可选的 —— 宿主按自己的需求传 None 即可。
    PluginManager 只在对应时机调非 None 的 hook。
    """

    # rule 插件启用/停用（rftrack 注入 IMPLEMENTATIONS）
    rule_enable: Callable[[str, Any, dict[str, Any]], None] | None = None
    #   签名: (plugin_id, instance, extra) -> None   extra 含 factory 等
    rule_disable: Callable[[str], None] | None = None
    #   签名: (plugin_id) -> None

    # event-handler / action 插件：宿主的事件总线
    event_subscribe: Callable[[str, str, Callable], None] | None = None
    #   签名: (plugin_id, event_type, handler) -> None
    event_unsubscribe: Callable[[str, str, Callable], None] | None = None

    # data-source 插件的 start/stop
    datasource_start: Callable[[str, Any], None] | None = None
    datasource_stop: Callable[[str, Any], None] | None = None

    # web-panel 插件的静态资源挂载
    panel_mount: Callable[[str, Path], str | None] | None = None
    #   签名: (plugin_id, panel_dir) -> mount_path  宿主返回挂载路径
    panel_unmount: Callable[[str, str], None] | None = None
    #   签名: (plugin_id, mount_path) -> None

    # 启用/停用之后的通用回调（宿主做 PluginRuntime.refresh() 等）
    after_toggle: Callable[[str, bool], None] | None = None
    #   签名: (plugin_id, enabled) -> None

    # 安装/卸载后的登记回调；卸载不要求宿主删除历史行。
    after_install: Callable[[PluginManifest], None] | None = None
    after_uninstall: Callable[[str], None] | None = None


# ---------------------------------------------------------------------------
# PluginEntry —— 单个插件的运行时注册表条目
# ---------------------------------------------------------------------------

@dataclass
class PluginEntry:
    manifest: PluginManifest
    plugin_dir: Path
    status: PluginStatus = PluginStatus.INSTALLED
    loaded: LoadedPlugin | None = None
    last_error: str | None = None
    enabled_at: str | None = None
    disabled_at: str | None = None
    hooks_registered: list[str] = field(default_factory=list)
    # 挂给宿主的对象引用，disable/reload 时原样传回去
    extra: dict[str, Any] = field(default_factory=dict)


# ---------------------------------------------------------------------------
# PluginManager
# ---------------------------------------------------------------------------

class PluginManager:
    """跨宿主插件热插拔管理器。

    构造参数：
        plugin_dir:  插件包存放目录
        hooks:       HookSlots —— 宿主传入的 callbacks（可全 None）
        enabled_ids: 恢复启用的 plugin_id 集合（来自配置/上次状态）
        runtime:     向后兼容别名（等效于 hooks.after_toggle）
    """

    def __init__(
        self,
        plugin_dir: Path,
        hooks: HookSlots | None = None,
        *,
        enabled_ids: set[str] | None = None,
        runtime: Any = None,  # 向后兼容 rftrack PluginRuntime.refresh
    ) -> None:
        self._plugin_dir = plugin_dir
        self._hooks = hooks or HookSlots()
        self._enabled_ids: set[str] = set(enabled_ids or ())
        # 向后兼容：旧调用方可能传 runtime=PluginRuntime
        if runtime is not None and self._hooks.after_toggle is None:
            def _after_toggle(_pid: str, _enabled: bool, _rt=runtime) -> None:
                try:
                    _rt.refresh()
                except Exception:  # noqa: BLE001
                    LOG.debug("runtime.refresh() 失败（可能数据库没迁）", exc_info=True)
            self._hooks.after_toggle = _after_toggle

        self._entries: dict[str, PluginEntry] = {}
        self._guard: isolation.RestrictedImporter | None = None
        self._lock = threading.RLock()
        self._plugin_dir.mkdir(parents=True, exist_ok=True)

    # --- bootstrap / shutdown -----------------------------------------------

    @_locked
    def bootstrap(
        self,
        packages: list[tuple[Path, PluginManifest]] | None = None,
        enabled_ids: set[str] | None = None,
    ) -> None:
        """启动时调一次：扫描 → load → 恢复启用。"""
        if enabled_ids is not None:
            self._enabled_ids = set(enabled_ids)
        for d, m in packages if packages is not None else loader.scan(self._plugin_dir):
            self._entries[m.id] = PluginEntry(manifest=m, plugin_dir=d)

        for entry in list(self._entries.values()):
            self._do_load(entry)

        for pid in list(self._enabled_ids):
            entry = self._entries.get(pid)
            if entry is None:
                LOG.warning("配置里启用了不存在的插件 %s，跳过", pid)
                continue
            if entry.status == PluginStatus.BROKEN:
                self._enabled_ids.discard(pid)
                if self._hooks.after_toggle is not None:
                    self._hooks.after_toggle(pid, False)
                continue
            try:
                self._do_enable(entry)
            except Exception as exc:
                entry.status = PluginStatus.BROKEN
                entry.last_error = str(exc)
                self._enabled_ids.discard(pid)
                LOG.error("插件 %s 启用失败，已隔离: %s", pid, exc)
                if self._hooks.after_toggle is not None:
                    self._hooks.after_toggle(pid, False)

        LOG.info(
            "PluginManager bootstrap: %d packages (%d enabled, %d broken)",
            len(self._entries),
            sum(1 for e in self._entries.values() if e.status == PluginStatus.ENABLED),
            sum(1 for e in self._entries.values() if e.status == PluginStatus.BROKEN),
        )

    @_locked
    def shutdown(self) -> None:
        """关闭时调一次。"""
        for entry in list(self._entries.values()):
            if entry.status == PluginStatus.ENABLED:
                self._do_disable(entry, notify=False)
            if entry.loaded is not None:
                loader.unload(entry.loaded)
                entry.loaded = None
                entry.status = PluginStatus.INSTALLED
        if self._guard is not None:
            self._guard.uninstall()
            self._guard = None

    # --- install / uninstall ------------------------------------------------

    @_locked
    def install(self, source: Path) -> PluginManifest:
        """安装一个插件包（目录型）。"""
        import json as _json
        mf_file = source / "manifest.json"
        if not source.is_dir() or not mf_file.is_file():
            raise ValueError(f"目录型插件需要 manifest.json: {source}")
        manifest = PluginManifest.from_dict(_json.loads(mf_file.read_text(encoding="utf-8")))
        if manifest.id in self._entries:
            raise ValueError(f"插件 {manifest.id} 已安装，请先卸载")

        target = self._plugin_dir / manifest.id
        if target.exists():
            shutil.rmtree(target)
        shutil.copytree(source, target)

        entry = PluginEntry(manifest=manifest, plugin_dir=target)
        self._entries[manifest.id] = entry
        self._do_load(entry)
        if self._hooks.after_install is not None:
            self._hooks.after_install(manifest)
        return manifest

    @_locked
    def replace(self, source: Path) -> PluginManifest:
        """暂存并加载新版本，成功后才替换旧目录；失败时恢复旧实例与启用状态。"""
        import json as _json

        mf_file = source / "manifest.json"
        if not source.is_dir() or not mf_file.is_file():
            raise ValueError(f"目录型插件需要 manifest.json: {source}")
        manifest = PluginManifest.from_dict(_json.loads(mf_file.read_text(encoding="utf-8")))
        old = self._entries.get(manifest.id)
        if old is None:
            return self.install(source)

        target = self._plugin_dir / manifest.id
        was_enabled = old.status == PluginStatus.ENABLED
        original_dir = old.plugin_dir
        original_enabled_at = old.enabled_at
        original_disabled_at = old.disabled_at
        staging_root = Path(tempfile.mkdtemp(prefix=f".{manifest.id}-stage-", dir=self._plugin_dir))
        staging = staging_root / "package"
        candidate = PluginEntry(manifest=manifest, plugin_dir=staging)
        backup: Path | None = None
        swapped = False
        try:
            shutil.copytree(source, staging)
            if was_enabled:
                self._do_disable(old, notify=False)
            if old.loaded is not None:
                loader.unload(old.loaded)
                old.loaded = None
            old.status = PluginStatus.INSTALLED
            old.extra = {}

            if target.exists():
                backup = Path(tempfile.mkdtemp(prefix=f".{manifest.id}-backup-", dir=self._plugin_dir))
                backup.rmdir()
                target.rename(backup)
            staging.rename(target)
            swapped = True
            candidate.plugin_dir = target
            self._entries[manifest.id] = candidate
            self._do_load(candidate)
            if candidate.status == PluginStatus.BROKEN:
                raise PluginLoadError(candidate.last_error or "插件加载失败", plugin_id=manifest.id)
            if was_enabled:
                self._do_enable(candidate)
            if self._hooks.after_install is not None:
                self._hooks.after_install(manifest)
        except (Exception, SystemExit):
            if candidate.status == PluginStatus.ENABLED:
                try:
                    self._do_disable(candidate, notify=False)
                except (Exception, SystemExit):
                    LOG.exception("插件 %s 新版停用回滚失败", manifest.id)
            if candidate.loaded is not None:
                try:
                    loader.unload(candidate.loaded)
                except (Exception, SystemExit):
                    LOG.exception("插件 %s 新版卸载回滚失败", manifest.id)
                candidate.loaded = None
            if swapped:
                shutil.rmtree(target, ignore_errors=True)
            if backup is not None:
                try:
                    backup.rename(target)
                    backup = None
                except (Exception, SystemExit):
                    LOG.exception("插件 %s 旧目录恢复失败，保留备份 %s", manifest.id, backup)
                    original_dir = backup
            self._entries[manifest.id] = old
            old.plugin_dir = original_dir
            old.loaded = None
            old.status = PluginStatus.INSTALLED
            old.enabled_at = original_enabled_at
            old.disabled_at = original_disabled_at
            old.extra = {}
            try:
                self._do_load(old)
            except (Exception, SystemExit):
                LOG.exception("插件 %s 旧包加载恢复失败", manifest.id)
            if old.status == PluginStatus.LOADED:
                if self._hooks.after_install is not None:
                    try:
                        self._hooks.after_install(old.manifest)
                    except (Exception, SystemExit):
                        LOG.exception("插件 %s 旧登记恢复失败", manifest.id)
                if was_enabled:
                    try:
                        self._do_enable(old, notify=False)
                    except (Exception, SystemExit):
                        LOG.exception("插件 %s 旧运行时恢复失败", manifest.id)
                    else:
                        if self._hooks.after_toggle is not None:
                            try:
                                self._hooks.after_toggle(old.manifest.id, True)
                            except (Exception, SystemExit):
                                LOG.exception("插件 %s 旧启用通知恢复失败", manifest.id)
            raise
        else:
            if backup is not None:
                shutil.rmtree(backup, ignore_errors=True)
        finally:
            shutil.rmtree(staging_root, ignore_errors=True)

        return manifest

    @_locked
    def uninstall(self, plugin_id: str) -> None:
        entry = self._entries.get(plugin_id)
        if entry is None:
            raise KeyError(f"未找到插件 {plugin_id}")
        if entry.status == PluginStatus.ENABLED:
            self._do_disable(entry)
        if entry.loaded is not None:
            loader.unload(entry.loaded)
        if entry.plugin_dir.is_dir():
            shutil.rmtree(entry.plugin_dir, ignore_errors=True)
        self._entries.pop(plugin_id, None)
        self._enabled_ids.discard(plugin_id)
        if self._hooks.after_uninstall is not None:
            self._hooks.after_uninstall(plugin_id)

    # --- enable / disable / reload -----------------------------------------

    @_locked
    def enable(self, plugin_id: str) -> PluginEntry:
        entry = self._entries.get(plugin_id)
        if entry is None:
            raise KeyError(f"未找到插件 {plugin_id}")
        if entry.status == PluginStatus.ENABLED:
            return entry
        if entry.status == PluginStatus.BROKEN:
            raise RuntimeError(f"插件 {plugin_id} 处于 BROKEN，无法启用")
        self._do_enable(entry)
        return entry

    @_locked
    def disable(self, plugin_id: str) -> PluginEntry:
        entry = self._entries.get(plugin_id)
        if entry is None:
            raise KeyError(f"未找到插件 {plugin_id}")
        self._do_disable(entry)
        return entry

    @_locked
    def reload(self, plugin_id: str) -> PluginEntry:
        """热重载：disable → unload → load → enable（如果原来 enabled）。"""
        entry = self._entries.get(plugin_id)
        if entry is None:
            raise KeyError(f"未找到插件 {plugin_id}")
        was_enabled = entry.status == PluginStatus.ENABLED
        if was_enabled:
            self._do_disable(entry, notify=False)
        if entry.loaded is not None:
            loader.unload(entry.loaded)
            entry.loaded = None
            entry.status = PluginStatus.INSTALLED
            entry.extra = {}
        self._do_load(entry)
        if entry.status == PluginStatus.BROKEN:
            if was_enabled and self._hooks.after_toggle is not None:
                self._hooks.after_toggle(entry.manifest.id, False)
            raise PluginLoadError(entry.last_error or "插件加载失败", plugin_id=entry.manifest.id)
        if was_enabled:
            self._do_enable(entry)
        if self._hooks.after_install is not None:
            self._hooks.after_install(entry.manifest)
        return entry

    # --- 查询 ---------------------------------------------------------------

    @_locked
    def list(self) -> list[dict[str, Any]]:
        return [
            self._serialize(e) for e in sorted(self._entries.values(), key=lambda e: e.manifest.id)
        ]

    @_locked
    def get(self, plugin_id: str) -> dict[str, Any] | None:
        entry = self._entries.get(plugin_id)
        return self._serialize(entry) if entry else None

    @property
    def enabled_ids(self) -> set[str]:
        return {e.manifest.id for e in self._entries.values() if e.status == PluginStatus.ENABLED}

    @property
    def entries(self) -> dict[str, PluginEntry]:
        return dict(self._entries)

    # --- 内部 ---------------------------------------------------------------

    def _do_load(self, entry: PluginEntry) -> None:
        extra_allowed = ()
        if "network:out" in entry.manifest.permissions:
            extra_allowed = ("urllib", "http", "ssl")

        guard = None
        if entry.manifest.sandbox == "inproc":
            guard = isolation.RestrictedImporter(extra_allowed=extra_allowed)
            guard.install()

        try:
            loaded = loader.load(entry.plugin_dir, entry.manifest)
            entry.loaded = loaded
            entry.status = PluginStatus.LOADED
            entry.last_error = None
        except PluginLoadError as exc:
            entry.status = PluginStatus.BROKEN
            entry.last_error = str(exc)
            LOG.error("插件 %s 加载失败: %s", entry.manifest.id, exc)
        finally:
            if guard is not None:
                guard.uninstall()

    def _do_enable(self, entry: PluginEntry, *, notify: bool = True) -> None:
        if entry.status not in (PluginStatus.LOADED, PluginStatus.DISABLED):
            raise RuntimeError(f"插件 {entry.manifest.id} 状态 {entry.status} 无法启用")
        assert entry.loaded is not None
        inst = entry.loaded.instance
        hooks = self._hooks
        pid = entry.manifest.id

        registered: list[str] = []
        undo: list[Callable[[], None]] = []
        previous_status = entry.status

        try:
            # rule 插件
            if "rule" in entry.manifest.caps and hooks.rule_enable is not None:
                if isinstance(inst, RulePlugin):
                    # 构造单例工厂 —— 宿主（rftrack）拿到后调 factory() 返回同一个实例
                    instance_ref = [inst]
                    def factory(_ref=instance_ref):
                        return _ref[0]
                    factory.CONFIG_KEYS = tuple(getattr(inst, "CONFIG_KEYS", ()))
                    factory.stats = lambda: instance_ref[0].stats()

                    extra = {"factory": factory, "instance_ref": instance_ref}
                    entry.extra["instance_ref"] = instance_ref
                    hooks.rule_enable(pid, factory, extra)
                    registered.append(f"rule:{pid}")
                    if hooks.rule_disable is not None:
                        undo.append(lambda: hooks.rule_disable(pid))

            # event-handler / action 插件
            if hooks.event_subscribe is not None:
                for capability, cls in (("event-handler", EventHandlerPlugin), ("action", ActionPlugin)):
                    if capability in entry.manifest.caps and isinstance(inst, cls):
                        for evt in inst.subscribes:
                            handler = (
                                inst.handle if cls is EventHandlerPlugin else inst.execute
                            )
                            hooks.event_subscribe(pid, evt, handler)
                            registered.append(f"{capability}:{evt}")
                            if hooks.event_unsubscribe is not None:
                                undo.append(lambda evt=evt, handler=handler: hooks.event_unsubscribe(pid, evt, handler))

            # data-source 插件
            if "data-source" in entry.manifest.caps and hooks.datasource_start is not None:
                if isinstance(inst, DataSourcePlugin):
                    hooks.datasource_start(pid, inst)
                    registered.append("datasource:start")
                    if hooks.datasource_stop is not None:
                        undo.append(lambda: hooks.datasource_stop(pid, inst))

            # web-panel 插件
            if "web-panel" in entry.manifest.caps and hooks.panel_mount is not None:
                panel_dir_name = entry.manifest.panel_path or "panel"
                panel_dir = entry.plugin_dir / panel_dir_name
                if panel_dir.is_dir():
                    mount_path = hooks.panel_mount(pid, panel_dir)
                    if mount_path:
                        entry.extra["panel_mount"] = mount_path
                        registered.append(f"panel:{mount_path}")
                        if hooks.panel_unmount is not None:
                            undo.append(lambda: hooks.panel_unmount(pid, mount_path))
                else:
                    LOG.warning(
                        "插件 %s 声明了 web-panel 但 %s 目录不存在", pid, panel_dir
                    )

            entry.hooks_registered = registered
            entry.status = PluginStatus.ENABLED
            from datetime import datetime, timezone
            entry.enabled_at = datetime.now(timezone.utc).isoformat()
            entry.disabled_at = None
            self._enabled_ids.add(pid)
            if notify and hooks.after_toggle is not None:
                hooks.after_toggle(pid, True)
        except (Exception, SystemExit):
            for rollback in reversed(undo):
                try:
                    rollback()
                except (Exception, SystemExit):  # noqa: BLE001
                    LOG.exception("插件 %s 启用回滚失败", pid)
            entry.hooks_registered = []
            entry.extra.pop("panel_mount", None)
            entry.extra.pop("instance_ref", None)
            entry.status = previous_status
            self._enabled_ids.discard(pid)
            raise

        LOG.info("插件已启用: %s (%d hooks)", pid, len(registered))

    def _do_disable(self, entry: PluginEntry, *, notify: bool = True) -> None:
        if entry.status not in (PluginStatus.ENABLED, PluginStatus.DISABLED):
            return
        assert entry.loaded is not None
        inst = entry.loaded.instance
        hooks = self._hooks
        pid = entry.manifest.id

        # rule
        if hooks.rule_disable is not None and "rule" in entry.manifest.caps:
            hooks.rule_disable(pid)

        # event-handler / action
        if hooks.event_unsubscribe is not None:
            for capability, cls in (("event-handler", EventHandlerPlugin), ("action", ActionPlugin)):
                if capability in entry.manifest.caps and isinstance(inst, cls):
                    for evt in inst.subscribes:
                        handler = inst.handle if cls is EventHandlerPlugin else inst.execute
                        hooks.event_unsubscribe(pid, evt, handler)

        # data-source stop
        if "data-source" in entry.manifest.caps and hooks.datasource_stop is not None:
            if isinstance(inst, DataSourcePlugin):
                try:
                    hooks.datasource_stop(pid, inst)
                except Exception as exc:  # noqa: BLE001
                    LOG.warning("datasource_stop(%s) 报错: %s", pid, exc)

        # panel unmount
        panel_mount = entry.extra.pop("panel_mount", None)
        if panel_mount and hooks.panel_unmount is not None:
            hooks.panel_unmount(pid, panel_mount)

        entry.hooks_registered = []
        entry.status = PluginStatus.DISABLED
        from datetime import datetime, timezone
        entry.disabled_at = datetime.now(timezone.utc).isoformat()
        self._enabled_ids.discard(pid)

        if notify and hooks.after_toggle is not None:
            try:
                hooks.after_toggle(pid, False)
            except (Exception, SystemExit):
                entry.status = PluginStatus.LOADED
                try:
                    self._do_enable(entry, notify=False)
                except (Exception, SystemExit):  # noqa: BLE001
                    LOG.exception("插件 %s 停用回滚失败", pid)
                raise

        LOG.info("插件已停用: %s", pid)

    def _serialize(self, entry: PluginEntry) -> dict[str, Any]:
        return {
            "plugin_id": entry.manifest.id,
            "manifest": entry.manifest.to_dict(),
            "status": entry.status.value,
            "last_error": entry.last_error,
            "enabled_at": entry.enabled_at,
            "disabled_at": entry.disabled_at,
            "hooks": entry.hooks_registered,
            "hooks_supported": list(self._hooks.__dataclass_fields__.keys()),  # 暴露宿主传给了哪些 hook
        }
