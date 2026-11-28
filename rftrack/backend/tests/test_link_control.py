"""「连接节点」向导的后端：`GET/POST/DELETE /api/gateways/{id}/links`。

判据分三堆，混在一起就看不出哪条坏了：

- **连得上**：握上端点、切 MONITOR、问一次 INFO；`answered=false` 不算失败（RH 模式不答）。
- **不该连的连不上**：会停 RotorHazard 的介质必须显式认一次（判据是**上游一次都没开**，
  不是"回了 409"——回了 409 但 tty 已经被停掉，等于先伤害再道歉）。
- **断得干净**：断开之后 hub 里没会话、`suppressed` 在健康检查里看得见、自动收养再 acquire
  会吃到 `manual_hold`；重新连接能把 suppression 清掉。

不起任何临时服务：端点表用假 transport，上游用假 factory（形状照 `test_ws_bridge.py`）。
"""

import asyncio

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.services.dialer import FetchResult
from app.services.ws_bridge import MANUAL_HOLD, Link, Refused, UpstreamClosed

BASE_URL = "http://192.168.99.11:8080"

SERIAL_EP = {
    "id": "serial:/dev/widscan58-1",
    "kind": "serial",
    "path": "/dev/widscan58-1",
    "label": "板 A",
    "online": True,
}
UART_EP = {
    "id": "uart:/dev/ttyAMA0",
    "kind": "uart",
    "path": "/dev/ttyAMA0",
    "label": "计时板",
    "online": True,
}
NODE_EP = {"id": "node:7", "kind": "remote", "label": "无线节点 7", "online": True}
OFFLINE_EP = {
    "id": "serial:/dev/gone",
    "kind": "serial",
    "path": "/dev/gone",
    "label": "拔走的板",
    "online": False,
}
ENDPOINTS = [SERIAL_EP, UART_EP, NODE_EP, OFFLINE_EP]


class FakeUpstream:
    """假上游：收到 `INFO` 就回一行（`answers=False` 时装死，模拟 RH 模式）。"""

    def __init__(self, url: str, answers: bool = True) -> None:
        self.url = url
        self.answers = answers
        self.sent: list[bytes] = []
        self.closed: tuple[int, str] | None = None
        self._in: asyncio.Queue = asyncio.Queue()

    async def send(self, payload: bytes) -> None:
        self.sent.append(payload)
        line = payload.decode("ascii", "replace").strip()
        if self.answers and line.startswith("INFO"):
            self._in.put_nowait(b"INFO fw=0.6-dev proto=6\n")

    async def recv(self) -> bytes:
        item = await self._in.get()
        if isinstance(item, UpstreamClosed):
            raise item
        return item

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closed = (code, reason)
        self._in.put_nowait(UpstreamClosed(code, reason))

    def lines(self) -> list[str]:
        return [payload.decode("ascii").strip() for payload in self.sent]


class FakeFactory:
    def __init__(self, answers: bool = True) -> None:
        self.answers = answers
        self.created: list[FakeUpstream] = []

    async def connect(self, url: str) -> FakeUpstream:
        upstream = FakeUpstream(url, self.answers)
        self.created.append(upstream)
        return upstream


class FakeTransport:
    def __init__(self, result: FetchResult) -> None:
        self.result = result
        self.calls = 0

    def fetch(self, url, timeout_s):
        self.calls += 1
        return self.result


def make_app(db_path, *, endpoints=ENDPOINTS, role="site", answers=True, fetch_error=None):
    if fetch_error:
        result = FetchResult(None, None, 1, fetch_error)
    else:
        result = FetchResult(200, {"endpoints": endpoints}, 1, None)
    settings = Settings(
        db_path=db_path,
        dialer_enabled=False,
        retention_purge_enabled=False,
        capture_enabled=False,
        plugins_enabled=False,
        alert_engine_enabled=False,
        target_engine_enabled=False,
        control_timeout_s=0.2,
        instance_role=role,
    )
    factory = FakeFactory(answers=answers)
    app = create_app(settings, transport=FakeTransport(result), upstream_factory=factory)
    return app, factory


@pytest.fixture
def rig(db_path):
    """一套库 + 一台已登记的接入机（写侧用被测 app 自己搭：它是 site 角色）。"""
    app, factory = make_app(db_path)
    with TestClient(app) as client:
        site = client.post("/api/sites", json={"name": "主场", "slug": "home"}).json()
        relay = client.post(
            "/api/relays", json={"site_id": site["site_id"], "name": "起点塔"}
        ).json()
        gateway = client.post(
            "/api/gateways",
            json={
                "relay_id": relay["relay_id"],
                "name": "pi-1",
                "kind": "usb-bridge",
                "base_url": BASE_URL,
            },
        ).json()
        yield app, factory, client, gateway["gateway_id"]


def row_by_ep(links, ep):
    return next(row for row in links["links"] if row["ep"] == ep)


# --- 读侧 ---------------------------------------------------------------------


def test_links_carry_medium_stops_rh_and_the_link_state(rig):
    app, _factory, client, gateway_id = rig
    body = client.get(f"/api/gateways/{gateway_id}/links").json()
    assert body["gateway_id"] == gateway_id
    assert body["fetched_at"]
    serial, uart, node, offline = (
        row_by_ep(body, row["id"]) for row in (SERIAL_EP, UART_EP, NODE_EP, OFFLINE_EP)
    )
    # 桥的字段一个都没被删掉，`medium`/`stops_rh` 是加上去的
    assert serial["label"] == "板 A" and serial["path"] == "/dev/widscan58-1"
    assert serial["medium"] == "usb-native" and serial["stops_rh"] is False
    assert uart["medium"] == "uart-pl011" and uart["stops_rh"] is True
    assert node["medium"] == "node-ws" and node["stops_rh"] is False
    assert offline["online"] is False
    for row in (serial, uart, node, offline):
        assert row["link"] == {
            "state": "idle",
            "holders": 0,
            "readers": 0,
            "suppressed": False,
        }


def test_an_unreachable_bridge_is_502_with_the_dialer_reason(db_path):
    """桥不通沿用 `dialer.classify` 那套词：空表回 200 会与"没连上"长得一模一样。"""
    app, _factory = make_app(db_path, fetch_error="refused")
    with TestClient(app) as client:
        site = client.post("/api/sites", json={"name": "主场", "slug": "home"}).json()
        relay = client.post(
            "/api/relays", json={"site_id": site["site_id"], "name": "起点塔"}
        ).json()
        gateway = client.post(
            "/api/gateways",
            json={"relay_id": relay["relay_id"], "name": "pi-1", "base_url": BASE_URL},
        ).json()
        response = client.get(f"/api/gateways/{gateway['gateway_id']}/links")
    assert response.status_code == 502
    assert response.json()["detail"]["reason"] == "refused"


# --- 连接 ---------------------------------------------------------------------


def test_connect_holds_the_board_switches_monitor_and_probes_it(rig):
    app, factory, client, gateway_id = rig
    response = client.post(
        f"/api/gateways/{gateway_id}/links", json={"ep": SERIAL_EP["id"]}
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["answered"] is True
    assert body["reply"].startswith("INFO ")
    assert body["link"]["state"] == "manual"
    assert body["link"]["holders"] == 1
    assert len(factory.created) == 1, "一条端点只许开一把钥匙"
    assert factory.created[0].lines() == ["PROTOCOL MONITOR", "INFO"]
    # 连上之后这张表说的就是现在
    after = client.get(f"/api/gateways/{gateway_id}/links").json()
    assert row_by_ep(after, SERIAL_EP["id"])["link"]["state"] == "manual"


def test_a_board_that_never_answers_info_is_still_connected(rig):
    """`PROTOCOL RH` 下板子不答 `INFO`：链路是通的，报成失败就连不上正在计时的板。"""
    _app, factory, client, gateway_id = rig
    factory.answers = False
    body = client.post(f"/api/gateways/{gateway_id}/links", json={"ep": SERIAL_EP["id"]}).json()
    assert body["ok"] is True
    assert body["answered"] is False
    assert body["reply"] is None
    assert body["link"]["state"] == "manual"
    assert factory.created[0].lines() == ["PROTOCOL MONITOR", "INFO"]


def test_a_stops_rh_endpoint_needs_an_explicit_confirmation(rig):
    app, factory, client, gateway_id = rig
    response = client.post(f"/api/gateways/{gateway_id}/links", json={"ep": UART_EP["id"]})
    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["reason"] == "stops_rh_unconfirmed"
    assert detail["medium"] == "uart-pl011"
    # 硬判据：**上游一次都没开**。回了 409 但 tty 已被停掉，等于先停计时再道歉（R21）。
    assert factory.created == []

    confirmed = client.post(
        f"/api/gateways/{gateway_id}/links",
        json={"ep": UART_EP["id"], "allow_stops_rh": True},
    )
    assert confirmed.status_code == 200
    assert confirmed.json()["link"]["state"] == "manual"
    assert len(factory.created) == 1


def test_an_unknown_or_offline_endpoint_is_refused_before_touching_the_bridge(rig):
    app, factory, client, gateway_id = rig
    missing = client.post(
        f"/api/gateways/{gateway_id}/links", json={"ep": "serial:/dev/nope"}
    )
    assert missing.status_code == 409
    assert missing.json()["detail"]["reason"] == "endpoint_not_found"

    offline = client.post(
        f"/api/gateways/{gateway_id}/links", json={"ep": OFFLINE_EP["id"]}
    )
    assert offline.status_code == 409
    assert offline.json()["detail"]["reason"] == "endpoint_offline"
    assert factory.created == []


# --- 断开 ---------------------------------------------------------------------


def test_disconnect_hands_the_board_back_and_blocks_automatic_readoption(rig):
    app, factory, client, gateway_id = rig
    client.post(f"/api/gateways/{gateway_id}/links", json={"ep": SERIAL_EP["id"]})
    upstream = factory.created[0]

    response = client.delete(
        f"/api/gateways/{gateway_id}/links", params={"ep": SERIAL_EP["id"]}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True and body["closed"] is True and body["suppressed"] is True
    assert body["link"]["state"] == "idle"
    assert upstream.closed is not None, "上游必须真被关掉：桥靠这次断开释放 tty"
    # 理由也钉住：手动持有往往是最后一个持有者，`release` 抢在 `force_close` 前面就会
    # 以 "no more pages" 收摊——板子同样交还了，但桥日志与这一行 `closed` 都会说假话。
    assert upstream.closed == (1000, "manual_disconnect")

    # 健康检查里看得见"这条端点是被人手动断开的"，不必靠人回想自己点过什么
    health = client.get("/api/health").json()["bridge"]
    assert health["suppressed"] == [f"{gateway_id}:{SERIAL_EP['id']}"]
    assert health["sessions"] == []

    # 自动收养再来一次会吃到 `manual_hold`，而且不许开上游
    hub = app.state.bridge
    with pytest.raises(Refused) as caught:
        asyncio.run(
            hub.acquire(
                Link(
                    gateway_id=gateway_id,
                    ep=SERIAL_EP["id"],
                    url="ws://192.168.99.11:8080/serial?ep=x",
                )
            )
        )
    assert caught.value.reason == MANUAL_HOLD
    assert len(factory.created) == 1


def test_reconnect_clears_the_suppression(rig):
    app, factory, client, gateway_id = rig
    client.post(f"/api/gateways/{gateway_id}/links", json={"ep": SERIAL_EP["id"]})
    client.delete(f"/api/gateways/{gateway_id}/links", params={"ep": SERIAL_EP["id"]})
    assert app.state.bridge.is_suppressed((gateway_id, SERIAL_EP["id"]))

    again = client.post(f"/api/gateways/{gateway_id}/links", json={"ep": SERIAL_EP["id"]})
    assert again.status_code == 200
    assert again.json()["link"] == {
        "state": "manual",
        "holders": 1,
        "readers": 0,
        "suppressed": False,
    }
    assert not app.state.bridge.is_suppressed((gateway_id, SERIAL_EP["id"]))
    assert len(factory.created) == 2, "断开交还过一次，重连必须真的重开一把钥匙"


def test_disconnecting_an_idle_endpoint_is_not_an_error(rig):
    """没握着也能"断开"：要的就是"从现在起别再自动握它"这一半效果。"""
    app, factory, client, gateway_id = rig
    body = client.delete(
        f"/api/gateways/{gateway_id}/links", params={"ep": NODE_EP["id"]}
    ).json()
    assert body["ok"] is True and body["closed"] is False and body["suppressed"] is True
    assert factory.created == []


def test_disconnect_without_ep_says_why(rig):
    _app, _factory, client, gateway_id = rig
    response = client.delete(f"/api/gateways/{gateway_id}/links")
    assert response.status_code == 422
    assert response.json()["detail"]["reason"] == "ep_required"


# --- 角色闸门 -----------------------------------------------------------------


def test_the_aggregator_instance_can_read_links_but_not_change_them(db_path):
    """读端点表正是汇聚实例该干的事；改物理板子不是。"""
    site_app, _factory = make_app(db_path)
    with TestClient(site_app) as seed:
        site = seed.post("/api/sites", json={"name": "主场", "slug": "home"}).json()
        relay = seed.post(
            "/api/relays", json={"site_id": site["site_id"], "name": "起点塔"}
        ).json()
        gateway = seed.post(
            "/api/gateways",
            json={"relay_id": relay["relay_id"], "name": "pi-1", "base_url": BASE_URL},
        ).json()
    gateway_id = gateway["gateway_id"]

    agg_app, agg_factory = make_app(db_path, role="aggregator")
    with TestClient(agg_app) as client:
        assert client.get(f"/api/gateways/{gateway_id}/links").status_code == 200
        post = client.post(f"/api/gateways/{gateway_id}/links", json={"ep": SERIAL_EP["id"]})
        delete = client.delete(
            f"/api/gateways/{gateway_id}/links", params={"ep": SERIAL_EP["id"]}
        )
    assert post.status_code == 405
    assert post.json()["detail"]["reason"] == "aggregator_read_only"
    assert delete.status_code == 405
    assert agg_factory.created == []


def test_links_of_an_unknown_gateway_is_404(rig):
    _app, _factory, client, _gateway_id = rig
    assert client.get("/api/gateways/9999/links").status_code == 404
