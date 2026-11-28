# 连接节点向导 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给站点工作台一个显式的「连接节点」入口：方式向导 + 已发现端点列表，能真建链路（acquire + PROTOCOL MONITOR + INFO 探答）也能真断（suppression + force_close，把 tty 交还回去且不被自动收养接回）。

**Architecture:** 连接态是 `BridgeHub` 的运行时会话态，不落库。新增 `services/link_control.py` 管手动持有表与探答；`BridgeHub` 加 suppression/force_close；`BootstrapRunner` 加一处跳过钩子（WIP 文件，用户已批准最小改动）。路由挂在既有 `routers/gateways.py`（避开 WIP 的 `main.py`），`LinkControl` 按 `app.state` 惰性构造。前端是一枚工具栏按钮 + 全局模态组件 `connect-wizard.js`，组件只调 `deps.actions.*`。

**Tech Stack:** FastAPI + SQLAlchemy + SQLite；`websockets` 上游客户端；Vue 3 CDN 无构建 ESM；`pytest` / `node --test` / Playwright chromium。

**设计文档:** `docs/superpowers/specs/2026-11-28-node-link-wizard-design.md`

**边界（硬约束）:** `app/config.py`、`app/main.py`、`app/routers/bridge.py` 与两份未跟踪 docs 属并行会话 WIP，**只读不写**；`app/services/bootstrap.py` 只允许 suppression 钩子那几行。不 commit（除非用户当轮明确要求）。

---

### Task 1: BridgeHub 的 suppression 与 force_close

**Files:**
- Modify: `rftrack/backend/app/services/ws_bridge.py`
- Test: `rftrack/backend/tests/test_ws_bridge.py`（追加，沿用文件里既有的 `FakeFactory`/`Page` 夹具）

- [ ] **Step 1: 写失败测试**

在 `test_ws_bridge.py` 末尾追加（`Rig` 的构造方式照抄文件里既有测试）：

```python
def test_acquire_refused_while_suppressed(rig):
    hub = rig.app.state.bridge
    key = (rig.gateway_id, EP)
    hub.suppress(key)
    with pytest.raises(Refused) as caught:
        asyncio.run(hub.acquire(Link(gateway_id=key[0], ep=EP, url="ws://x/serial?ep=" + EP)))
    assert caught.value.reason == "manual_hold"
    assert hub.suppressed_keys() == [key]
```

（`suppress` 是同步方法，`acquire` 要跑在循环里；用文件里既有的 `asyncio.run` / `Page` 手法，别用 `TestClient.websocket_connect`——每条连接新起一个事件循环。）

再补三条：`force_close` 关掉上游并给读者 1000；无会话时 `force_close` 返回 `False`；`serve` 在 suppressed 期间照常接页（透传语义不变）；`status()["suppressed"]` 列出 `"<gw>:<ep>"`。

- [ ] **Step 2: 跑红** — `cd rftrack/backend && /opt/homebrew/bin/python3 -m pytest tests/test_ws_bridge.py -q`，期望新测试 `AttributeError: 'BridgeHub' object has no attribute 'suppress'`。

- [ ] **Step 3: 实现**

```python
#: 手动断开后拒绝自动持有的理由词。与桥的 `busy` 不同源：`busy` 是"钥匙在别人手上"，
#: 这一条是"有人明确要求别再握它"。
MANUAL_HOLD = "manual_hold"
```

`BridgeHub.__init__` 末尾加 `self._suppressed: set[tuple[int, str]] = set()`；新增四个方法（`suppress/unsuppress/is_suppressed/suppressed_keys`）；`acquire` 开头加：

```python
        if key in self._suppressed:
            raise Refused(MANUAL_HOLD)
```

`force_close`：

```python
    async def force_close(self, key, reason: str = "manual_disconnect") -> bool:
        """无视剩余持有者与读者，把这条端点整个交还回去。返回有没有真关到东西。

        与 `release` 的区别正是"不等最后一个使用者走"：手动断开要的是**现在**把 tty 还回去，
        而其它持有者（自动收养、命令通路）自己那份会话会随之失效，由它们的心跳收账。
        """
        session = self._sessions.get(key)
        if session is None:
            return False
        await self._drop(key, session, 1000, reason)
        return True
```

`status()` 加 `"suppressed": [f"{gw}:{ep}" for gw, ep in sorted(self._suppressed)]`。

- [ ] **Step 4: 跑绿** — 同 Step 2 命令，期望全绿（含既有用例不回归）。

### Task 2: BootstrapRunner 跳过被手动断开的端点

**Files:**
- Modify: `rftrack/backend/app/services/bootstrap.py`（WIP：只加钩子与 `paused` 计数）
- Test: `rftrack/backend/tests/test_bootstrap_pause.py`（新）

- [ ] **Step 1: 写失败测试**（不起 lifespan，直接构造 runner + 假 hub + 假 transport）

```python
class FakeHub:
    def __init__(self, suppressed): self._suppressed = set(suppressed); self.acquired = []
    def is_suppressed(self, key): return key in self._suppressed
    async def acquire(self, link): self.acquired.append((link.gateway_id, link.ep)); return object()

class FakeTransport:
    def fetch(self, url, timeout_s):
        return FetchResult(200, {"endpoints": [
            {"id": "serial:/dev/a", "kind": "serial", "path": "/dev/a", "online": True},
            {"id": "serial:/dev/b", "kind": "serial", "path": "/dev/b", "online": True},
        ]}, 1, None)
```

断言：`/dev/a` 被 suppress 时，`await runner._ensure_gateway(gateway)` 只 acquire `/dev/b`，`runner.paused == 1`，`runner.failures == 0`。

- [ ] **Step 2: 跑红** — `/opt/homebrew/bin/python3 -m pytest tests/test_bootstrap_pause.py -q`，期望 `assert 2 == 1`（两条都被 acquire）。

- [ ] **Step 3: 实现**（`_ensure_gateway` 循环内）

```python
            if key in self._sessions:
                continue  # 已经握着了
            if self.hub.is_suppressed(key):
                # 有人在向导里手动断开过：不许再自动收养，也不许把这件事记成失败——
                # `failures`/`last_error` 一旦为"手动断开"空涨，运营者就会开始忽略它。
                self.paused += 1
                continue
            await self._acquire(gateway, ep)
```

`__init__` 加 `self.paused = 0`（注释：累计跳过次数，每拍每条各加一次，不是"当前几条被断"）；`status()` 加 `"paused": self.paused`。

- [ ] **Step 4: 跑绿。**

### Task 3: LinkControl 服务

**Files:**
- Create: `rftrack/backend/app/services/link_control.py`
- Modify: `rftrack/backend/app/services/node_control.py`（只加 `manual_hold` 的人话映射）

- [ ] **Step 1:** 按设计文档 §4.3 写模块（文件头注释说清三条口径：不开第二条上游、端点只能问桥、连接态不落库）。关键实现：

```python
MONITOR_SETTLE_S = 0.3  # 与 bootstrap 同一条顺序：切 MONITOR 后给板子一拍再问 INFO

def link_control(app) -> "LinkControl":
    """按 `app.state` 惰性构造。`main.py` 是并行会话的 WIP，这一轮不在那里装配。"""
    existing = getattr(app.state, "links", None)
    if existing is None:
        existing = LinkControl(app.state.db, app.state.settings, app.state.bridge, app.state.transport)
        app.state.links = existing
    return existing
```

`connect()`：现取端点表（`asyncio.to_thread`）→ 找 `ep` → `online` → `stops_rotorhazard(medium, False) and not allow` 时 409 `stops_rh_unconfirmed` → `hub.unsuppress` → `hub.acquire` → `_send("PROTOCOL MONITOR")` → `sleep(0.3)` → `_ask("INFO")`；探答异常/会话消失 → 释放 + 502 `upstream_gone`。
`disconnect()`：`hub.suppress` → 释放手动持有 → `hub.force_close` → 返回 `{ok, suppressed, closed, link}`。
`_ask()`：`hub.add_tap` + `FrameStream` + `reply_matcher(line)`，`control_timeout_s` 到点返回 `None`（RH 模式不答 INFO 不是故障），`finally` 里 `remove_tap`。

- [ ] **Step 2:** `node_control.py` 的 `Refused` 分支：

```python
REFUSED_DETAILS = {
    "manual_hold": "这块板已被手动断开：先在「连接节点」里重新连接",
}
...
"detail": REFUSED_DETAILS.get(refused.reason, f"接不上这块板的上游：{refused.reason}"),
```

- [ ] **Step 3:** 语法自检 — `/opt/homebrew/bin/python3 -c "import app.services.link_control"`（在 `rftrack/backend` 下）。

### Task 4: 三条 links 路由 + 请求体

**Files:**
- Modify: `rftrack/backend/app/schemas.py`（加 `LinkConnect`）
- Modify: `rftrack/backend/app/routers/gateways.py`（加三条路由）
- Test: `rftrack/backend/tests/test_link_control.py`（新）

- [ ] **Step 1: 写失败测试** — 自建 app（不用 conftest 的 `app`，因为要注入假 transport 与假上游工厂，并关掉后台循环）：

```python
def make_app(db_path, endpoints, role=None):
    settings = Settings(db_path=db_path, dialer_enabled=False, retention_purge_enabled=False,
                        capture_enabled=False, plugins_enabled=False, alert_engine_enabled=False,
                        target_engine_enabled=False, bootstrap_enabled=False,
                        control_timeout_s=0.2, **({"instance_role": role} if role else {}))
    transport = FakeTransport(FetchResult(200, {"endpoints": endpoints}, 1, None))
    factory = FakeFactory()
    return create_app(settings, transport=transport, upstream_factory=factory), factory
```

用例清单：
1. `GET /api/gateways/{id}/links` → 每行带 `medium`、`stops_rh`、`link.state == "idle"`；
2. `POST` 一条 `serial:` → 200 `ok=true`，`link.state == "manual"`，上游收到 `PROTOCOL MONITOR\n` 与 `INFO\n`；假上游推 `INFO fw=0.6` → `answered=true, reply` 带原文；
3. 不推答复 → `answered=false` 但 `ok=true`（RH 模式不答不算失败）；
4. `uart:` 端点不带 `allow_stops_rh` → 409 `stops_rh_unconfirmed`，且 `factory.created` 为空（**判据是"上游一次都没开"**）；带上 → 200；
5. `POST` 不存在的 ep → 409 `endpoint_not_found`；`online=false` → 409 `endpoint_offline`；
6. `DELETE` → `closed=true`、`link.state == "idle"`、`suppressed=true`；再 `GET` 仍 `idle`；此后 `app.state.bootstrap` 不启动的情况下直接 `hub.acquire` 会 `Refused`（suppression 生效）；
7. 断开后重新 `POST` → 200 且 `suppressed` 清空；
8. 桥不通（`FetchResult(None, None, 1, "refused")`）→ 502 `reason == "refused"`；
9. 汇聚实例（`instance_role="aggregator"`）：`GET` 200，`POST`/`DELETE` 405 `aggregator_read_only`；
10. `GET /api/health` 的 bridge 一节出现 `suppressed`（可诊断性）。

- [ ] **Step 2: 跑红** — `/opt/homebrew/bin/python3 -m pytest tests/test_link_control.py -q`，期望 404（路由不存在）。

- [ ] **Step 3: 实现** — `schemas.py`：

```python
class LinkConnect(BaseModel):
    """`POST /api/gateways/{id}/links`：握哪条端点、停不停 RotorHazard 认没认。"""
    ep: str
    allow_stops_rh: bool = False
```

`gateways.py` 三条路由（`GET` 用 `get_session` 且为 `def`——阻塞的 `transport.fetch` 交给线程池；`POST`/`DELETE` 用 `async def` + `require_writable_session`）。

- [ ] **Step 4: 跑绿**，并跑一遍后端全量：`/opt/homebrew/bin/python3 -m pytest -q --junit-xml=/tmp/link-pytest.xml`，如实记录通过/失败数并把失败归因（并行 WIP 的既有失败 vs 本轮引入）。

### Task 5: 前端 api.js 三个方法

**Files:**
- Modify: `rftrack/frontend/workbench/api.js`
- Test: `rftrack/frontend/workbench/test/api.test.mjs`

- [ ] **Step 1: 写失败测试**（沿用文件里的假 fetch 桩）：断言 `gatewayLinks(7)` → `GET /api/gateways/7/links`；`connectLink(7, "serial:/dev/a", true)` → `POST` + body `{ep, allow_stops_rh: true}`；`disconnectLink(7, "serial:/dev/a")` → `DELETE /api/gateways/7/links?ep=serial%3A%2Fdev%2Fa`；409 `stops_rh_unconfirmed` 原样抛 `ApiError.reason`。
- [ ] **Step 2: 跑红** — `node --test rftrack/frontend/workbench/test/api.test.mjs`。
- [ ] **Step 3: 实现** — 在 `probeGateway` 之后加三行（带注释说明「连接态不落库、每次打开重读」）。
- [ ] **Step 4: 跑绿。**

### Task 6: connect-wizard.js + 样式

**Files:**
- Create: `rftrack/frontend/workbench/components/connect-wizard.js`
- Modify: `rftrack/frontend/workbench/styles.css`
- Test: `rftrack/frontend/workbench/test/connect-wizard.test.mjs`（新）

- [ ] **Step 1: 写失败测试**（`fakeRt` + 假 `deps`，只给 `actions`/`store.describe`/`signal`）：
  1. 未打开时渲染 `null`；
  2. 打开后四张方式卡都在（`data-way="usb|uart|relay|manual"`），UART 卡文案含「会停 RotorHazard 计时」；
  3. 选了 usb 后调 `actions.loadLinks`，行按 `medium` 过滤（`uart-pl011` 不出现在 usb 页）；
  4. 每行显示 `link.state` 的人话（手动连接 / 后台持有 / 未连接）与 `holders`；
  5. `stops_rh` 行点连接 → 先出确认块（`data-confirm="<ep>"`），确认后才调 `actions.connectLink(gw, ep, true)`；非 stops_rh 行直接调且第三参为 false；
  6. `link.state !== "idle"` 才出「断开」按钮，点了调 `actions.disconnectLink`；
  7. 动作抛错 → 错误行显示 `store.describe` 的人话与 `data-reason`；
  8. 组件全程只调 `deps.actions`，`deps.api` 一次都没碰（给一个会 throw 的假 api 即可自证）；
  9. `node:` 远端行标「无线中继节点」。
- [ ] **Step 2: 跑红** — `node --test rftrack/frontend/workbench/test/connect-wizard.test.mjs`。
- [ ] **Step 3: 实现组件与样式**（`.modal-mask`/`.modal`/`.way-card`/`.link-row`；≤900px 时模态满宽、卡片纵排）。
- [ ] **Step 4: 跑绿。**

### Task 7: app.js 接线

**Files:**
- Modify: `rftrack/frontend/workbench/app.js`

- [ ] **Step 1:** `import { create as connectWizard } from "./components/connect-wizard.js";`，`const ConnectWizard = connectWizard(rt, deps);`，`const connectOpen = ref(false);`
- [ ] **Step 2:** `actions` 里加五个动作（`openConnect/closeConnect/loadLinks/connectLink/disconnectLink`），写侧成功后 `context.loadHierarchy(context.state.siteId)` + `context.reconcile()` + `signal.bump()`。
- [ ] **Step 3:** 工具栏在「板」picker 之后插 `button("连接节点", () => actions.openConnect())`；根渲染在 `toolbar()` 之后插 `h(ConnectWizard, { open: connectOpen.value })`。
- [ ] **Step 4:** `node --test rftrack/frontend/workbench/test/*.test.mjs` 全量跑绿（注意：node 在 `/usr/local/bin`，目录参数不可用，必须显式 glob）。

### Task 8: 部署与真机可视化认证

**Files:**
- Create: `/tmp/rftrack-link-v1/verify_link.py`（Playwright 脚本，认证完留在 /tmp）

- [ ] **Step 1:** Docker 重建并起（前端改动必须重建镜像；compose 项目名 `rftrack`、`RFTRACK_HOST_PORT=9999`）。重建前先 `docker compose ps` 核对，别碰别人的容器。
- [ ] **Step 2:** Playwright 认证脚本，判据（每条都要有实测输出，推测不算）：
  1. 工具栏出现「连接节点」按钮；点开模态、四张方式卡可见（截图）；
  2. USB 页列出真 C5 的 `serial:` 行，徽标为「后台持有」（bootstrap 收养中）；
  3. 点断开 → 该行徽标变「未连接（已手动断开）」；`GET /api/health` 的 bridge sessions 不含该 ep；等 20 s（> bootstrap 15 s 周期）后仍不含 → **没被自动接回来**；
  4. `live.spectra` 计数在断开后停止增长（取两次差值为 0）；
  5. 点连接 → 徽标「手动连接」、health 里会话回来、`live.spectra` 恢复增长；
  6. 手动接入机方式：建一台指向 `http://127.0.0.1:8011`（本机 mock 桥）→ 列出端点 → 用完 `DELETE /api/gateways/{id}` 清理，并核对清理后库里没有残留；
  7. 窄屏（390×844）模态不溢出（截图 + `scrollWidth <= clientWidth` 实测）。
- [ ] **Step 3:** 截图人工确认，结论按「源码审计 / 实测 / 推测」分区写进汇报；把可复用事实写进项目记忆。

---

## Self-Review

- **Spec coverage**：设计文档 §3 语义 → Task 1/3/4；§4.2 bootstrap 钩子 → Task 2；§4.5 人话映射 → Task 3 Step 2；§5 前端 → Task 5/6/7；§6 测试计划 → 各 Task 的测试步 + Task 8；§7「不做」→ 无对应任务（正确）。
- **Placeholder scan**：无 TBD/TODO；每个改动点都给了代码或明确的判据清单。
- **Type consistency**：`suppress/unsuppress/is_suppressed/suppressed_keys/force_close`、`MANUAL_HOLD="manual_hold"`、`link.state ∈ {manual, background, idle}`、`LinkConnect{ep, allow_stops_rh}`、`actions.{openConnect,closeConnect,loadLinks,connectLink,disconnectLink}`、`api.{gatewayLinks,connectLink,disconnectLink}`、`paused` 在 Task 1-7 中拼写一致。
