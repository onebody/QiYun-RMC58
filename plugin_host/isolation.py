"""插件 import 限制；不是安全沙箱，不能隔离任意插件代码。"""

from __future__ import annotations

import sys
from typing import Any


_DEFAULT_ALLOWED_PREFIXES: tuple[str, ...] = (
    "__future__", "abc", "dataclasses", "datetime", "enum", "functools",
    "gc", "importlib", "json", "logging", "math", "pathlib", "re", "time",
    "typing", "collections", "itertools", "operator", "pprint", "traceback",
    "types", "warnings",
    # 宿主自己的 plugin_host API
    "plugin_host",
)

_DEFAULT_DENIED_PREFIXES: tuple[str, ...] = (
    "subprocess", "os.system", "os.popen", "socket", "requests", "urllib",
)


class RestrictedImporter:
    """sys.meta_path hook — 拒绝名单只拦直接 import，不能阻止运行时访问系统能力。"""

    def __init__(
        self, *,
        extra_allowed: tuple[str, ...] = (),
        extra_denied: tuple[str, ...] = (),
    ) -> None:
        self._allowed = _DEFAULT_ALLOWED_PREFIXES + tuple(extra_allowed)
        self._denied = _DEFAULT_DENIED_PREFIXES + tuple(extra_denied)
        self._installed = False

    def find_spec(self, fullname: str, path=None, target=None):  # noqa: ANN001
        if self._is_denied(fullname):
            raise ImportError(f"RestrictedImporter: {fullname!r} 不在允许列表里")
        return None   # 放行

    def _is_denied(self, fullname: str) -> bool:
        return (
            any(fullname == p or fullname.startswith(p + ".") for p in self._denied)
            and not any(fullname == p or fullname.startswith(p + ".") for p in self._allowed)
        )

    def install(self) -> None:
        if self._installed:
            return
        sys.meta_path.insert(0, self)
        self._installed = True

    def uninstall(self) -> None:
        if not self._installed:
            return
        try:
            sys.meta_path.remove(self)
        except ValueError:
            pass
        self._installed = False
