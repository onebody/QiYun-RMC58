"""插件规范 — manifest.json 反序列化 + Capability 枚举。"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Literal


Capability = Literal[
    "rule",
    "data-source",
    "action",
    "transformer",
    "web-panel",
    "event-handler",
]

SandboxMode = Literal["inproc", "subprocess"]


CAPABILITY_PROTOCOLS: dict[Capability, str] = {
    "rule": "RulePlugin",
    "data-source": "DataSourcePlugin",
    "action": "ActionPlugin",
    "transformer": "TransformerPlugin",
    "web-panel": "WebPanelPlugin",
    "event-handler": "EventHandlerPlugin",
}


@dataclass
class PluginManifest:
    id: str
    version: str
    entry: str                                # "module:factory_fn"
    caps: tuple[Capability, ...]
    sandbox: SandboxMode = "inproc"
    min_host: str = "1.0.0"
    permissions: tuple[str, ...] = ()
    description: str = ""
    author: str = ""
    homepage: str = ""
    panel_path: str | None = None
    config_schema: dict[str, Any] = field(default_factory=dict)
    frontend_hooks: tuple[str, ...] = ()      # ["hook-name", ...] — workbench boot 时动态 import

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "PluginManifest":
        for key in ("id", "version", "entry", "caps"):
            if key not in raw:
                raise ValueError(f"manifest.json 缺少必填字段: {key}")
        if not isinstance(raw["id"], str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", raw["id"]):
            raise ValueError("manifest.json id 只能包含字母、数字、点、下划线和连字符")
        caps = tuple(raw["caps"])
        unknown = [c for c in caps if c not in CAPABILITY_PROTOCOLS]
        if unknown:
            raise ValueError(f"manifest.json caps 里有未知能力: {unknown}")
        sandbox = raw.get("sandbox", "inproc")
        if sandbox not in ("inproc", "subprocess"):
            raise ValueError(f"manifest.json sandbox 只能是 inproc 或 subprocess: {sandbox}")
        hooks_raw = raw.get("frontend_hooks") or []
        if not isinstance(hooks_raw, list):
            hooks_raw = []
        return cls(
            id=raw["id"],
            version=raw["version"],
            entry=raw["entry"],
            caps=caps,
            sandbox=sandbox,
            min_host=raw.get("min_host", "1.0.0"),
            permissions=tuple(raw.get("permissions", ())),
            description=raw.get("description", ""),
            author=raw.get("author", ""),
            homepage=raw.get("homepage", ""),
            panel_path=raw.get("panel_path"),
            config_schema=raw.get("config_schema", {}),
            frontend_hooks=tuple(hooks_raw),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "version": self.version,
            "entry": self.entry,
            "caps": list(self.caps),
            "sandbox": self.sandbox,
            "min_host": self.min_host,
            "permissions": list(self.permissions),
            "description": self.description,
            "author": self.author,
            "homepage": self.homepage,
            "panel_path": self.panel_path,
            "config_schema": self.config_schema,
            "frontend_hooks": list(self.frontend_hooks),
        }
