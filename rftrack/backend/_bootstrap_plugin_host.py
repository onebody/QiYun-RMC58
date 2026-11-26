"""让 rftrack backend 能 import workspace 顶层的 plugin_host。"""

from __future__ import annotations

import sys
from pathlib import Path

# repo/rftrack/backend → repo/rftrack → repo → workspace 根
_THIS = Path(__file__).resolve()                       # repo/rftrack/backend/_bootstrap_plugin_host.py
_PLUGIN_HOST = _THIS.parents[3] / "plugin_host"       # workspace/plugin_host
_PLUGIN_HOST_PARENT = str(_THIS.parents[3])           # workspace 根

def ensure_plugin_host_on_path() -> None:
    if _PLUGIN_HOST_PARENT not in sys.path:
        sys.path.insert(0, _PLUGIN_HOST_PARENT)

def default_plugin_dir() -> Path:
    return _THIS.parents[3] / "widscan_plugins"
