"""Pydantic 入/出参。S2 只覆盖层级三级与节点读取，S4 加设置系统与布局，S7 加插件配置的入参。"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any

from pydantic import BaseModel, ConfigDict, Field, PlainSerializer, field_validator

from .models import to_utc
from .services.network import require_lan_base_url


#: 出参里的时刻一律带偏移。SQLite 读回来是 naive（`models.to_utc` 的注释钉住了这条实测），
#: 而裸的 `2026-11-11T06:40:41` 会被浏览器按本地时区解释——本机 UTC+8 实测偏出 16 小时：
#: 库里 06:40 UTC 的 `node.last_seen`，页面"最近"那格显示成前一天 22:40。
#: 只在 JSON 侧换算，`model_dump()` 的 python 侧仍是 datetime，内部比较不受影响。
IsoUtc = Annotated[
    datetime,
    PlainSerializer(
        lambda moment: to_utc(moment).isoformat(),
        return_type=str,
        when_used="json",
    ),
]


class ORMModel(BaseModel):
    model_config = ConfigDict(from_attributes=True)


class SiteCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    slug: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9-]*$")
    timezone: str = "UTC"
    description: str | None = None


class SiteUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    timezone: str | None = None
    description: str | None = None
    status: str | None = Field(default=None, pattern="^(active|archived)$")
    retention_events_days: int | None = Field(default=None, ge=0)
    retention_summary_days: int | None = Field(default=None, ge=0)


class SiteOut(ORMModel):
    site_id: int
    name: str
    slug: str
    timezone: str
    description: str | None
    status: str
    origin: str
    retention_events_days: int | None
    retention_summary_days: int | None
    last_sync_at: IsoUtc | None
    lag_s: int | None
    created_at: IsoUtc
    updated_at: IsoUtc


class RelayCreate(BaseModel):
    site_id: int
    name: str = Field(min_length=1, max_length=120)
    note: str | None = None


class RelayUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    note: str | None = None
    status: str | None = Field(default=None, pattern="^(active|archived)$")


class RelayOut(ORMModel):
    relay_id: int
    site_id: int
    name: str
    note: str | None
    status: str
    created_at: IsoUtc
    updated_at: IsoUtc


class LanBaseUrlMixin(BaseModel):
    """`base_url` 只接受局域网地址——新增与修改走同一条规则。"""

    base_url: str | None = Field(default=None, max_length=255)

    @field_validator("base_url")
    @classmethod
    def _must_be_lan(cls, value: str | None) -> str | None:
        return require_lan_base_url(value)


class GatewayCreate(LanBaseUrlMixin):
    relay_id: int
    name: str = Field(min_length=1, max_length=120)
    kind: str = Field(default="usb-bridge", pattern="^(usb-bridge|mcu-relay|local-dev)$")
    serial_prefix: str | None = Field(default=None, max_length=64)


class GatewayUpdate(LanBaseUrlMixin):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    kind: str | None = Field(default=None, pattern="^(usb-bridge|mcu-relay|local-dev)$")
    serial_prefix: str | None = Field(default=None, max_length=64)
    status: str | None = Field(default=None, pattern="^(active|archived)$")


class GatewayOut(ORMModel):
    gateway_id: int
    relay_id: int
    site_id: int | None = None
    relay_name: str | None = None
    name: str
    kind: str
    base_url: str | None
    serial_prefix: str | None
    status: str
    dial_state: str | None
    dial_reason: str | None
    dial_failures: int
    last_seen: IsoUtc | None


class NodeOut(BaseModel):
    """节点读数：场地/位置一律推导，不在 node 上存。"""

    node_id: int
    gateway_id: int
    relay_id: int
    site_id: int
    display_name: str
    transport: dict
    capabilities: dict
    #: 声明自身的问题（malformed_json / not_an_object）；能力全部按 unsupported 渲染，不猜。
    declaration_error: str | None = None
    fw_version: str | None
    protocol_version: int | None
    #: 这一行的版本是谁说的：`info_line`（板子自己报的）、`manual`（操作员 PUT 的）、
    #: `None`（还没人说过）。值相同不代表来源相同——手打的会过期，板子不会。
    identity_source: str | None = None
    #: 以下三格只有 INFO 行里有，端点表与 `PUT` 都给不出，所以未报就是 `None`。
    identity_target: str | None = None
    commit_time: str | None = None
    phy_version: str | None = None
    #: 这块板的时钟可信到什么程度：`unsynced` 是一句事实陈述，不是缺数据。
    time_sync_quality: str = "unsynced"
    status: str
    last_seen: IsoUtc | None
    stops_rh: bool


class NodeDeclaration(BaseModel):
    """`PUT /api/nodes/{id}` 的入参：只有这三列，全部由操作员显式声明。

    没有 `capabilities_json: str` 这种"把 JSON 塞进字符串"的形状——那是把校验推给
    服务端猜。类型本身就是对象，Pydantic 直接拒掉 `[1,2]` 与 `"{}"`。
    """

    capabilities: dict | None = None
    fw_version: str | None = Field(default=None, max_length=64)
    protocol_version: int | None = Field(default=None, ge=0, le=255)


class NodeLeaseCreate(BaseModel):
    mode: str = "monitor"
    owner: str = Field(min_length=1, max_length=120)
    ttl_s: int = Field(default=30, ge=5, le=300)
    write_access: bool = False


class NodeCommand(BaseModel):
    """`POST /api/nodes/{id}/command` 的入参：一行原样发给板子的命令。

    **这里不设 `max_length`、也不做 strip**：长度与非 ASCII 的拒绝要带 `reason=command_invalid`
    和固件那个 126 的上限（`services/node_control.py`），而 Pydantic 的长度错吐的是它自己的
    数组体，页面按 `reason` 分支就得为这一个端点写特例。归一化同样不做——发出去的就是
    操作员打的那一行。
    """

    command: str
    write: bool = False
    lease_id: str | None = None
    site: int | None = None


class LinkConnect(BaseModel):
    """`POST /api/gateways/{id}/links` 的入参：握哪条端点、停不停 RotorHazard 认没认。

    `ep` 不做形状校验：端点 id 长什么样只有桥说了算（`serial:` / `uart:` / `node:` 三种前缀，
    中间是设备路径或节点 id），在这里猜一套正则就等于把桥的说法改成我们的说法。
    认不出的 id 由 `LinkControl.connect` 拿**现取的端点表**回一句 `endpoint_not_found`。

    `allow_stops_rh` 默认 False 是 R21 的落地：会停计时的介质（②a `uart-pl011`）必须由
    调用方显式认一次，缺省拒绝比缺省放行安全——409 只是让人多点一次确认。
    """

    ep: str
    allow_stops_rh: bool = False


# --- S4：设置系统与布局 -------------------------------------------------------


class GlobalSettingsUpdate(BaseModel):
    """`version` 必填：乐观并发不许客户端"忘了带版本"就把别人的改动盖掉。

    没带过版本的第一个客户端要先 GET 一次，拿到的 `version` 是 0（库里还没有那一行）。
    """

    version: int = Field(ge=0)
    settings: dict[str, Any]
    #: 需要重启采集的键必须逐个列在这里，否则 409 `confirm_required`。
    confirm: list[str] = Field(default_factory=list)


class SiteSettingsUpdate(BaseModel):
    """场地层写入。契约里只有全局层带 `version`，场地层的并发覆盖由来源链回显兜。"""

    settings: dict[str, Any]


class LocalImportCreate(BaseModel):
    """原 `web/` SPA 的 localStorage 一次性导入。

    `entries` 就是浏览器里那份原样导出：键 → 值，值通常是 JSON 字符串。后端不要求前端
    先翻译——翻译规则（哪条 legacy 键落到哪个注册表键）只许有一份，放在服务里。
    """

    source: str = Field(default="localStorage", min_length=1, max_length=64)
    entries: dict[str, Any]


class LayoutCreate(BaseModel):
    site_id: int
    name: str = Field(min_length=1, max_length=120)
    relay_id: int | None = None


class LayoutClone(BaseModel):
    """另存为的新名字；不给就是"原名 + 副本"，撞名了回 409 而不是自动编号。"""

    name: str | None = Field(default=None, min_length=1, max_length=120)


class LayoutUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    relay_id: int | None = None
    #: 布局级覆写：与场地/实例同一套键注册表，`null` = 取消这一层的覆写。
    defaults: dict[str, Any] | None = None


class LayoutOut(ORMModel):
    layout_id: int
    site_id: int
    relay_id: int | None
    name: str
    version: int
    is_active: bool
    #: 解析后的布局层覆写。库里存坏了就是 None + `declaration_error`，不 500 也不猜。
    defaults: dict[str, Any] | None = None
    declaration_error: str | None = None
    #: 结构版本比这份代码认识的还高：降级渲染，原因写清楚，不静默改用户的布局。
    degraded: bool = False
    degrade_reason: str | None = None
    widget_count: int = 0
    created_at: IsoUtc
    updated_at: IsoUtc


class WidgetUpdate(BaseModel):
    """`PUT /api/layouts/{id}/widgets/{instance_id}` 的**替换**语义。

    `config` 是这一层的完整期望内容：没出现的键就是"这层不设了"，回落到上层。
    位置与 `sort` 可选，缺省保持原样（拖格子不该顺带把配置重写一遍）。
    """

    plugin_id: str | None = Field(default=None, min_length=1, max_length=120)
    pos_x: int | None = Field(default=None, ge=0)
    pos_y: int | None = Field(default=None, ge=0)
    pos_w: int | None = Field(default=None, ge=1)
    pos_h: int | None = Field(default=None, ge=1)
    sort: int | None = None
    config: dict[str, Any] = Field(default_factory=dict)


class WidgetOut(BaseModel):
    instance_id: str
    layout_id: int
    plugin_id: str
    pos_x: int
    pos_y: int
    pos_w: int
    pos_h: int
    sort: int
    config: dict[str, Any] = Field(default_factory=dict)
    declaration_error: str | None = None
    #: 生效值 + 来源链（默认 < 全局 < 场地 < 布局 < 实例）。
    effective: dict[str, Any] = Field(default_factory=dict)


class PluginConfigUpdate(BaseModel):
    """`PUT /api/plugins/{id}/config` 的**整份替换**语义。

    可编辑的只有这三列。没出现的 `queue_limit` 是"这一支不设自定上限"（跟随全局键
    `plugin_queue_limit`），不是"保持原值"——否则页面上就没有入口能把它清掉。
    `name`/`version`/`summary` 不在这里出现：那三样由代码那一份覆写，属于登记而不是配置。

    下界刻意不写成 `ge=1`：Pydantic 拦下来回的是 FastAPI 的校验数组，而全站错误体只有
    `{"reason": …}` 一种形状，所以"配错要说什么"由 `services/plugin_admin.py` 来说。
    """

    scope: str = "global"
    scope_id: int | None = None
    queue_limit: int | None = None
