"""各 Capability 的 Protocol 定义。"""

from __future__ import annotations

from typing import Any, ClassVar, Protocol, runtime_checkable


@runtime_checkable
class HostContext(Protocol):
    """宿主注入给每个插件实例的受限接口集。"""
    host_version: str
    def get_config(self) -> dict[str, Any]: ...
    def log(self, level: str, message: str) -> None: ...
    def publish(self, event_type: str, data: dict[str, Any]) -> None: ...
    def http_get(self, url: str, timeout: float = 10.0) -> dict[str, Any]: ...


@runtime_checkable
class RulePlugin(Protocol):
    CONFIG_KEYS: ClassVar[tuple[str, ...]]
    def feed(self, batch: Any, config: dict[str, Any]) -> list[Any]: ...
    def stats(self) -> dict[str, int]: ...


@runtime_checkable
class DataSourcePlugin(Protocol):
    def start(self, ctx: HostContext) -> None: ...
    def stop(self) -> None: ...


@runtime_checkable
class ActionPlugin(Protocol):
    subscribes: ClassVar[tuple[str, ...]]
    def execute(self, ctx: HostContext, event_type: str, data: dict[str, Any]) -> None: ...


@runtime_checkable
class TransformerPlugin(Protocol):
    def transform(self, batch: Any, config: dict[str, Any]) -> list[Any]: ...
    def stats(self) -> dict[str, int]: ...


@runtime_checkable
class WebPanelPlugin(Protocol):
    """纯前端插件 —— 没有 Python 方法，manifest.panel_path 必须声明。"""
    ...


@runtime_checkable
class EventHandlerPlugin(Protocol):
    subscribes: ClassVar[tuple[str, ...]]
    def handle(self, ctx: HostContext, event_type: str, data: dict[str, Any]) -> None: ...
