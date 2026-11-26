"""让 rftrack backend 能 import workspace 顶层的 plugin_host。"""

from __future__ import annotations

import sys
from pathlib import Path

_THIS = Path(__file__).resolve()
_REPO_ROOT = _THIS.parents[2]
_PLUGIN_HOST = _REPO_ROOT / "plugin_host"
_PLUGIN_HOST_PARENT = str(_REPO_ROOT)

def ensure_plugin_host_on_path() -> None:
    if _PLUGIN_HOST_PARENT not in sys.path:
        sys.path.insert(0, _PLUGIN_HOST_PARENT)

def default_plugin_dir() -> Path:
    return _REPO_ROOT / "widscan_plugins"
