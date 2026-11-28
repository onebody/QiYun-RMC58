# 节点插件内核切片 1 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为工作台插件提供共享的节点绑定、实时遥测、命令客户端、能力闸和服务端写权/模式租约，并在状态栏显示当前节点内核状态。

**Architecture:** 后端继续复用唯一命令通路 `NodeControl.send()`，新增纯内存 `NodeKernelService` 做节点场地校验与租约仲裁；实时链路仍只有一条 `/ws/live`，新增 `telemetry` 帧。前端新增无 Vue 依赖的 `node-kernel.js`，由工作台根实例管理生命周期，现有组件暂不迁移。

**Tech Stack:** Python 3 / FastAPI / SQLAlchemy / pytest；原生 JavaScript ESM / Vue 3 无构建模式 / Node `node --test`；Docker 部署；USB C5 真机与 Chrome 浏览器验收。

---

## 文件地图

### 新建

- `rftrack/backend/app/services/node_kernel.py`：节点场地校验、能力读取、租约状态机、写命令仲裁。
- `rftrack/backend/app/routers/node_kernel.py`：`GET /api/nodes/{id}/kernel`、租约获取与释放路由。
- `rftrack/backend/tests/test_node_kernel.py`：租约、命令兼容、场地与汇聚只读测试。
- `rftrack/frontend/workbench/node-kernel.js`：前端共享内核。
- `rftrack/frontend/workbench/test/node-kernel.test.mjs`：前端绑定、能力、命令、租约与状态条测试。
- `docs/superpowers/plans/2026-11-28-node-plugin-kernel-slice1.md`：本计划。

### 修改

- `rftrack/backend/app/services/capture.py`：解析并发布 `telemetry`，增加发布/未归属计数。
- `rftrack/backend/app/services/live.py`：记住每节点最后一条遥测，写入快照与状态计数。
- `rftrack/backend/app/schemas.py`：扩展 `NodeCommand`，新增租约请求模型。
- `rftrack/backend/app/routers/nodes.py`：命令请求交给 `NodeKernelService.send()`。
- `rftrack/backend/app/main.py`：构造并注册节点内核服务与路由。
- `rftrack/backend/tests/test_capture.py`：遥测发布、未归属与坏帧测试。
- `rftrack/backend/tests/test_live.py`：遥测快照排序、覆盖与计数测试。
- `rftrack/frontend/workbench/live.js`：遥测合并、独立 3 秒新鲜度、换场地清账。
- `rftrack/frontend/workbench/test/support/live-fixture.mjs`：遥测测试夹具。
- `rftrack/frontend/workbench/test/live.test.mjs`：遥测合并与陈旧度测试。
- `rftrack/frontend/workbench/api.js`：节点内核 API 与兼容的命令参数扩展。
- `rftrack/frontend/workbench/test/api.test.mjs`：新 API 路径、请求体与查询参数测试。
- `rftrack/frontend/workbench/app.js`：实例化、启动/停止、状态栏与诊断入口接线。
- `rftrack/frontend/workbench/components/index.js`：更新 deps 说明，加入 `kernel`。

### 不做

- 不新增业务组件或布局页面。
- 不修改固件。
- 不新增数据库表或迁移。
- 不删除 `/app/`。
- 不执行 `git commit`；用户本轮未授权提交。

---

## Task 1: 采集层发布遥测帧

**Files:**
- Modify: `rftrack/backend/app/services/capture.py`
- Test: `rftrack/backend/tests/test_capture.py`

- [ ] **Step 1: 写失败测试**

在 `test_capture.py` 增加：

```python
TELEMETRY = frame(FRAME_TELEMETRY, "telemetry")


def test_a_telemetry_frame_is_published_with_contract_field_names(client, chain):
    main = chain["main"]
    publisher = FakePublisher()
    pipeline = make_pipeline(
        client,
        resolver=FakeResolver({main["gateway_id"]: {main["ep"]: main["addr"]}}),
        publisher=publisher,
    )
    pipeline.tick()
    pipeline.feed(main["gateway_id"], main["ep"], TELEMETRY, transport_addr=main["addr"])
    pipeline.drain_all()
    pipeline.tick()

    (site_id, message), = publisher.messages
    golden = CASES["telemetry"]["parsed"]
    assert site_id == main["site_id"]
    assert message["kind"] == "telemetry"
    assert (message["node_id"], message["gateway_id"]) == (main["node_id"], main["gateway_id"])
    assert message["t_ms"] == golden["tMs"]
    assert message["rotations"] == golden["rotations"]
    assert message["hops_total"] == golden["hopsTotal"]
    assert message["rotation_mhz"] == round(golden["rotationHz"] * 1000)
    assert message["link_fill_pm"] == round(golden["linkFill"] * 1000)
    assert message["heap_free"] == golden["heapFree"]
    assert message["drops"] == golden["drops"]
    assert message["capture_errors"] == golden["captureErrors"]
    assert message["running"] is True
    status = pipeline.status()
    assert status["telemetry_published"] == 1
    assert status["skipped_frames"].get("telemetry") is None


def test_a_telemetry_frame_without_a_claimed_node_is_counted_not_buffered(client, chain):
    main = chain["main"]
    publisher = FakePublisher()
    pipeline = make_pipeline(client, resolver=FakeResolver(), publisher=publisher)
    run(client, pipeline, (main["gateway_id"], main["ep"], TELEMETRY))

    assert publisher.messages == []
    status = pipeline.status()
    assert status["telemetry_unattributed"] == 1
    assert status["pending_points"] == 0
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd rftrack/backend && python3 -m pytest tests/test_capture.py -k telemetry -q`
Expected: FAIL，当前遥测帧进入 `skipped_frames.telemetry`，没有 `telemetry_published`。

- [ ] **Step 3: 实现最小代码**

在 `CapturePipeline.__init__` 计数区增加：

```python
self.telemetry_published = 0
self.telemetry_unattributed = 0
```

在 `_frame()` 的频谱分支后增加遥测分支：

```python
if decoded is not None and piece.type == frame_parser.FRAME_TELEMETRY:
    self._telemetry(endpoint, decoded)
    return
```

在 `_spectrum()` 后增加：

```python
def _telemetry(self, endpoint: _Endpoint, decoded: dict[str, Any]) -> None:
    node = self._node_for(endpoint)
    if node is None:
        self.telemetry_unattributed += 1
        return
    if self.publisher is None:
        return
    try:
        self.publisher.publish(
            node.site_id,
            {
                "kind": "telemetry",
                "ts": utcnow().isoformat(),
                "site_id": node.site_id,
                "gateway_id": node.gateway_id,
                "node_id": node.node_id,
                "transport_addr": node.transport_addr,
                "display_name": node.display_name,
                "ep": endpoint.ep,
                "source": endpoint.source,
                "t_ms": decoded["tMs"],
                "rotations": decoded["rotations"],
                "hops_total": decoded["hopsTotal"],
                "rotation_mhz": round(decoded["rotationHz"] * 1000),
                "hop_us_avg": decoded["hopUsAvg"],
                "hop_us_max": decoded["hopUsMax"],
                "tune_us_avg": decoded["tuneUsAvg"],
                "tune_us_max": decoded["tuneUsMax"],
                "capture_us_avg": decoded["captureUsAvg"],
                "dsp_us_avg": decoded["dspUsAvg"],
                "dsp_us_max": decoded["dspUsMax"],
                "link_fill_pm": round(decoded["linkFill"] * 1000),
                "heap_free": decoded["heapFree"],
                "drops": decoded["drops"],
                "capture_errors": decoded["captureErrors"],
                "running": decoded["running"],
            },
        )
    except Exception as exc:
        self.publisher_errors += 1
        self.log.warning("live telemetry publish failed: %s", exc)
        return
    self.telemetry_published += 1
```

在 `status()` 增加：

```python
"telemetry_published": self.telemetry_published,
"telemetry_unattributed": self.telemetry_unattributed,
```

- [ ] **Step 4: 运行测试**

Run: `cd rftrack/backend && python3 -m pytest tests/test_capture.py -k telemetry -q`
Expected: PASS。

---

## Task 2: LiveHub 快照记住遥测

**Files:**
- Modify: `rftrack/backend/app/services/live.py`
- Test: `rftrack/backend/tests/test_live.py`

- [ ] **Step 1: 写失败测试**

```python
def telemetry_frame(site_id: int, node_id: int, t_ms: int) -> dict:
    return {
        "kind": "telemetry",
        "site_id": site_id,
        "node_id": node_id,
        "ts": "2026-10-29T00:00:00+00:00",
        "source": "real",
        "t_ms": t_ms,
        "rotations": 10,
        "hops_total": 80,
        "rotation_mhz": 1000000,
        "hop_us_avg": 100,
        "hop_us_max": 120,
        "tune_us_avg": 30,
        "tune_us_max": 40,
        "capture_us_avg": 20,
        "dsp_us_avg": 10,
        "dsp_us_max": 15,
        "link_fill_pm": 120,
        "heap_free": 100000,
        "drops": 0,
        "capture_errors": 0,
        "running": True,
    }


def test_the_snapshot_carries_only_the_latest_telemetry_per_node(app, sites):
    main, away = sites
    hub = LiveHub(Settings(db_path=app.state.settings.db_path))
    app.state.live = hub
    hub.publish(main, telemetry_frame(main, 31, 200))
    hub.publish(main, telemetry_frame(main, 30, 100))
    hub.publish(main, telemetry_frame(main, 30, 300))
    hub.publish(away, telemetry_frame(away, 99, 400))

    snapshot = hub.snapshot(main)
    assert [(row["node_id"], row["t_ms"]) for row in snapshot["telemetry"]] == [(30, 300), (31, 200)]
    assert [row["node_id"] for row in hub.snapshot(away)["telemetry"]] == [99]
    assert hub.status()["snapshot_telemetry"] == 3
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd rftrack/backend && python3 -m pytest tests/test_live.py -k telemetry -q`
Expected: FAIL，快照没有 `telemetry`。

- [ ] **Step 3: 实现**

在 `LiveHub.__init__` 增加：

```python
self._telemetry: dict[int, dict[int, dict[str, Any]]] = {}
self._snapshot_telemetry = 0
```

在 `_remember()` 的 `elif kind == "spectrum"` 后增加：

```python
elif kind == "telemetry":
    node_id = message.get("node_id")
    if node_id is not None:
        rows = self._telemetry.setdefault(site_id, {})
        if node_id not in rows:
            self._snapshot_telemetry += 1
        rows[node_id] = message
```

在 `snapshot()` 增加：

```python
"telemetry": [
    self._telemetry[site_id][node_id]
    for node_id in sorted(self._telemetry.get(site_id, {}))
],
```

在 `status()` 增加：

```python
"snapshot_telemetry": self._snapshot_telemetry,
```

- [ ] **Step 4: 运行测试**

Run: `cd rftrack/backend && python3 -m pytest tests/test_live.py -k telemetry -q`
Expected: PASS。

---

## Task 3: 前端实时层合并遥测并独立判陈旧

**Files:**
- Modify: `rftrack/frontend/workbench/live.js`
- Modify: `rftrack/frontend/workbench/test/support/live-fixture.mjs`
- Test: `rftrack/frontend/workbench/test/live.test.mjs`

- [ ] **Step 1: 增加测试夹具**

在 `live-fixture.mjs` 增加：

```js
export const telemetryFrame = (overrides = {}) => ({
  kind: "telemetry",
  ts: "2026-10-29T04:00:00+00:00",
  site_id: 1,
  gateway_id: 20,
  node_id: 30,
  transport_addr: "/dev/ttyAMA0",
  display_name: "板 R1",
  ep: 1,
  source: "real",
  t_ms: 12345,
  rotations: 10,
  hops_total: 80,
  rotation_mhz: 1000000,
  hop_us_avg: 100,
  hop_us_max: 120,
  tune_us_avg: 30,
  tune_us_max: 40,
  capture_us_avg: 20,
  dsp_us_avg: 10,
  dsp_us_max: 15,
  link_fill_pm: 120,
  heap_free: 100000,
  drops: 0,
  capture_errors: 0,
  running: true,
  ...overrides,
});
```

在 `harness()` 的 `createLive` 参数增加：

```js
telemetryStaleAfterS: options.telemetryStaleAfterS ?? 3,
```

- [ ] **Step 2: 写失败测试**

在 `live.test.mjs` 引入 `telemetryFrame`，增加：

```js
test("遥测增量按节点保留最后一帧，并有独立的三秒新鲜度", () => {
  const env = connected();
  env.net.sockets[0].sent(telemetryFrame({ t_ms: 100 }));
  env.time.advance(1000);
  env.net.sockets[0].sent(telemetryFrame({
    ts: "2026-10-29T04:00:01+00:00",
    t_ms: 1100,
    rotations: 11,
  }));
  const row = env.live.node(30);
  assert.equal(row.telemetry.t_ms, 1100);
  assert.equal(row.telemetry.rotations, 11);
  assert.equal(row.telemetryAt, T0 + 1000);
  assert.equal(env.live.telemetryStale(row), false);
  env.time.advance(3001);
  assert.equal(env.live.telemetryStale(row), true);
  assert.equal(env.live.stale(row), false, "遥测过期不能把电平帧也说成过期");
  assert.equal(env.live.status().telemetry, 2);
});

test("快照里的遥测走同一条合并路，旧板随快照消失", () => {
  const env = connected();
  const socket = env.net.sockets[0];
  socket.sent({
    kind: "snapshot",
    site_id: 1,
    samples: [],
    spectra: [],
    events: [],
    telemetry: [telemetryFrame({ node_id: 30 }), telemetryFrame({ node_id: 31 })],
  });
  assert.equal(env.live.node(30).telemetry.running, true);
  socket.sent({ kind: "snapshot", site_id: 1, samples: [], spectra: [], events: [], telemetry: [] });
  assert.equal(env.live.node(30), null);
  assert.equal(env.live.status().telemetry, 2);
});

test("没有 node_id 的遥测只记坏帧，不建节点行", () => {
  const env = connected();
  env.net.sockets[0].sent(telemetryFrame({ node_id: null }));
  assert.equal(env.live.status().nodes, 0);
  assert.equal(env.live.status().bad_frames, 1);
});
```

- [ ] **Step 3: 运行测试确认失败**

Run: `cd rftrack/frontend/workbench && node --test test/live.test.mjs`
Expected: FAIL，`telemetryStale` 不存在，遥测进入未知帧。

- [ ] **Step 4: 实现**

在 `createLive()` 参数增加：

```js
telemetryStaleAfterS = 3,
```

在 state 增加：

```js
lastTelemetryAt: null,
telemetry: 0,
```

在 `ensureNode()` 新行增加：

```js
telemetry: null,
telemetryAt: null,
telemetryVersion: 0,
```

增加：

```js
function mergeTelemetry(frame) {
  const nodeId = frame.node_id;
  if (nodeId === null || nodeId === undefined) {
    state.badFrames += 1;
    return false;
  }
  const node = ensureNode(frame);
  const at = toEpochMs(frame.ts) ?? now();
  node.telemetry = { ...frame, at };
  node.telemetryAt = at;
  node.telemetryVersion += 1;
  state.telemetry += 1;
  state.lastTelemetryAt = at;
  return true;
}
```

在 `ingestSnapshot()` 增加：

```js
for (const frame of message.telemetry || []) mergeTelemetry(frame);
```

在 switch 增加：

```js
case "telemetry":
  mergeTelemetry(message);
  break;
```

换场地清账增加：

```js
state.telemetry = 0;
state.lastTelemetryAt = null;
```

在 `stale()` 后增加：

```js
const telemetryOf = (nodeId) => {
  const row = node(nodeId);
  return row ? row.telemetry : null;
};

const telemetryStale = (row) => {
  if (!row || row.telemetryAt === null) return true;
  return now() - row.telemetryAt > telemetryStaleAfterS * 1000;
};
```

在返回对象导出 `telemetryOf`、`telemetryStale`，在 `status()` 增加：

```js
telemetry: state.telemetry,
last_telemetry_at: state.lastTelemetryAt,
telemetry_stale_after_s: telemetryStaleAfterS,
```

- [ ] **Step 5: 运行测试**

Run: `cd rftrack/frontend/workbench && node --test test/live.test.mjs`
Expected: PASS。

---

## Task 4: 后端 NodeKernelService 内存租约

**Files:**
- Create: `rftrack/backend/app/services/node_kernel.py`
- Test: `rftrack/backend/tests/test_node_kernel.py`

- [ ] **Step 1: 写失败测试**

```python
from fastapi.testclient import TestClient

from app.main import create_app
from test_node_control import make_rig


def test_monitor_read_leases_coexist_and_release_returns_to_monitor(db_path):
    rig = make_rig(db_path)
    with TestClient(rig.app) as client:
        node_id = rig.nodes["serial"]["node_id"]
        first = client.post(
            f"/api/nodes/{node_id}/kernel/lease",
            params={"site": rig.site_id},
            json={"mode": "monitor", "owner": "a", "ttl_s": 30, "write_access": False},
        )
        second = client.post(
            f"/api/nodes/{node_id}/kernel/lease",
            params={"site": rig.site_id},
            json={"mode": "monitor", "owner": "b", "ttl_s": 30, "write_access": False},
        )
        assert first.status_code == second.status_code == 200
        state = client.get(f"/api/nodes/{node_id}/kernel", params={"site": rig.site_id}).json()
        assert state["mode"] == "monitor"
        assert len(state["leases"]) == 2
        for lease in (first.json(), second.json()):
            assert client.delete(
                f"/api/nodes/{node_id}/kernel/lease/{lease['id']}",
                params={"site": rig.site_id},
            ).status_code == 200
        state = client.get(f"/api/nodes/{node_id}/kernel", params={"site": rig.site_id}).json()
        assert state["leases"] == []
        assert state["mode"] == "monitor"


def test_a_write_lease_is_exclusive_and_conflict_names_the_holder(db_path):
    rig = make_rig(db_path)
    with TestClient(rig.app) as client:
        node_id = rig.nodes["serial"]["node_id"]
        payload = {"mode": "monitor", "owner": "writer", "ttl_s": 30, "write_access": True}
        assert client.post(
            f"/api/nodes/{node_id}/kernel/lease", params={"site": rig.site_id}, json=payload
        ).status_code == 200
        blocked = client.post(
            f"/api/nodes/{node_id}/kernel/lease",
            params={"site": rig.site_id},
            json={"mode": "monitor", "owner": "reader", "ttl_s": 30, "write_access": False},
        )
        assert blocked.status_code == 409
        assert blocked.json()["reason"] == "lease_conflict"
        assert blocked.json()["holders"][0]["owner"] == "writer"


def test_timer_mode_is_exclusive_even_without_write_access(db_path):
    rig = make_rig(db_path)
    with TestClient(rig.app) as client:
        node_id = rig.nodes["serial"]["node_id"]
        assert client.post(
            f"/api/nodes/{node_id}/kernel/lease",
            params={"site": rig.site_id},
            json={"mode": "timer", "owner": "timer", "ttl_s": 30, "write_access": False},
        ).status_code == 200
        blocked = client.post(
            f"/api/nodes/{node_id}/kernel/lease",
            params={"site": rig.site_id},
            json={"mode": "monitor", "owner": "other", "ttl_s": 30, "write_access": False},
        )
        assert blocked.status_code == 409
        state = client.get(f"/api/nodes/{node_id}/kernel", params={"site": rig.site_id}).json()
        assert state["mode"] == "timer"


def test_same_owner_same_mode_renews_but_mode_change_requires_release(db_path):
    rig = make_rig(db_path)
    with TestClient(rig.app) as client:
        node_id = rig.nodes["serial"]["node_id"]
        url = f"/api/nodes/{node_id}/kernel/lease"
        payload = {"mode": "monitor", "owner": "same", "ttl_s": 30, "write_access": False}
        first = client.post(url, params={"site": rig.site_id}, json=payload).json()
        renewed = client.post(url, params={"site": rig.site_id}, json=payload).json()
        assert renewed["id"] == first["id"]
        changed = client.post(
            url,
            params={"site": rig.site_id},
            json={**payload, "mode": "power", "write_access": True},
        )
        assert changed.status_code == 409
        assert changed.json()["reason"] == "lease_mode_change"


def test_expired_lease_is_removed_lazily(db_path):
    rig = make_rig(db_path)
    with TestClient(rig.app) as client:
        node_id = rig.nodes["serial"]["node_id"]
        lease = client.post(
            f"/api/nodes/{node_id}/kernel/lease",
            params={"site": rig.site_id},
            json={"mode": "monitor", "owner": "old", "ttl_s": 5, "write_access": True},
        ).json()
        rig.app.state.node_kernel._leases[node_id][lease["id"]].expires_mono -= 301
        state = client.get(f"/api/nodes/{node_id}/kernel", params={"site": rig.site_id}).json()
        assert state["leases"] == []


def test_fixed_node_from_another_site_is_rejected(db_path):
    rig = make_rig(db_path)
    with TestClient(rig.app) as client:
        node_id = rig.nodes["serial"]["node_id"]
        response = client.get(
            f"/api/nodes/{node_id}/kernel", params={"site": rig.site_id + 1000}
        )
        assert response.status_code == 409
        assert response.json()["reason"] == "node_site_mismatch"


def test_old_command_request_still_works_and_query_needs_no_lease(db_path):
    rig = make_rig(db_path)
    with TestClient(rig.app) as client:
        node_id = rig.nodes["serial"]["node_id"]
        assert client.post(f"/api/nodes/{node_id}/command", json={"command": "STATUS?"}).status_code == 200
        response = client.post(
            f"/api/nodes/{node_id}/command",
            json={"command": "STATUS?", "write": False, "site": rig.site_id},
        )
        assert response.status_code == 200


def test_write_command_with_invalid_lease_is_rejected_and_no_lease_gets_short_lease(db_path):
    rig = make_rig(db_path)
    with TestClient(rig.app) as client:
        node_id = rig.nodes["serial"]["node_id"]
        invalid = client.post(
            f"/api/nodes/{node_id}/command",
            json={"command": "GAIN 45", "write": True, "lease_id": "missing", "site": rig.site_id},
        )
        assert invalid.status_code == 409
        assert invalid.json()["reason"] == "lease_conflict"
        ok = client.post(
            f"/api/nodes/{node_id}/command",
            json={"command": "GAIN 45", "write": True, "site": rig.site_id},
        )
        assert ok.status_code == 200
        state = client.get(f"/api/nodes/{node_id}/kernel", params={"site": rig.site_id}).json()
        assert state["leases"] == []
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd rftrack/backend && python3 -m pytest tests/test_node_kernel.py -q`
Expected: FAIL，`node_kernel` 服务与路由不存在。

- [ ] **Step 3: 实现服务**

创建 `node_kernel.py`：

```python
from __future__ import annotations

import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta
from time import monotonic
from typing import Any

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import Settings
from ..database import Database
from ..models import Gateway, Node, Relay, utcnow
from .capabilities import render_capabilities
from .hierarchy import conflict, not_found
from .node_control import NodeControl

MODES = ("monitor", "timer", "power", "flashing")


@dataclass
class Lease:
    id: str
    node_id: int
    mode: str
    owner: str
    write_access: bool
    expires_mono: float
    expires_at: datetime

    def public(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "mode": self.mode,
            "owner": self.owner,
            "write_access": self.write_access,
            "expires_at": self.expires_at.isoformat(),
        }


class NodeKernelService:
    def __init__(self, db: Database, settings: Settings, control: NodeControl) -> None:
        self.db = db
        self.settings = settings
        self.control = control
        self._leases: dict[int, dict[str, Lease]] = {}

    def _purge(self, node_id: int, now: float | None = None) -> None:
        current = monotonic() if now is None else now
        rows = self._leases.get(node_id, {})
        for lease_id, lease in list(rows.items()):
            if lease.expires_mono <= current:
                del rows[lease_id]
        if not rows:
            self._leases.pop(node_id, None)

    def _node(self, node_id: int, site_id: int) -> tuple[Node, int]:
        with self.db.scope() as session:
            row = session.execute(
                select(Node, Relay.site_id)
                .join(Gateway, Node.gateway_id == Gateway.gateway_id)
                .join(Relay, Gateway.relay_id == Relay.relay_id)
                .where(Node.node_id == node_id)
            ).first()
            if row is None:
                raise not_found("node", node_id)
            node, actual_site = row
            if actual_site != site_id:
                raise conflict(
                    "node_site_mismatch",
                    node_id=node_id,
                    expected_site_id=site_id,
                    actual_site_id=actual_site,
                )
            return node, actual_site

    def state(self, node_id: int, site_id: int) -> dict[str, Any]:
        node, actual_site = self._node(node_id, site_id)
        self._purge(node_id)
        rows = sorted(self._leases.get(node_id, {}).values(), key=lambda row: row.expires_at)
        exclusive = [row for row in rows if row.write_access or row.mode != "monitor"]
        capabilities, _ = render_capabilities(node.capabilities_json)
        return {
            "node_id": node_id,
            "site_id": actual_site,
            "capabilities": capabilities,
            "mode": exclusive[0].mode if exclusive else "monitor",
            "leases": [row.public() for row in rows],
            "server_time": utcnow().isoformat(),
        }

    def acquire(
        self,
        node_id: int,
        site_id: int,
        *,
        mode: str,
        owner: str,
        ttl_s: int,
        write_access: bool,
    ) -> dict[str, Any]:
        self._node(node_id, site_id)
        if mode not in MODES:
            raise conflict("lease_mode_invalid", mode=mode)
        if not owner or len(owner) > 120:
            raise conflict("lease_owner_invalid")
        if not 5 <= ttl_s <= 300:
            raise conflict("lease_ttl_invalid", ttl_s=ttl_s)
        self._purge(node_id)
        rows = self._leases.setdefault(node_id, {})
        same = next((row for row in rows.values() if row.owner == owner), None)
        if same is not None:
            if same.mode != mode or same.write_access != write_access:
                raise conflict("lease_mode_change", owner=owner, current_mode=same.mode)
            same.expires_mono = monotonic() + ttl_s
            same.expires_at = utcnow() + timedelta(seconds=ttl_s)
            return same.public()
        exclusive = write_access or mode != "monitor"
        for row in rows.values():
            if exclusive or row.write_access or row.mode != "monitor":
                raise conflict(
                    "lease_conflict",
                    mode=mode,
                    holders=[row.public() for row in rows.values()],
                )
        lease = Lease(
            id=secrets.token_urlsafe(18),
            node_id=node_id,
            mode=mode,
            owner=owner,
            write_access=write_access,
            expires_mono=monotonic() + ttl_s,
            expires_at=utcnow() + timedelta(seconds=ttl_s),
        )
        rows[lease.id] = lease
        return lease.public()

    def release(self, node_id: int, site_id: int, lease_id: str) -> dict[str, Any]:
        self._node(node_id, site_id)
        self._purge(node_id)
        rows = self._leases.get(node_id, {})
        lease = rows.pop(lease_id, None)
        if lease is None:
            raise HTTPException(404, {"reason": "lease_not_found", "lease_id": lease_id})
        if not rows:
            self._leases.pop(node_id, None)
        return {"released": lease.id, **self.state(node_id, site_id)}

    async def send(
        self,
        node_id: int,
        command: str,
        *,
        write: bool,
        lease_id: str | None,
        site_id: int | None,
    ) -> dict[str, Any]:
        if not write:
            if site_id is not None:
                self._node(node_id, site_id)
            return await self.control.send(node_id, command)
        if site_id is None:
            raise conflict("site_required")
        self._node(node_id, site_id)
        if lease_id is None:
            state = self.state(node_id, site_id)
            lease = self.acquire(
                node_id,
                site_id,
                mode=state["mode"],
                owner="command:ephemeral",
                ttl_s=5,
                write_access=True,
            )
            try:
                return await self.control.send(node_id, command)
            finally:
                self.release(node_id, site_id, lease["id"])
        self._purge(node_id)
        lease = self._leases.get(node_id, {}).get(lease_id)
        if lease is None or not lease.write_access:
            raise conflict("lease_conflict", lease_id=lease_id)
        return await self.control.send(node_id, command)
```

- [ ] **Step 4: 实现路由与装配**

创建 `routers/node_kernel.py`：

```python
from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy.orm import Session

from ..deps import get_session, require_writable_session
from ..schemas import NodeLeaseCreate

router = APIRouter(prefix="/api/nodes", tags=["node-kernel"])


@router.get("/{node_id}/kernel")
def kernel_state(
    node_id: int,
    request: Request,
    site: int = Query(...),
    session: Session = Depends(get_session),
):
    return request.app.state.node_kernel.state(node_id, site)


@router.post("/{node_id}/kernel/lease")
def acquire_lease(
    node_id: int,
    body: NodeLeaseCreate,
    request: Request,
    site: int = Query(...),
    session: Session = Depends(require_writable_session),
):
    return request.app.state.node_kernel.acquire(
        node_id, site, mode=body.mode, owner=body.owner,
        ttl_s=body.ttl_s, write_access=body.write_access,
    )


@router.delete("/{node_id}/kernel/lease/{lease_id}")
def release_lease(
    node_id: int,
    lease_id: str,
    request: Request,
    site: int = Query(...),
    session: Session = Depends(require_writable_session),
):
    return request.app.state.node_kernel.release(node_id, site, lease_id)
```

在 `schemas.py` 增加：

```python
class NodeLeaseCreate(BaseModel):
    mode: str = "monitor"
    owner: str = Field(min_length=1, max_length=120)
    ttl_s: int = Field(default=30, ge=5, le=300)
    write_access: bool = False


class NodeCommand(BaseModel):
    command: str
    write: bool = False
    lease_id: str | None = None
    site: int | None = None
```

在 `main.py` 导入并构造：

```python
from .routers import node_kernel as node_kernel_routes
from .services.node_kernel import NodeKernelService

node_kernel = NodeKernelService(db, settings, control)
app.state.node_kernel = node_kernel
app.include_router(node_kernel_routes.router)
```

在 `routers/nodes.py` 的命令端点改为：

```python
return await request.app.state.node_kernel.send(
    node_id,
    body.command,
    write=body.write,
    lease_id=body.lease_id,
    site_id=body.site,
)
```

- [ ] **Step 5: 运行测试**

Run: `cd rftrack/backend && python3 -m pytest tests/test_node_kernel.py tests/test_node_control.py -q`
Expected: PASS。

---

## Task 5: 前端 API 与共享节点内核

**Files:**
- Modify: `rftrack/frontend/workbench/api.js`
- Modify: `rftrack/frontend/workbench/test/api.test.mjs`
- Create: `rftrack/frontend/workbench/node-kernel.js`
- Create: `rftrack/frontend/workbench/test/node-kernel.test.mjs`

- [ ] **Step 1: 写 API 失败测试**

在 `api.test.mjs` 增加断言：`nodeCommand(1, "STATUS?", {write:true, lease_id:"l", site:2})` 发出的请求体为 `{"command":"STATUS?","write":true,"lease_id":"l","site":2}`；`nodeKernel(1, 2)` 请求 `/api/nodes/1/kernel?site=2`；获取租约 POST 到 `/api/nodes/1/kernel/lease?site=2`；释放 DELETE 到 `/api/nodes/1/kernel/lease/l?site=2`。

- [ ] **Step 2: 运行确认失败**

Run: `cd rftrack/frontend/workbench && node --test test/api.test.mjs`
Expected: FAIL，新方法不存在。

- [ ] **Step 3: 扩展 API**

```js
nodeCommand: (nodeId, command, options = {}) =>
  send("POST", `/api/nodes/${nodeId}/command`, { command, ...options }),
nodeKernel: (nodeId, site) => get(`/api/nodes/${nodeId}/kernel`, { site }),
acquireNodeLease: (nodeId, site, payload) =>
  send("POST", `/api/nodes/${nodeId}/kernel/lease`, payload, { site }),
releaseNodeLease: (nodeId, site, leaseId) =>
  send("DELETE", `/api/nodes/${nodeId}/kernel/lease/${encodeURIComponent(leaseId)}`, undefined, { site }),
```

- [ ] **Step 4: 写内核失败测试**

```js
import assert from "node:assert/strict";
import test from "node:test";
import { createNodeKernel } from "../node-kernel.js";

const context = {
  state: {
    siteId: 1,
    nodeId: 10,
    nodes: [
      { node_id: 10, site_id: 1, display_name: "A", capabilities: { levels: { supported: true } } },
      { node_id: 20, site_id: 2, display_name: "B", capabilities: {} },
    ],
  },
};
const live = {
  node: () => null,
  telemetryOf: () => null,
  telemetryStale: () => true,
  status: () => ({ status: "open" }),
};
const commands = [];
const api = {
  nodeKernel: async () => ({ mode: "monitor", capabilities: { levels: { supported: true } }, leases: [] }),
  nodeCommand: async (...args) => { commands.push(args); return { command: args[1] }; },
  acquireNodeLease: async () => ({ id: "lease-1", mode: "timer", write_access: true }),
  releaseNodeLease: async () => ({ released: "lease-1" }),
};
const timers = { setInterval: () => 1, clearInterval: () => {} };
const kernel = createNodeKernel({ api, context, live, timers, now: () => 0 });

test("selected 跟随当前节点，fixed 校验当前场地", () => {
  kernel.configure("a", { node_mode: "selected" });
  assert.equal(kernel.resolve("a").node.node_id, 10);
  kernel.configure("b", { node_mode: "fixed", node_id: 20 });
  assert.equal(kernel.resolve("b").state, "node_site_mismatch");
});

test("能力只认 supported === true", () => {
  kernel.configure("a", { node_mode: "selected" });
  assert.doesNotThrow(() => kernel.requireCapability("a", "levels"));
  assert.throws(() => kernel.requireCapability("a", "spectrum"), /spectrum/);
});

test("写命令携带当前租约，释放后清空句柄", async () => {
  kernel.configure("a", { node_mode: "selected", write_access: true, mode: "timer" });
  await kernel.acquire("a");
  await kernel.command("a", "STATUS?", { write: true });
  assert.deepEqual(commands.at(-1), [10, "STATUS?", { write: true, lease_id: "lease-1", site: 1 }]);
  await kernel.release("a");
  assert.equal(kernel.resolve("a").config.leaseId, null);
});
```

- [ ] **Step 5: 运行确认失败**

Run: `cd rftrack/frontend/workbench && node --test test/node-kernel.test.mjs`
Expected: FAIL，模块不存在。

- [ ] **Step 6: 实现 `node-kernel.js`**

```js
const DEFAULTS = {
  node_mode: "selected",
  node_id: null,
  refresh_ms: 1000,
  write_access: false,
  mode: "monitor",
};
const MODES = new Set(["monitor", "timer", "power", "flashing"]);

function normalize(config = {}) {
  const nodeMode = config.node_mode === "fixed" ? "fixed" : "selected";
  const mode = MODES.has(config.mode) ? config.mode : "monitor";
  const refresh = Number(config.refresh_ms);
  return {
    node_mode: nodeMode,
    node_id: config.node_id === null || config.node_id === undefined ? null : Number(config.node_id),
    refresh_ms: Number.isFinite(refresh) ? Math.min(600000, Math.max(200, refresh)) : 1000,
    write_access: config.write_access === true,
    mode,
  };
}

export function createNodeKernel({ api, context, live, timers = globalThis, now = () => Date.now() }) {
  const instances = new Map();
  let timer = null;

  function resolve(instanceId) {
    const config = instances.get(instanceId);
    if (!config) return { state: "node_missing", reason: "instance_not_configured" };
    if (!context.state.siteId) return { state: "no_site", reason: "no_site" };
    const id = config.node_mode === "fixed" ? config.node_id : context.state.nodeId;
    if (id === null || id === undefined) return { state: "no_node", reason: "no_node" };
    const node = context.state.nodes.find((row) => row.node_id === Number(id)) || null;
    if (!node) return { state: "node_missing", reason: "node_missing" };
    if (Number(node.site_id) !== Number(context.state.siteId)) {
      return { state: "node_site_mismatch", reason: "node_site_mismatch" };
    }
    const row = live.node(node.node_id);
    const telemetry = live.telemetryOf(node.node_id);
    let data = "empty";
    if (row || telemetry) {
      data = live.telemetryStale(row) ? "stale" : "fresh";
    } else if (live.status().status !== "open") {
      data = "offline";
    }
    return {
      state: "ready",
      node,
      live: row,
      telemetry,
      kernel: config.kernel || null,
      data,
      reason: null,
      config,
    };
  }

  async function refresh(instanceId) {
    const resolved = resolve(instanceId);
    if (resolved.state !== "ready") {
      instances.get(instanceId).kernel = null;
      return resolved;
    }
    try {
      resolved.config.kernel = await api.nodeKernel(resolved.node.node_id, context.state.siteId);
    } catch (error) {
      resolved.config.error = error;
    }
    return resolved;
  }

  function configure(instanceId, config) {
    const previous = instances.get(instanceId);
    if (previous && previous.leaseId) {
      api.releaseNodeLease(previous.leaseNodeId, context.state.siteId, previous.leaseId).catch(() => {});
    }
    instances.set(instanceId, { ...normalize(config), kernel: null, leaseId: null, leaseNodeId: null, error: null });
  }

  async function remove(instanceId) {
    const config = instances.get(instanceId);
    if (config && config.leaseId) {
      await api.releaseNodeLease(config.leaseNodeId, context.state.siteId, config.leaseId);
    }
    instances.delete(instanceId);
  }

  function requireCapability(instanceId, name) {
    const resolved = resolve(instanceId);
    if (resolved.state !== "ready") {
      const error = new Error(resolved.reason);
      error.reason = resolved.reason;
      throw error;
    }
    const declared = resolved.node.capabilities && resolved.node.capabilities[name];
    if (!declared || declared.supported !== true) {
      const error = new Error(`${name} unsupported`);
      error.reason = declared && declared.reason ? declared.reason : "undeclared";
      throw error;
    }
    return declared;
  }

  async function acquire(instanceId) {
    const resolved = resolve(instanceId);
    if (resolved.state !== "ready") throw new Error(resolved.reason);
    const config = resolved.config;
    config.kernel = await api.acquireNodeLease(resolved.node.node_id, context.state.siteId, {
      mode: config.mode,
      owner: instanceId,
      ttl_s: 30,
      write_access: config.write_access || config.mode !== "monitor",
    });
    config.leaseId = config.kernel.id;
    config.leaseNodeId = resolved.node.node_id;
    return config.kernel;
  }

  async function release(instanceId) {
    const config = instances.get(instanceId);
    if (!config || !config.leaseId) return null;
    const result = await api.releaseNodeLease(
      config.leaseNodeId,
      context.state.siteId,
      config.leaseId
    );
    config.leaseId = null;
    config.leaseNodeId = null;
    config.kernel = result;
    return result;
  }

  async function command(instanceId, command, { write = false } = {}) {
    const resolved = resolve(instanceId);
    if (resolved.state !== "ready") throw new Error(resolved.reason);
    return api.nodeCommand(resolved.node.node_id, command, {
      write,
      lease_id: write ? resolved.config.leaseId : null,
      site: context.state.siteId,
    });
  }

  function selected() {
    return resolve("__statusbar__");
  }

  function start() {
    if (timer !== null) return;
    timer = timers.setInterval(() => {
      refresh("__statusbar__").catch(() => {});
    }, 1000);
  }

  function stop() {
    if (timer !== null) timers.clearInterval(timer);
    timer = null;
  }

  function statusParts() {
    const resolved = selected();
    if (resolved.state !== "ready") {
      return [{ label: "节点内核", value: resolved.reason, tone: "warn" }];
    }
    const kernel = resolved.kernel;
    const mode = kernel ? kernel.mode : resolved.config.mode;
    const writable = kernel && kernel.leases && kernel.leases.some((row) => row.write_access);
    const data = resolved.data === "fresh" ? "遥测新鲜" : resolved.data === "stale" ? "遥测过期" : "遥测无数据";
    return [{
      label: "节点内核",
      value: `${resolved.node.display_name} · ${mode} · ${writable ? "可写" : "只读"} · ${data}`,
      tone: resolved.data === "fresh" ? "ok" : resolved.data === "stale" ? "warn" : "muted",
    }];
  }

  configure("__statusbar__", { node_mode: "selected", refresh_ms: 1000 });
  return { configure, remove, resolve, requireCapability, command, acquire, release, selected, start, stop, statusParts };
}
```

- [ ] **Step 7: 运行前端测试**

Run: `cd rftrack/frontend/workbench && node --test test/api.test.mjs test/node-kernel.test.mjs`
Expected: PASS。

---

## Task 6: 工作台状态栏与生命周期接线

**Files:**
- Modify: `rftrack/frontend/workbench/app.js`
- Modify: `rftrack/frontend/workbench/components/index.js`

- [ ] **Step 1: 实现接线**

在 `app.js` 增加导入：

```js
import { createNodeKernel } from "./node-kernel.js";
```

在 `live` 之后构造：

```js
const kernel = createNodeKernel({ api, context, live, timers: globalThis });
```

在 `deps` 加入 `kernel`：

```js
const deps = { store, context, live, kernel, actions, signal, registry, api };
```

在 `statusBar()` 合并状态片段：

```js
const parts = [workspaceStatus({ pathname: globalThis.location.pathname })]
  .concat(bar.parts, kernel.statusParts());
```

在 `boot()` 的 `live.attach(...)` 后：

```js
kernel.start();
await kernel.refreshSelected();
```

在 `onBeforeUnmount` 的 `live.close()` 前：

```js
kernel.stop();
```

更新诊断入口与返回值：

```js
globalThis.rftrackWorkbench = { api, context, store, registry, actions, live, kernel, instance, app };
return { api, context, store, actions, live, kernel, app: instance };
```

在 `node-kernel.js` 返回对象增加：

```js
refreshSelected: () => refresh("__statusbar__"),
```

- [ ] **Step 2: 更新组件工厂说明**

在 `components/index.js` 的 deps 文档加入 `kernel`，不改任何组件实现。

- [ ] **Step 3: 运行全量前端测试**

Run: `cd rftrack/frontend/workbench && node --test test/*.test.mjs`
Expected: PASS，现有注册表、实时与组件测试不降。

---

## Task 7: 全量后端回归与契约自检

**Files:**
- Modify: 仅修复本切片引入的失败，不触碰并行 WIP 的无关行为。

- [ ] **Step 1: 运行后端全量测试**

Run: `cd rftrack/backend && python3 -m pytest -q`
Expected: PASS；若出现并行 WIP 的既有失败，先记录测试名与根因，不擅自改无关模块。

- [ ] **Step 2: 运行接口契约探针**

使用现有 `TestClient` 验证：

```python
state = client.get(f"/api/nodes/{node_id}/kernel", params={"site": site_id}).json()
assert state["mode"] == "monitor"
assert state["leases"] == []
assert "levels" in state["capabilities"]
```

- [ ] **Step 3: 静态检查**

Run: `python3 -m compileall -q app`
Expected: 退出码 0。

---

## Task 8: Docker 重建与 C5 真机验收

**Files:**
- 不修改业务代码；只重建当前环境并采集证据。

- [ ] **Step 1: 重建后端**

Run: `docker compose up -d --build backend`
Expected: 容器 healthy，`/api/health` 返回 200，新增 `capture.telemetry_published` 与 `live.snapshot_telemetry` 字段存在。

- [ ] **Step 2: 验证遥测真实增长**

连接 USB C5，记录 `/api/health` 两次快照：

```bash
curl -s http://127.0.0.1:9999/api/health > /tmp/rftrack-health-before.json
sleep 3
curl -s http://127.0.0.1:9999/api/health > /tmp/rftrack-health-after.json
```

Expected: `capture.telemetry_published` 增长；`capture.skipped_frames.telemetry` 不增长；`live.snapshot_telemetry >= 1`。

- [ ] **Step 3: 浏览器验收**

打开 `/workbench/`，通过 Chrome DevTools MCP 检查：

1. 状态栏存在 `data-label="节点内核"`，文本包含当前 C5 名称、`monitor`、`只读`、`遥测新鲜`。
2. `window.rftrackWorkbench.kernel.selected().node.node_id` 等于当前 C5 的 `node_id`。
3. 执行一次只读命令：

```js
await window.rftrackWorkbench.kernel.command("__statusbar__", "STATUS?")
```

Expected: 返回真实板端应答。

4. 获取并释放短租约：

```js
await window.rftrackWorkbench.kernel.acquire("__statusbar__")
await window.rftrackWorkbench.kernel.release("__statusbar__")
```

Expected: `GET /api/nodes/{id}/kernel?site=...` 的 `leases` 回到空数组，`mode` 回到 `monitor`。

- [ ] **Step 4: 断连与恢复**

断开 C5 物理链路，等待超过 3 秒，状态条应显示 `遥测过期` 或 `遥测无数据`；重连并等待新帧后恢复 `遥测新鲜`。只观察并记录，不杀用户进程、不删桥连接。

- [ ] **Step 5: 验收结论分区**

最终报告必须分三区：

- **源码/自动化证据**：测试命令、通过数量、关键契约。
- **真机实测证据**：健康计数差值、状态条文本、真实 `STATUS?` 应答。
- **环境限制/未验证项**：未执行会改变设备模式的写命令；多点干扰等后续切片不在此次结论内。

---

## 计划自检

- 规格 §3 节点绑定与能力闸：Task 5。
- 规格 §4 遥测契约、快照与独立新鲜度：Task 1–3。
- 规格 §5 命令兼容、租约 API、仲裁与 TTL：Task 4–5。
- 规格 §6 前端接口与状态词表：Task 5–6。
- 规格 §7 错误、兼容与回退：Task 1–5，未新增迁移。
- 规格 §8 安全边界：Task 4 路由继续使用 `require_writable_session`，命令仍走 `NodeControl.send()`。
- 规格 §9 自动化与 C5 真机验收：Task 7–8。
- 无数据库迁移、无业务页面、无固件修改、无提交动作。
