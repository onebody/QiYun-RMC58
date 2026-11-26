"""浮动窗口 transformer 插件。

后端：transformer 契约 — 对流过的 batch 做"透传"（不改造数据），留 stats 计数。
前端 hook：float-windows — 把 widget 从 grid cell 改成 absolute floating panel。
"""

from __future__ import annotations
from typing import Any


def create_plugin():
    class FloatWindowsPlugin:
        def __init__(self) -> None:
            self._batches_seen = 0
            self._errors = 0

        def transform(self, batch: Any, config: dict[str, Any]) -> list[Any]:
            self._batches_seen += 1
            return [batch]

        def stats(self) -> dict[str, Any]:
            return {
                "batches_seen": self._batches_seen,
                "errors": self._errors,
                "note": "本插件的价值在前端 hook（float-windows.js），后端只做透传",
            }

    return FloatWindowsPlugin()
