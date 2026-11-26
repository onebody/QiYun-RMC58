"""WIDSCAN58 跨宿主插件热插拔框架 —— workspace 顶层独立包。

**无任何宿主耦合**：这个包不 import rftrack / gateway-agent / site-server 的任何内部模块。
宿主在构造 PluginManager 时传入一组 hooks（callbacks），PluginManager 只调用这些 hooks。

三个宿主接入时都先做：
    sys.path.insert(0, "/path/to/plugin_host/..")
    from plugin_host import PluginManager, PluginStatus, PluginManifest, ...

插件目录默认 layout：
    plugin_root/                    ← 宿主自己选的（可以在三个宿主里共享同一个盘）
    ├── com.example.foo/           ← 每个子目录 = 一个插件包
    │   ├── manifest.json
    │   └── plugin.py
    └── com.example.bar/
"""

from .spec import PluginManifest, Capability, SandboxMode, CAPABILITY_PROTOCOLS
from .capabilities import (
    HostContext,
    RulePlugin,
    DataSourcePlugin,
    ActionPlugin,
    TransformerPlugin,
    WebPanelPlugin,
    EventHandlerPlugin,
)
from .loader import LoadedPlugin, PluginLoadError, scan, load, unload
from .isolation import RestrictedImporter
from .manager import PluginManager, PluginEntry, PluginStatus, HookSlots
from .router import router

__all__ = [
    # spec
    "PluginManifest", "Capability", "SandboxMode", "CAPABILITY_PROTOCOLS",
    # capabilities (Protocols)
    "HostContext", "RulePlugin", "DataSourcePlugin", "ActionPlugin",
    "TransformerPlugin", "WebPanelPlugin", "EventHandlerPlugin",
    # loader
    "LoadedPlugin", "PluginLoadError", "scan", "load", "unload",
    # isolation
    "RestrictedImporter",
    # manager
    "PluginManager", "PluginEntry", "PluginStatus", "HookSlots",
    # REST router
    "router",
]
