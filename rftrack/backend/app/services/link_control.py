"""手动链路：站点工作台「连接节点」向导的写侧。

系统里"连接一块板"这件事一直存在——`BridgeHub.acquire` + `PROTOCOL MONITOR` 就是它，
`BootstrapRunner` 每 15 s 自动做一遍。这里补的是**谁按的按钮**这一层记账，以及它的反向
动作。三条口径：

- **不开第二条上游**。与 `NodeControl` 同一条理由：开 USB tty 会复位板子，"连接一次开一条"
  等于每按一次按钮重启一次板。手动连接只是在既有会话上多加一个持有者。
- **端点只能问桥，而且是现问**。`connect` 之前重取一次端点表：拿缓存里的旧表去连一块
  刚拔走的板，报错会说成"连不上"而不是"没这块板"。
- **连接态不落库**。它描述的是"这个进程现在握着谁"，落库就会在后端重启后变成假话。
  重启后 suppression 消失、自动收养恢复——这与 `BootstrapRunner` 现有语义一致，向导每次
  打开都重读一遍 `GET /api/gateways/{id}/links`。

断开为什么必须"先 suppress 再 force_close"：自动收养每 15 s 一拍，只 release 的话这条端点
15 s 后就被接回来，"断开"成了一个 15 s 的延迟；而只 suppress 不 force_close 的话，
bootstrap 手上那个持有者会让 `release` 永不归零，tty 一直占着、RotorHazard 起不来。
"""

from __future__ import annotations

import asyncio
import logging
from time import monotonic
from typing import Any

from fastapi import HTTPException, status

from ..config import Settings
from ..database import Database
from ..models import Gateway
from .capabilities import stops_rotorhazard
from .dialer import ENDPOINTS_PATH, bridge_url, classify
from .frame_parser import FrameStream
from .hierarchy import conflict
from .ingest import advertise, transport_medium
from .node_control import REFUSED_DETAILS, reply_matcher
from .ws_bridge import BridgeHub, Link, Refused, UpstreamClosed, bridge_ws_url

LOG = logging.getLogger("rftrack.link_control")

#: 切完 MONITOR 给板子一拍再问 INFO：与 `bootstrap.py` 的自动收养同一条顺序。
MONITOR_SETTLE_S = 0.3

#: 连接态三值。`background` 说的是"hub 里有会话，但不是向导握的"——自动收养与命令通路的
#: 持有在这里分不出来，那就照实说"后台"，不猜是谁。
STATE_MANUAL = "manual"
STATE_BACKGROUND = "background"
STATE_IDLE = "idle"

UPSTREAM_GONE_DETAIL = (
    "上游在连接途中断开：串口可能正被 RotorHazard 占着（桥会说 busyport），或板子刚被拔走"
)


def link_control(app) -> "LinkControl":
    """按 `app.state` 惰性构造：`main.py` 属并行会话的 WIP，这一轮不在那里装配。

    同步构造、中间没有 await，所以单事件循环里不会建出两个实例——真建出两个的话，
    向导读到的持有表与真正握着板子的那张就不是同一张，"手动连接"徽标会说假话。
    """
    existing = getattr(app.state, "links", None)
    if existing is None:
        existing = LinkControl(
            app.state.db, app.state.settings, app.state.bridge, app.state.transport
        )
        app.state.links = existing
    return existing


class LinkControl:
    """手动持有表 + 连接探答。形状照 `NodeControl`：per-key 一把锁、一张持有表、四个计数。"""

    def __init__(self, db: Database, settings: Settings, hub: BridgeHub, transport) -> None:
        self.db = db
        self.settings = settings
        self.hub = hub
        self.transport = transport
        self._held: dict[tuple[int, str], Any] = {}
        self._locks: dict[tuple[int, str], asyncio.Lock] = {}
        self.connected = 0
        self.disconnected = 0
        self.failures = 0
        self.last_error: str | None = None

    def status(self) -> dict:
        return {
            "holders": len(self._held),
            "connected": self.connected,
            "disconnected": self.disconnected,
            "failures": self.failures,
            "last_error": self.last_error,
            "suppressed": [f"{gw}:{ep}" for gw, ep in self.hub.suppressed_keys()],
        }

    # --- 读侧 -----------------------------------------------------------------

    def endpoints(self, gateway: Gateway) -> list[dict]:
        """现取一次桥端点表。拉不通一律 502，原因词沿用 `dialer.classify` 那套。"""
        result = self.transport.fetch(
            bridge_url(gateway, ENDPOINTS_PATH), self.settings.probe_timeout_s
        )
        ok, reason, detail, entries = classify(result)
        if not ok:
            raise HTTPException(
                status.HTTP_502_BAD_GATEWAY,
                {"reason": reason, "detail": detail, "gateway_id": gateway.gateway_id},
            )
        return entries

    def rows(self, gateway: Gateway) -> list[dict]:
        """端点表 + 连接态。桥的字段一个都不删（`advertise` 那条纪律），只往上加 `link`。"""
        out = []
        for entry in advertise(self.endpoints(gateway), gateway.gateway_id):
            ep = entry.get("id")
            if not ep:
                continue  # 寻不出址的条目连不了：不列出来，也不假装它是个可选目标
            out.append({**entry, "ep": str(ep), "link": self.link_state(gateway.gateway_id, str(ep))})
        return out

    def link_state(self, gateway_id: int, ep: str) -> dict:
        key = (gateway_id, ep)
        session = self.hub.session_for(*key)
        if session is None:
            return {
                "state": STATE_IDLE,
                "holders": 0,
                "readers": 0,
                "suppressed": self.hub.is_suppressed(key),
            }
        return {
            "state": STATE_MANUAL if key in self._held else STATE_BACKGROUND,
            "holders": session.holders,
            "readers": len(session.readers),
            "suppressed": self.hub.is_suppressed(key),
        }

    # --- 写侧 -----------------------------------------------------------------

    async def connect(self, gateway: Gateway, ep: str, allow_stops_rh: bool = False) -> dict:
        entries = await asyncio.to_thread(self.endpoints, gateway)
        entry = next((row for row in entries if str(row.get("id") or "") == ep), None)
        if entry is None:
            raise conflict(
                "endpoint_not_found",
                gateway_id=gateway.gateway_id,
                ep=ep,
                detail="桥的端点表里没有这条端点：板子可能拔了，或桥重启后换了名字",
            )
        if not entry.get("online"):
            raise conflict(
                "endpoint_offline",
                gateway_id=gateway.gateway_id,
                ep=ep,
                detail="这条端点现在不在线：插好、上电，然后刷新一次再连",
            )
        medium = transport_medium(entry)
        # 判在开上游**之前**：`uart:` 的 WS 一握手桥就把 RotorHazard 停了，事后再说"不行"
        # 等于先把计时停掉再道歉（R21）。
        if stops_rotorhazard(medium, False) and not allow_stops_rh:
            raise conflict(
                "stops_rh_unconfirmed",
                gateway_id=gateway.gateway_id,
                ep=ep,
                medium=medium,
                detail="接入这块板会停掉这台接入机的 RotorHazard 计时：确认知道这件事再连",
            )
        key = (gateway.gateway_id, ep)
        self.hub.unsuppress(key)
        link = Link(gateway_id=gateway.gateway_id, ep=ep, url=bridge_ws_url(gateway, ep))
        started = monotonic()
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            try:
                session = await self.hub.acquire(link)
            except Refused as refused:
                self.failures += 1
                self.last_error = refused.reason
                raise HTTPException(
                    status.HTTP_502_BAD_GATEWAY,
                    {
                        "reason": refused.reason,
                        "detail": REFUSED_DETAILS.get(
                            refused.reason, f"接不上这块板的上游：{refused.reason}"
                        ),
                        "gateway_id": gateway.gateway_id,
                        "ep": ep,
                    },
                ) from None
            self._held[key] = session
            reply = None
            try:
                await self._send(session, "PROTOCOL MONITOR")
                await asyncio.sleep(MONITOR_SETTLE_S)
                reply = await self._ask(session, "INFO")
            except (Refused, UpstreamClosed):
                await self._forget(key, session)
                self.failures += 1
                self.last_error = "upstream_gone"
                raise HTTPException(
                    status.HTTP_502_BAD_GATEWAY,
                    {
                        "reason": "upstream_gone",
                        "detail": UPSTREAM_GONE_DETAIL,
                        "gateway_id": gateway.gateway_id,
                        "ep": ep,
                    },
                ) from None
            if self.hub.session_for(*key) is None:
                # 握手成功、探答也没抛，但会话已经没了：这条链路是假的，不能报成功。
                await self._forget(key, session)
                self.failures += 1
                self.last_error = "upstream_gone"
                raise HTTPException(
                    status.HTTP_502_BAD_GATEWAY,
                    {
                        "reason": "upstream_gone",
                        "detail": UPSTREAM_GONE_DETAIL,
                        "gateway_id": gateway.gateway_id,
                        "ep": ep,
                    },
                ) from None
        self.connected += 1
        return {
            "gateway_id": gateway.gateway_id,
            "ep": ep,
            "ok": True,
            # `answered=False` 不是失败：板子处在 `PROTOCOL RH` 时压根不答 `INFO`，而链路是通的。
            "answered": reply is not None,
            "reply": reply,
            "elapsed_ms": round((monotonic() - started) * 1000),
            "link": self.link_state(*key),
        }

    async def disconnect(self, gateway: Gateway, ep: str) -> dict:
        key = (gateway.gateway_id, ep)
        # 顺序是硬的：先堵住自动收养（否则下面两步之间的 15 s tick 会把它重新握回去），
        # 再强制关掉上游，最后收回我们记着的那份持有。
        self.hub.suppress(key)
        # `force_close` 必须排在 `release` 前面：手动持有往往是最后一个持有者，先 `release`
        # 会以 "no more pages" 的理由把会话拆掉，于是这里既报不出"真关到了东西"，
        # 桥那边收到的断开理由也变成了"页面都关了"而不是"有人手动断开"。
        closed = await self.hub.force_close(key, "manual_disconnect")
        held = self._held.pop(key, None)
        if held is not None:
            await self.hub.release(held)  # 会话已被 force_close 收走时，这一步自己认得出来
        self.disconnected += 1
        return {
            "gateway_id": gateway.gateway_id,
            "ep": ep,
            "ok": True,
            "suppressed": True,
            "closed": closed,
            "link": self.link_state(*key),
        }

    async def _forget(self, key: tuple[int, str], session) -> None:
        """连接失败时收回手动持有：留着它，向导会把一条死链路显示成"手动连接"。"""
        if self._held.get(key) is session:
            self._held.pop(key, None)
        await self.hub.release(session)

    async def _send(self, session, line: str) -> None:
        try:
            async with session.write_lock:
                await session.upstream.send(line.encode("ascii") + b"\n")
        except UpstreamClosed:
            raise
        except Exception as exc:
            raise Refused(f"upstream_{type(exc).__name__}") from exc

    async def _ask(self, session, line: str) -> str | None:
        """发一行查询、等它自己的答复；**超时返回 None 而不是抛**。

        判据与 `NodeControl._exchange` 同源（tap + `reply_matcher`），差别只在超时怎么算：
        命令通路超时要报 504（那是操作员在等一句话），连接探答超时只是"板子没答"，
        RH 模式下这是正常形态，报成失败会让向导永远连不上正在计时的板。
        """
        stream = FrameStream()
        inbox: asyncio.Queue = asyncio.Queue()
        match = reply_matcher(line)

        def tap(payload: bytes) -> None:
            for item in stream.push(payload):
                inbox.put_nowait(item)

        tap_id = self.hub.add_tap(session, tap)
        try:
            await self._send(session, line)
            deadline = monotonic() + self.settings.control_timeout_s
            while True:
                remaining = deadline - monotonic()
                if remaining <= 0:
                    return None
                try:
                    item = await asyncio.wait_for(inbox.get(), remaining)
                except (asyncio.TimeoutError, TimeoutError):
                    return None
                if match(item):
                    return item.line if item.kind == "text" else None
        finally:
            self.hub.remove_tap(session, tap_id)
