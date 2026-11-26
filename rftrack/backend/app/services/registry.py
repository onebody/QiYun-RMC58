"""内置与已安装插件的注册表同步。

内置插件来自 `BUILTIN_PLUGINS`；第三方插件由宿主扫描到的 manifest 提供。两者都按代码侧
元数据校正名称与版本，但绝不覆盖用户的启用状态、作用域和队列配置。未安装的未知行保留历史
并记 warning，不会被执行。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import PluginLog, PluginRegistry, PluginState, utcnow


@dataclass(frozen=True)
class BuiltinPlugin:
    """一支内置插件在库里该长什么样。"""

    plugin_id: str
    name: str
    version: str
    summary: str


#: 代码里真实存在的插件。**元组顺序即页面顺序**（`routers/plugins.py` 按它序列化，不是按
#: `plugin_id` 排序），新增一支就 append 在末尾，别插中间改别人的位置。阈值等可调参数不在
#: 这里——那属于配置层：`config_layer` 的键注册表是唯一事实源。
BUILTIN_PLUGINS: tuple[BuiltinPlugin, ...] = (
    BuiltinPlugin(
        plugin_id="anomaly-detector",
        name="异常检测",
        version="0.1.0",
        summary="按网关与信道格子看 RSSI 的离群与长时间静默，产出判定不产出事件。",
    ),
    BuiltinPlugin(
        plugin_id="interference-correlator",
        name="干扰关联",
        version="0.1.0",
        summary="把同一场地内多个节点同时抬升的格子关联起来，证据带上每个节点的读数。",
    ),
    BuiltinPlugin(
        plugin_id="alert-engine",
        name="告警候选",
        version="0.1.0",
        summary="按生效阈值把判定收成告警候选；是否成为告警由 S8 的规则与人工复核决定。",
    ),
)

#: `plugin_id` -> 声明。`sync()` 用它判"这一行有没有对应实现"，运行时用它取实现类。
BY_ID: dict[str, BuiltinPlugin] = {item.plugin_id: item for item in BUILTIN_PLUGINS}


def sync(session: Session, installed: Iterable[Any] = ()) -> None:
    """同步内置插件与宿主已安装的 manifest；幂等，且不改用户的启用配置。"""
    rows = {
        row.plugin_id: row
        for row in session.execute(select(PluginRegistry)).scalars().all()
    }
    declarations = [
        (item.plugin_id, item.name, item.version, item.summary)
        for item in BUILTIN_PLUGINS
    ]
    declarations.extend(
        (item.id, item.description or item.id, item.version, item.description or None)
        for item in installed
    )

    for plugin_id, name, version, summary in declarations:
        row = rows.get(plugin_id)
        if row is None:
            row = PluginRegistry(
                plugin_id=plugin_id,
                name=name,
                version=version,
                summary=summary,
                enabled=False,
            )
            session.add(row)
            rows[plugin_id] = row
        elif (row.name, row.version, row.summary) != (name, version, summary):
            row.name, row.version, row.summary = name, version, summary
            row.updated_at = utcnow()
        if session.get(PluginState, plugin_id) is None:
            session.add(PluginState(plugin_id=plugin_id, status="stopped"))

    installed_ids = {item[0] for item in declarations}
    for plugin_id, row in rows.items():
        if plugin_id in installed_ids:
            continue
        session.add(
            PluginLog(
                plugin_id=row.plugin_id,
                level="warning",
                event="missing_implementation",
                message="库里登记的插件当前未安装或代码里没有对应实现，不会启动。",
            )
        )


def set_enabled(session: Session, plugin_id: str, enabled: bool) -> bool:
    """把第三方宿主的启停结果写回注册表；行不存在时返回 False。"""
    row = session.get(PluginRegistry, plugin_id)
    if row is None:
        return False
    changed = row.enabled != enabled
    if changed:
        row.enabled = enabled
        row.updated_at = utcnow()
        session.add(
            PluginLog(
                plugin_id=plugin_id,
                level="info",
                event="enabled" if enabled else "disabled",
                message="插件宿主已启用。" if enabled else "插件宿主已停用。",
            )
        )
    return True


def mark_uninstalled(session: Session, plugin_id: str) -> None:
    """卸载后保留登记与审计历史，但确保重启时不会恢复启用。"""
    row = session.get(PluginRegistry, plugin_id)
    if row is None:
        return
    if row.enabled:
        row.enabled = False
        row.updated_at = utcnow()
    state = session.get(PluginState, plugin_id)
    if state is not None and state.status != "stopped":
        state.status = "stopped"
        state.updated_at = utcnow()
    session.add(
        PluginLog(
            plugin_id=plugin_id,
            level="info",
            event="uninstalled",
            message="插件已从宿主卸载，登记与历史日志保留。",
        )
    )
