# 连接节点向导 设计文档

日期：2026-11-28
状态：已与用户逐节确认（入口=工具栏、语义=真建真断、bootstrap 冲突=方案 A 最小钩子、UART=允许但需二次确认）

## 1. 问题

工作台今天**没有「连接」这个动作**。运营者要点开一块板，路径是：

- 后端起来 → `BootstrapRunner` 每 15 s 自动 `acquire` 所有 active gateway 的在线端点 → 采集层有字节 → 页面有数据；
- 想换一块板 / 想接入一台还没登记的接入机 → 只能去「场地层级树」格子里建接入机，然后**等自动收养**；
- 想**断开**一块板（把 tty 交还给 RotorHazard、或让板子复位）→ 平台上没有这个入口，只能去单机控制台或直接停后端。

用户原话：「这连接节点不应该点击连接的时候，然后跳出来进行选择吗？有 USB 的，还有比如说无线中继的等等等等几种方式。」

所以缺的是两件事：**一个显式的连接入口**，以及**连接方式（USB 原生 / ②a UART / ③ 无线中继节点 / 手动登记接入机）在 UI 上可分辨**。

## 2. 现状取证（源码审计）

| 事实 | 证据 |
| --- | --- |
| 一条端点一条上游，N 读者共享，命令单写者 | `app/services/ws_bridge.py` `BridgeHub._join/_client_loop` |
| `acquire` 只加持有者，不拒 busy；`release` 归零才 `_teardown`（关上游=交还 tty） | `ws_bridge.py:276-294` |
| 自动收养：每 15 s 扫 active gateway 端点表，`serial:`/`uart:`/`node:` 且 online 就 acquire，随后发 `PROTOCOL MONITOR` + 0.3 s + `INFO` | `app/services/bootstrap.py:_ensure_gateway/_acquire` |
| 节点行由拨号循环每 5 s 从端点表对账落地，**与是否连接无关** | `app/services/ingest.py:reconcile`、`app/routers/nodes.py` 文件头 |
| `uart:` 接入一定停 RotorHazard（R21），判据由介质决定不由数据行决定 | `app/services/capabilities.py:MEDIUMS_THAT_STOP_RH` |
| 命令通路的 R21 守卫形状：`stops_rotorhazard(...) and hub.session_for(*key) is None → 409 rh_would_stop` | `app/services/node_control.py:242` |
| 端点表只能问桥，字段形状三种（serial/uart/node） | `web/serve.mjs:listEndpoints`、`app/routers/bridge.py:list_endpoints` |

结论：**「连接」这件事在系统里已经存在，只是没有入口**——`BridgeHub.acquire` + `PROTOCOL MONITOR` 就是连接。缺的是「谁按的按钮」这一层记账，以及「断开」这个反向动作。

## 3. 语义裁定

### 连接（POST）
1. 现取一次桥端点表，核对 `ep` 存在且 `online`（不猜、不用缓存里的旧表）；
2. 介质会停 RH 且调用方没带 `allow_stops_rh=true` → 409 `stops_rh_unconfirmed`（在开上游**之前**判，否则 tty 已经被停掉了才说"不行"）；
3. 清掉这条端点的 suppression；
4. `hub.acquire(link)` → 加一个手动持有者（若 bootstrap 已经握着，就是共用同一条上游，不开第二把钥匙）；
5. 发 `PROTOCOL MONITOR`，等 0.3 s，发 `INFO` 探答（≤ `control_timeout_s`）。**探答超时不算失败**：板子可能正处于 RH 模式（`PROTOCOL RH` 下不答 `INFO`），链路本身是通的；
6. 若上游在探答途中没了（`UpstreamClosed`）或探答结束后 hub 里已无会话 → 收摊并 502 `upstream_gone`。这条是必需的：`busyport`（RH 正占着串口）表现就是握手成功后上游立刻被关。

### 断开（DELETE）
1. **先** `hub.suppress(key)`：否则 15 s 后 `BootstrapRunner` 又把它握回来，"断开"就成了 15 s 的延迟；
2. `hub.force_close(key, "manual_disconnect")`：无视剩余持有者/读者，把上游整个关掉（真交还 tty）。bootstrap 那份持有的会话随之失效，它的心跳会在 ≤20 s 内自己收账（`UpstreamClosed → _drop`）；
3. 最后交还自己记着的那份手动持有（`hub.release`）——会话已被 `force_close` 收走时，`release` 靠会话同一性自己认出来，不会再关一次；
4. 此后任何自动路径再 `acquire` 这条端点都吃到 `Refused("manual_hold")`；命令通路同理，人话映射为「已被手动断开：先在『连接节点』里重新连接」。

**为什么 `force_close` 必须排在 `release` 前面**（实现时踩到、已用测试钉住）：手动持有往往就是最后一个持有者，先 `release` 会走 `_teardown`，以 `"no more pages"` 的理由把会话拆掉——tty 同样交还了，但 `force_close` 随后返回 False（向导报"没关到东西"），桥那边收到的断开理由也变成"页面都关了"。`test_link_control.py` 断言 `upstream.closed == (1000, "manual_disconnect")`。

### 状态可见性
连接态是**运行时会话态，不落库**：它描述的是"这个进程现在握着谁"，落库就会在后端重启后变成假话。重启后 suppression 消失、自动收养恢复，这是期望行为（与 bootstrap 现有语义一致），向导每次打开都重新读一次 `GET …/links`。

### 连接态三值
- `manual`：`LinkControl` 手上有持有（有人按过「连接」）；
- `background`：hub 有会话但不是手动持有（自动收养 / 命令通路的持有分不出来，就照实说"后台"）；
- `idle`：hub 里没有会话。

## 4. 后端设计

### 4.1 `ws_bridge.py`（非 WIP，可改）
```python
MANUAL_HOLD = "manual_hold"

class BridgeHub:
    def __init__(...): self._suppressed: set[tuple[int, str]] = set()
    def suppress(self, key) / unsuppress(self, key) / is_suppressed(self, key) / suppressed_keys(self)
    async def acquire(self, link):  # 开头加：suppressed → raise Refused(MANUAL_HOLD)
    async def force_close(self, key, reason="manual_disconnect") -> bool  # 复用 _drop，返回有没有真关
    def status(self):  # 多一列 "suppressed": ["<gw>:<ep>", ...]
```
**`serve()` 不受 suppression 影响**：页面透传是本模块的存在理由（"改了就不是透传"），手动断开管的是"后台自动持有"，不去拦一个真人打开的页面。

### 4.2 `bootstrap.py`（WIP，用户批准的最小钩子）
`_ensure_gateway` 的循环里，在 `key in self._sessions` 之后加 suppression 判断，命中就 `self.paused += 1; continue`，并在 `__init__`/`status()` 各加一行 `paused`。理由：不跳过就会每 15 s 撞一次 `Refused` 而让 `failures`/`last_error` 空涨——"手动断开"不是故障，把它记成故障会让运营者开始忽略 failures。**只碰这一个文件；`main.py`/`config.py` 一行不动。**

### 4.3 `services/link_control.py`（新）
形状照 `NodeControl`：一张手动持有表 `_held`、一把 per-key 命令锁 `_locks`、四个计数器（`connected/disconnected/failures/last_error`）。**没有端点表缓存**（与 `NodeControl._tables` 的差别是有意的）：向导每次打开、每次连接都现问桥一次，缓存会让"这块板还在不在"变成一句可能过期的话。方法：

- `endpoints(gateway)`：`transport.fetch` + `classify`，失败按 bridge.py 同一条口径 502（reason 词表沿用 `dialer.classify`）；
- `rows(gateway)`：`advertise()` 之后每行补 `link`（三态 + holders/readers/suppressed）；
- `connect(gateway, ep, allow_stops_rh)` / `disconnect(gateway, ep)`：见 §3；
- `_ask(session, line)`：tap + `frame_parser.FrameStream` + `node_control.reply_matcher`，超时返回 `None`（不抛）。

装配：**在 `routers/gateways.py` 里按 `app.state` 惰性构造**（`link_control(app)`），因为 `main.py` 属并行会话 WIP，本轮不碰。同步构造、无 await，单事件循环内不会重复建。

### 4.4 路由（挂 `routers/gateways.py`，避免动 main.py 注册新 router）
- `GET /api/gateways/{id}/links`（`get_session`，汇聚实例可读）→ `{gateway_id, name, base_url, links: [...], fetched_at}`；
- `POST /api/gateways/{id}/links`（`require_writable_session`，汇聚 405）body `{ep, allow_stops_rh=false}` → `{ok, answered, reply, elapsed_ms, link}`；
- `DELETE /api/gateways/{id}/links?ep=…`（`require_writable_session`）→ `{ok, suppressed, closed, link}`。

理由词：`endpoint_not_found` / `endpoint_offline` / `stops_rh_unconfirmed`（409），`manual_hold` / `upstream_gone` / `upstream_*`（502），桥不通沿用 `classify` 那套（502）。

### 4.5 `node_control.py` 的一行人话
`Refused` 分支的 detail 加一个词表：`manual_hold` → 「这块板已被手动断开：先在『连接节点』里重新连接」。不改判据、不改状态码。

## 5. 前端设计

- **入口**：工具栏「板」选择器右侧一枚 `连接节点` 按钮（`button(label, onClick)` 复用），点开全局模态向导。**不是注册表格子**——它不占栅格、不进布局、不需要 `needs`。
- **`components/connect-wizard.js`（新）**：`create(rt, deps)`，与其它组件同签名，但由 `app.js` 根节点直接渲染。三步：
  1. 方式卡（USB 直连 / ②a UART（红字：会停 RotorHazard 计时） / ③ 无线中继节点 / 手动登记接入机）——卡片只是**筛选**，不是四条不同的实现路径；
  2. 目标列表：`GET …/links` 的行，按方式过滤，每行显示 label、`medium` 徽标、`link.state` 徽标、`stops_rh` 警告，按钮 `连接` / `断开` / `重新连接`；UART 行点连接先出二次确认（"我已知道这会停掉这台接入机的计时"）；
  3. 手动登记接入机：复用 `actions.createRelay/createGateway/probeGateway`，建完自动切到第 2 步列该 gateway 的端点。
- **纪律**：组件不直接碰 `api` 写口，一律 `deps.actions.*`（与 site-tree 同一条），错误用 `deps.store.describe(error)` 就地显示，改完 `deps.signal.bump()`。
- **`api.js`**：`gatewayLinks(gatewayId)` / `connectLink(gatewayId, ep, allowStopsRh)` / `disconnectLink(gatewayId, ep)`。
- **`app.js`**：`connectOpen` ref + `actions.openConnect/closeConnect/loadLinks/connectLink/disconnectLink`；连接/断开成功后 `context.loadHierarchy(siteId)` + `reconcile()`（节点行状态可能变）+ bump。
- **`styles.css`**：`.modal-mask` / `.modal` / `.way-card` / `.link-row`；窄屏（≤900px）模态占满宽度、方式卡纵向排列。

## 6. 测试计划

后端（`pytest`，`/opt/homebrew/bin/python3`）：
- `test_ws_bridge.py` 扩展：suppression 让 `acquire` 抛 `Refused("manual_hold")`；`force_close` 关上游并关读者、无会话时返回 False；`serve` 不受 suppression 影响；`status()` 带 `suppressed`。
- `test_bootstrap_pause.py`（新）：假 hub 标 suppressed → `_ensure_gateway` 不 acquire、`paused` 涨、`failures` 不涨。
- `test_link_control.py`（新）：`create_app(settings, transport=FakeTransport(...), upstream_factory=FakeFactory())` 走 HTTP 层——连接成功形状、`stops_rh_unconfirmed`、带 `allow_stops_rh` 后放行、断开后 `suppressed=true` 且再连需要重连、`endpoint_not_found`、桥不通 502、汇聚实例写侧 405。

前端（`node --test rftrack/frontend/workbench/test/*.test.mjs`）：
- `connect-wizard.test.mjs`（新）：方式卡四张都在、UART 行带停计时警告、连接前必须确认、断开按钮只在有会话时出现、错误行显示 `describe()` 的人话、组件不调 `api` 写口（只调 `actions`）。
- `api.test.mjs` 扩展：三个方法的路径/方法/查询串与错误 `reason` 透传。

真机 e2e（Docker 重建后，Playwright）：
1. 打开向导 → 看到真 C5 那条 `serial:` 端点为 `background`（自动收养）；
2. 断开 → `/api/health` 的 bridge sessions 里该端点消失、`live.spectra` 停止增长、15 s 后**没有**被自动接回来；
3. 重新连接 → 会话回来、频谱继续增长；
4. 手动登记接入机方式：建一台指向 `127.0.0.1:8011`（本机 mock 桥）→ 列端点 → 用完删掉（清理）；
5. 截图人工确认。

## 7. 不做什么（YAGNI）

- 不做连接态落库、不做重启后恢复手动断开（会话态即真相）；
- 不做「一次连多块板」（每端点一把锁，批量连接没有使用场景）；
- 不做端点表轮询刷新（打开/点刷新时各读一次）；
- 不动 `serve.mjs`、不动单机控制台、不动透传语义；
- 不把 bootstrap 改成"知道 suppression 的全部细节"，只加跳过与计数。

## 8. 边界与并行会话

WIP 文件（`app/config.py`、`app/main.py`、`app/routers/bridge.py`、`docs/flashing-guide.md`、`docs/architecture-optimization-report.html`）本轮**只读不写**；`app/services/bootstrap.py` 仅按批准加 suppression 钩子。提交需用户当轮明确要求。
