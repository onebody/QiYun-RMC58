# 工作台真实频谱/瀑布（实时通路）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 采集层接住板子已在发的 FRAME_SPECTRUM，经 `/ws/live` 推到工作台，新增「真实频谱」「真实瀑布图」两个插件格子，自动刷新。

**Architecture:** 后端 `capture.py` 在丢弃分支前分流 SPECTRUM、按节点归属发布；`LiveHub` 增 `spectrum` 一类（按 节点×LO 留最后一帧，快照补发）。前端 `live.js` 合并到 `node.spectra`，纯函数 `spectrum.js` 做拼接，两个 canvas 插件按 `refresh_ms` 节拍重读。不落库、不开新端点、不动固件。

**Tech Stack:** FastAPI/SQLite（pytest）、无构建 Vue 3 ESM + Canvas 2D（node --test）、Playwright（真机浏览器认证）。

**No-commit 约定：** 用户未要求提交。每个 Task 以「测试跑绿」为完成判据，不执行 `git commit`。

**规格：** `docs/superpowers/specs/2026-11-28-spectrum-live-design.md`

---

## 文件地图

| 文件 | 动作 | 责任 |
|---|---|---|
| `rftrack/backend/app/services/capture.py` | 改 | SPECTRUM 分流、`_spectrum()`、两个新计数、status 暴露 |
| `rftrack/backend/app/services/live.py` | 改 | `spectrum` 记忆 + 快照 + `snapshot_spectra` 计数 |
| `rftrack/backend/tests/test_capture.py` | 改 | 频谱发布/未归属/原 skip 用例改写 |
| `rftrack/backend/tests/test_live.py` | 改 | 快照带频谱、同键覆盖、跨场地不串 |
| `rftrack/frontend/workbench/live.js` | 改 | `ensureNode` 抽取、`mergeSpectrum`、快照合并、`spectra` 计数、`now()` |
| `rftrack/frontend/workbench/spectrum.js` | 新建 | `fresh` / `bandOf` / `composite` 纯函数 |
| `rftrack/frontend/workbench/components/spectrum-view.js` | 新建 | 实时频谱格子 |
| `rftrack/frontend/workbench/components/waterfall-view.js` | 新建 | 瀑布格子 + LUT 读取 |
| `rftrack/frontend/workbench/components/spectrum-band.js` | 删 | 占位骨架，使命结束 |
| `rftrack/frontend/workbench/registry.js` | 改 | 两条升入 COMPONENTS，新增 `spectrum-history` PLANNED |
| `rftrack/frontend/workbench/components/index.js` | 改 | 注册两个实现 |
| `rftrack/frontend/workbench/test/live.test.mjs` | 改 | 合并/快照/换场/坏帧 |
| `rftrack/frontend/workbench/test/spectrum.test.mjs` | 新建 | 几何字面量断言 |
| `rftrack/frontend/workbench/test/components.test.mjs` | 改 | 两格子的文案/画布断言 |
| `rftrack/frontend/workbench/test/support/live-fixture.mjs` | 改 | `spectrumFrame` 夹具 |
| `rftrack/frontend/workbench/test/support/vue-fixture.mjs` | 改 | `fakeCanvas` 支持 `createImageData` |
| `rftrack/frontend/workbench/test/registry.test.mjs` | 改 | 清单/PLANNED 断言更新 |
| `rftrack/frontend/workbench/test/spectrum-band.test.mjs` | 删 | 骨架测试随骨架删除 |

---

### Task 1: 采集层发布频谱帧

**Files:**
- Modify: `rftrack/backend/app/services/capture.py`（计数初始化 ~350、`_frame` ~707、`status` ~566、新增 `_spectrum`）
- Test: `rftrack/backend/tests/test_capture.py`

- [ ] **Step 1: 写失败用例（新增两条 + 改写原 skip 用例）**

在 `test_capture.py` 里找到现有的「非采样帧只计数」用例（约 570-590 行，断言 `skipped_frames == {"spectrum": 1, "log": 1}`），把期望改成频谱不再进 skip：

```python
    status = pipeline.status()
    assert status["skipped_frames"] == {"log": 1}
    assert status["spectra_unattributed"] == 1
    assert status["spectra_published"] == 0
```

再追加两条用例：

```python
def test_a_spectrum_frame_is_published_with_its_node_not_skipped(client, chain):
    """频谱帧按归属发布到 `/ws/live`，字段与帧解析器一字不差；skip 名单不再数它。"""
    main = chain["main"]
    publisher = FakePublisher()
    pipeline = make_pipeline(
        client,
        resolver=FakeResolver({main["gateway_id"]: {main["ep"]: main["addr"]}}),
        publisher=publisher,
    )

    run(client, pipeline, (main["gateway_id"], main["ep"], SPECTRUM))

    (site_id, message), = publisher.messages
    golden = CASES["spectrum_n_3"]["parsed"]
    assert site_id == main["site_id"]
    assert message["kind"] == "spectrum"
    assert (message["node_id"], message["gateway_id"]) == (main["node_id"], main["gateway_id"])
    assert (message["loKhz"], message["startOffHz"], message["binHz"], message["detector"]) == (
        golden["loKhz"], golden["startOffHz"], golden["binHz"], golden["detector"]
    )
    assert message["db"] == golden["db"]
    status = pipeline.status()
    assert status["spectra_published"] == 1
    assert status["skipped_frames"].get("spectrum") is None


def test_a_spectrum_frame_without_a_claimed_node_is_counted_not_buffered(client, chain):
    """认领不上的频谱帧只记一个数：它是最新状态，攒陈旧帧没有意义。"""
    main = chain["main"]
    publisher = FakePublisher()
    pipeline = make_pipeline(client, resolver=FakeResolver(), publisher=publisher)

    run(client, pipeline, (main["gateway_id"], main["ep"], SPECTRUM))

    assert publisher.messages == []
    status = pipeline.status()
    assert status["spectra_unattributed"] == 1
    assert status["pending_points"] == 0
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58/rftrack/backend
NO_PROXY= no_proxy= /opt/homebrew/bin/python3 -m pytest tests/test_capture.py -q --junit-xml=/tmp/rt-task1.xml
```

Expected: 新增用例 FAIL（没有 `spectra_published` 键），原用例 FAIL（spectrum 仍进 skip）。

- [ ] **Step 3: 实现**

`capture.py` 计数区（`self.unattributed = 0` 附近）加：

```python
        self.spectra_published = 0
        self.spectra_unattributed = 0
```

`_frame()` 的 `decode` 之后插入（在 `"channels" not in decoded` 分支之前）：

```python
        if decoded is not None and piece.type == frame_parser.FRAME_SPECTRUM:
            self._spectrum(endpoint, decoded)
            return
```

在 `_attribute` 之前新增方法：

```python
    def _spectrum(self, endpoint: _Endpoint, decoded: dict[str, Any]) -> None:
        """频谱帧：认领得上就发布，认不上只记一个数。

        **不攒 pending**：待归属缓冲的理由是"迟到的电平帧和实时帧长成同一个样子出去"，
        而频谱帧是最新状态——攒下一批陈旧频谱等于把"板子现在扫到哪"画成历史，是编造。
        """
        node = self._node_for(endpoint)
        if node is None:
            self.spectra_unattributed += 1
            return
        self.spectra_published += 1
        if self.publisher is None:
            return
        try:
            self.publisher.publish(
                node.site_id,
                {
                    "kind": "spectrum",
                    "ts": utcnow().isoformat(),
                    "site_id": node.site_id,
                    "gateway_id": node.gateway_id,
                    "node_id": node.node_id,
                    "transport_addr": node.transport_addr,
                    "display_name": node.display_name,
                    "ep": endpoint.ep,
                    "source": endpoint.source,
                    "seq": decoded["seq"],
                    "loKhz": decoded["loKhz"],
                    "startOffHz": decoded["startOffHz"],
                    "binHz": decoded["binHz"],
                    "detector": decoded["detector"],
                    "db": decoded["db"],
                },
            )
        except Exception as exc:  # 发布口炸了不许打断采集：这一帧已经有人接了，计数照记
            self.publisher_errors += 1
            self.log.warning("live spectrum publish failed: %s", exc)
```

`status()` 返回字典里加（放在 `skipped_frames` 附近）：

```python
            "spectra_published": self.spectra_published,
            "spectra_unattributed": self.spectra_unattributed,
```

- [ ] **Step 4: 跑测试确认通过**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58/rftrack/backend
NO_PROXY= no_proxy= /opt/homebrew/bin/python3 -m pytest tests/test_capture.py -q --junit-xml=/tmp/rt-task1.xml
```

Expected: 全 PASS（含改写后的 skip 用例）。

- [ ] **Step 5: 不提交，进入 Task 2。**

---

### Task 2: LiveHub 记住频谱并写进快照

**Files:**
- Modify: `rftrack/backend/app/services/live.py`（`__init__` ~110、`_remember` ~147、`snapshot` ~167、`status` ~末尾）
- Test: `rftrack/backend/tests/test_live.py`

- [ ] **Step 1: 写失败用例**

追加到 `test_live.py`（复用 `app` 与 `sites` 夹具）：

```python
def spectrum_frame(site_id: int, node_id: int, lo_khz: int, db=None) -> dict:
    return {
        "kind": "spectrum",
        "ts": "2026-10-29T00:00:00+00:00",
        "site_id": site_id,
        "gateway_id": 1,
        "node_id": node_id,
        "loKhz": lo_khz,
        "startOffHz": -30000,
        "binHz": 20000,
        "detector": 1,
        "db": db or [-100.5, -80.0, -60.5],
    }


def test_the_snapshot_carries_the_latest_spectrum_per_node_and_lo(app, sites):
    """一个节点多段 LO 都留着（拼接要用）；同 (节点, LO) 后到覆盖先到；别的场地不串。"""
    main, away = sites
    hub = LiveHub(Settings(db_path=app.state.settings.db_path))
    app.state.live = hub
    hub.publish(main, spectrum_frame(main, 30, 5658000))
    hub.publish(main, spectrum_frame(main, 30, 5677000))
    hub.publish(main, spectrum_frame(main, 31, 5658000))
    hub.publish(main, spectrum_frame(main, 30, 5658000, db=[-90.0]))
    hub.publish(away, spectrum_frame(away, 40, 5658000))

    snap = hub.snapshot(main)
    rows = [(row["node_id"], row["loKhz"], row["db"][0]) for row in snap["spectra"]]
    assert rows == [(30, 5658000, -90.0), (30, 5677000, -100.5), (31, 5658000, -100.5)]
    assert hub.snapshot(away)["spectra"][0]["node_id"] == 40
    assert hub.status()["snapshot_spectra"] == 4
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58/rftrack/backend
NO_PROXY= no_proxy= /opt/homebrew/bin/python3 -m pytest tests/test_live.py -q --junit-xml=/tmp/rt-task2.xml
```

Expected: FAIL（`snapshot["spectra"]` KeyError）。

- [ ] **Step 3: 实现**

`__init__` 里 `_events` 下方加：

```python
        self._spectra: dict[int, dict[tuple[int, int], dict[str, Any]]] = {}
```

计数区加：

```python
        #: 快照里"有几段频谱"。与 `_snapshot_nodes` 同一条理由：不在循环外遍历可变的嵌套字典。
        self._snapshot_spectra = 0
```

`_remember` 的 `elif kind == "event"` 之前加：

```python
        elif kind == "spectrum":
            node_id = message.get("node_id")
            lo = message.get("loKhz")
            if node_id is not None and lo is not None:
                rows = self._spectra.setdefault(site_id, {})
                if (node_id, lo) not in rows:
                    self._snapshot_spectra += 1
                rows[(node_id, lo)] = message
```

`snapshot()` 返回值里加：

```python
            "spectra": [
                self._spectra[site_id][key]
                for key in sorted(self._spectra.get(site_id, {}))
            ],
```

`status()` 里加：

```python
            "snapshot_spectra": self._snapshot_spectra,
```

- [ ] **Step 4: 跑测试确认通过**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58/rftrack/backend
NO_PROXY= no_proxy= /opt/homebrew/bin/python3 -m pytest tests/test_live.py -q --junit-xml=/tmp/rt-task2.xml
```

Expected: 全 PASS。

- [ ] **Step 5: 不提交，进入 Task 3。**

---

### Task 3: `live.js` 合并频谱帧

**Files:**
- Modify: `rftrack/frontend/workbench/live.js`（state ~90、`mergeSamples` ~128、`ingestSnapshot` ~196、`handleText` ~250、返回值 ~470）
- Modify: `rftrack/frontend/workbench/test/support/live-fixture.mjs`（加 `spectrumFrame`）
- Test: `rftrack/frontend/workbench/test/live.test.mjs`

- [ ] **Step 1: 加夹具**

`live-fixture.mjs` 的 `samplesFrame` 之后加：

```js
/** `spectrum` 帧：字段照抄 `capture.py::_spectrum` 的发布口。 */
export const spectrumFrame = (overrides = {}) => ({
  kind: "spectrum",
  ts: "2026-10-29T04:00:00+00:00",
  site_id: 1,
  gateway_id: 20,
  node_id: 30,
  transport_addr: "/dev/ttyAMA0",
  display_name: "板 R1",
  ep: 1,
  source: "real",
  seq: 7,
  loKhz: 5658000,
  startOffHz: -30000,
  binHz: 20000,
  detector: 1,
  db: [-100.0, -80.0, -60.0],
  ...overrides,
});
```

- [ ] **Step 2: 写失败用例**

`live.test.mjs` 追加（import 里加 `spectrumFrame`）：

```js
test("频谱帧按 (节点, LO) 递增版本；快照里的频谱一并合并", () => {
  const env = connected();
  const socket = env.net.sockets[0];
  socket.sent(spectrumFrame());
  socket.sent(spectrumFrame({ loKhz: 5677000, seq: 8 }));
  const node = env.live.node(30);
  assert.equal(node.spectra.size, 2);
  assert.deepEqual(node.spectra.get(5658000).db, [-100.0, -80.0, -60.0]);
  assert.equal(node.spectraVersion, 2);
  assert.equal(env.live.status().spectra, 2);

  socket.sent({ kind: "snapshot", site_id: 1, samples: [], spectra: [spectrumFrame({ seq: 9 })], events: [] });
  assert.equal(env.live.node(30).spectra.get(5658000).seq, 9);
});

test("形状不全的频谱帧只记坏帧，不建节点", () => {
  const env = connected();
  env.net.sockets[0].sent(spectrumFrame({ db: [] }));
  assert.equal(env.live.node(30), null);
  assert.equal(env.live.status().bad_frames, 1);
});

test("换场地把频谱一并清空：旧场地的 LO 段不许留在新场地的页上", () => {
  const env = connected();
  env.net.sockets[0].sent(spectrumFrame());
  assert.equal(env.live.node(30).spectra.size, 1);
  env.live.attach(2);
  env.net.sockets[1].opened();
  assert.equal(env.live.node(30), null);
});
```

- [ ] **Step 3: 跑测试确认失败**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
node --test rftrack/frontend/workbench/test/live.test.mjs
```

Expected: FAIL（`spectra` undefined / `spectraFrame` not exported）。

- [ ] **Step 4: 实现**

`state` 里加：

```js
    spectra: 0,
    lastSpectrumAt: null,
```

`mergeSamples` 之前的建行逻辑抽成 `ensureNode`（原字段一个不少，加 `spectra`/`spectraVersion`）：

```js
  /** 建行/续行的唯一一条路：samples 与 spectrum 共用，免得两处各记一半元数据。 */
  function ensureNode(frame) {
    const nodeId = frame.node_id;
    let node = state.nodes.get(nodeId);
    if (!node) {
      if (state.nodes.size >= nodeCap) dropNode(nodeId);
      node = {
        node_id: nodeId,
        site_id: frame.site_id ?? state.siteId,
        gateway_id: frame.gateway_id ?? null,
        display_name: frame.display_name ?? null,
        transport_addr: frame.transport_addr ?? null,
        ep: frame.ep ?? null,
        source: frame.source ?? null,
        seq: null,
        mode: null,
        loKhz: null,
        tMs: null,
        ts: null,
        frames: 0,
        channels: new Map(),
        spectra: new Map(),
        spectraVersion: 0,
      };
      state.nodes.set(nodeId, node);
    }
    node.site_id = frame.site_id ?? node.site_id;
    node.gateway_id = frame.gateway_id ?? node.gateway_id;
    node.display_name = frame.display_name ?? node.display_name;
    node.transport_addr = frame.transport_addr ?? node.transport_addr;
    node.ep = frame.ep ?? node.ep;
    node.source = frame.source ?? node.source;
    return node;
  }
```

`mergeSamples` 改为：

```js
  function mergeSamples(frame) {
    const nodeId = frame.node_id;
    if (nodeId === null || nodeId === undefined) return;
    const node = ensureNode(frame);
    node.seq = frame.seq ?? node.seq;
    node.mode = frame.mode ?? node.mode;
    node.loKhz = frame.loKhz ?? node.loKhz;
    node.tMs = frame.tMs ?? node.tMs;
    node.ts = toEpochMs(frame.ts) ?? node.ts;
    node.frames += 1;
    for (const point of frame.channels || []) {
      if (!point || point.id === undefined || point.id === null) continue;
      node.channels.set(point.id, { ...point, at: toEpochMs(point.ts) });
    }
    state.frames += 1;
    state.lastFrameAt = node.ts ?? state.lastFrameAt;
  }
```

新增：

```js
  /** 频谱帧：同一 (节点, LO) 只留最后一帧；多段 LO 并存是拼接与瀑布的材料。 */
  function mergeSpectrum(frame) {
    const nodeId = frame.node_id;
    const lo = frame.loKhz;
    if (nodeId === null || nodeId === undefined || lo === undefined || lo === null || !Array.isArray(frame.db) || !frame.db.length) {
      state.badFrames += 1;
      return false;
    }
    const node = ensureNode(frame);
    const at = toEpochMs(frame.ts) ?? now();
    node.spectra.set(lo, {
      seq: frame.seq ?? null,
      loKhz: lo,
      startOffHz: frame.startOffHz ?? 0,
      binHz: frame.binHz ?? 0,
      detector: frame.detector ?? null,
      db: frame.db,
      at,
    });
    node.spectraVersion += 1;
    if (node.ts === null || at > node.ts) node.ts = at;
    state.spectra += 1;
    state.lastSpectrumAt = at;
    return true;
  }
```

`ingestSnapshot` 里 `samples` 循环之后加：

```js
    for (const frame of message.spectra || []) mergeSpectrum(frame);
```

`handleText` 的 `switch` 加：

```js
      case "spectrum":
        mergeSpectrum(message);
        break;
```

`status()` 诊断对象加：`spectra: state.spectra,`、`last_spectrum_at: state.lastSpectrumAt,`。返回值加：

```js
    now,
```

（`now` 已在 `createLive` 参数里；组件用它判新鲜度，测试的假时钟才能生效。）

- [ ] **Step 5: 跑测试确认通过**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
node --test rftrack/frontend/workbench/test/live.test.mjs
```

Expected: 全 PASS（原有用例不降）。

- [ ] **Step 6: 不提交，进入 Task 4。**

---

### Task 4: 拼接几何 `spectrum.js`

**Files:**
- Create: `rftrack/frontend/workbench/spectrum.js`
- Test: `rftrack/frontend/workbench/test/spectrum.test.mjs`

- [ ] **Step 1: 写失败用例（手写字面量期望）**

```js
import assert from "node:assert/strict";
import test from "node:test";

import { bandOf, composite, fresh, STALE_MS } from "../spectrum.js";

// 三段 LO，各 4 bin、binHz=20000、startOff=-30000：每段覆盖 [lo-30, lo+50] kHz。
const row = (loKhz, db, extra = {}) => ({
  loKhz,
  startOffHz: -30000,
  binHz: 20000,
  detector: 1,
  db,
  at: 0,
  ...extra,
});
const SEGMENTS = [row(1000, [-100, -90, -80, -70]), row(1050, [-60, -50, -40, -30])];

test("bandOf：起止来自帧本身，不是配置", () => {
  assert.deepEqual(bandOf(SEGMENTS), [970, 1090]);
  assert.equal(bandOf([]), null);
});

test("fresh：超过窗口的段不再参与拼接，时钟由调用方给", () => {
  const rows = new Map([
    [1000, row(1000, [-1], { at: 10_000 })],
    [1050, row(1050, [-1], { at: 5_000 })],
  ]);
  assert.deepEqual(fresh(rows, 10_000).map((entry) => entry.loKhz), [1000]);
  assert.deepEqual(fresh(rows, 5_000 + STALE_MS).map((entry) => entry.loKhz), [1050]);
  assert.deepEqual(fresh(null, 0), []);
});

test("composite：重叠区取 LO 最近的那一段，取不到 bin 就是 NaN", () => {
  // 970..1090 kHz、4 像素：中心 985 / 1015 / 1045 / 1075。
  // 段 A [970,1050]，段 B [1020,1100]；LO 分别 1000 / 1050。
  // 985/1015 → A 的 bin 0/1；1045 → |1045-1000|=45 > |1045-1050|=5，取 B 的 bin 1；
  // 1075 → 只有 B 的 bin 2。
  const out = composite(SEGMENTS, 970, 1090, 4);
  assert.deepEqual([...out], [-100, -90, -50, -40]);
});

test("composite：project 可以换成最大保持数组，窗口外仍是 NaN", () => {
  const hold = new Map([[1000, new Float32Array([-70, -60, -50, -40])]]);
  const out = composite([SEGMENTS[0]], 970, 1010, 2, (entry) => hold.get(entry.loKhz));
  assert.deepEqual([...out], [-70, -60]);
  const gap = composite([SEGMENTS[0]], 1200, 1240, 2);
  assert.equal(gap.every((value) => Number.isNaN(value)), true);
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
node --test rftrack/frontend/workbench/test/spectrum.test.mjs
```

Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现**

`spectrum.js`：

```js
/**
 * 频谱拼接几何：只做数，不碰 DOM，两张图共用。口径照旧控制台
 * （`web/src/views/panorama.ts` 的 composite）：每像素取 LO 最近那一段的最近 bin，
 * 取不到就是 NaN 空隙——不插值，不拿 0 冒充"这里有读数"。
 */

/** 一段频谱超过多久没更新就不再参与拼接（换 LO 计划时旧段自然退出）。 */
export const STALE_MS = 3000;

/** 新鲜段，按 LO 升序。`spectra` 是 `live.js` 节点行里的 Map。 */
export function fresh(spectra, nowMs, staleMs = STALE_MS) {
  const out = [];
  if (!spectra) return out;
  for (const row of spectra.values()) {
    if (nowMs - row.at <= staleMs) out.push(row);
  }
  return out.sort((a, b) => a.loKhz - b.loKhz);
}

/** 拼接后的频段 [f0, f1] kHz；没有可用段回 null。 */
export function bandOf(segments) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const row of segments) {
    if (!row.db.length || !row.binHz) continue;
    const start = row.loKhz + row.startOffHz / 1000;
    const end = start + (row.db.length * row.binHz) / 1000;
    if (start < lo) lo = start;
    if (end > hi) hi = end;
  }
  return lo === Infinity ? null : [lo, hi];
}

/**
 * 频段 → 像素序列。`project(row)` 取哪组值（实时 `db` 或最大保持数组），
 * 返回值与 `row.db.length` 对齐。窗口外/没有段覆盖的像素是 NaN。
 */
export function composite(segments, f0Khz, f1Khz, width, project = (row) => row.db) {
  const out = new Float32Array(width).fill(NaN);
  if (!segments.length || width <= 0 || !(f1Khz > f0Khz)) return out;
  const best = new Float32Array(width).fill(Infinity);
  for (const row of segments) {
    const values = project(row);
    if (!values || !values.length || !row.binHz) continue;
    const start = row.loKhz + row.startOffHz / 1000; // bin 0 的中心
    const binKhz = row.binHz / 1000;
    for (let x = 0; x < width; x += 1) {
      const f = f0Khz + ((x + 0.5) / width) * (f1Khz - f0Khz);
      const k = Math.round((f - start) / binKhz);
      if (k < 0 || k >= values.length) continue;
      const distance = Math.abs(f - row.loKhz);
      if (distance >= best[x]) continue;
      best[x] = distance;
      out[x] = values[k];
    }
  }
  return out;
}
```

- [ ] **Step 4: 跑测试确认通过**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
node --test rftrack/frontend/workbench/test/spectrum.test.mjs
```

Expected: 全 PASS。

- [ ] **Step 5: 不提交，进入 Task 5。**

---

### Task 5: 真实频谱格子

**Files:**
- Create: `rftrack/frontend/workbench/components/spectrum-view.js`
- Modify: `rftrack/frontend/workbench/registry.js`、`components/index.js`
- Test: `rftrack/frontend/workbench/test/components.test.mjs`

- [ ] **Step 1: 写失败用例**

`components.test.mjs` 的 import 里加 `spectrumFrame`，然后追加：

```js
// --- 真实频谱 ---------------------------------------------------------------

test("真实频谱：没帧时说清缺的是哪条通路，不诊断天线", () => {
  const { node } = render("spectrum-view", { effective: { refresh_ms: 500 } });
  assert.match(textOf(node), /还没收到频谱帧/);
});

test("真实频谱：元信息说清板、段数、bin 数与检测器，画布真落笔", async () => {
  const view = render("spectrum-view", {
    frames: [spectrumFrame()],
    effective: { refresh_ms: 500 },
  });
  assert.match(textOf(view.node), /板 R1 · 1 段 LO · 3 bin · 检测器 1/);
  const surface = fakeCanvas();
  view.rt.refs.find((row) => row.value === null).value = surface;
  view.tree();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(surface.ops.filter(([op]) => op === "stroke").length >= 3, "网格 + 两条线都要真画");
});

test("真实频谱：超过 3 秒没有新帧就明说曲线是旧的", () => {
  const view = render("spectrum-view", { frames: [spectrumFrame()], effective: { refresh_ms: 500 } });
  view.time.advance(4000);
  const tree = view.tree();
  assert.match(textOf(tree), /秒没有新频谱帧/);
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
node --test rftrack/frontend/workbench/test/components.test.mjs
```

Expected: FAIL（`组件 spectrum-view 没注册`）。

- [ ] **Step 3: 实现组件**

`components/spectrum-view.js`：

```js
/**
 * 真实频谱：板子扫到哪就画哪。数据来自整页那条 `/ws/live` 的 `spectrum` 帧，
 * 按 LO 段拼接（`spectrum.js`），频率轴来自帧本身的 loKhz/startOffHz/binHz。
 * 一格里只有四级选择器选中的那块板；最大保持按 LO 段维护，段参数变了就重置。
 */

import { colorsFrom, niceStep, resizeCanvas } from "../chart.js";
import { bandOf, composite, fresh, STALE_MS } from "../spectrum.js";
import { empty, sourceBadges } from "./parts.js";
import { currentBoard } from "./select.js";

export const plugin_id = "spectrum-view";

const DB_MIN = -120;
const DB_MAX = -20;

export function create(rt, deps) {
  const { h, ref } = rt;

  return {
    name: "SpectrumView",
    props: { widget: { type: Object, required: true } },
    setup(props) {
      const widget = props.widget;
      const beat = ref(0);
      const canvas = ref(null);
      let hold = new Map();
      let seenNode = null;

      function schedule() {
        const ms = deps.store.effectiveOf(widget, "refresh_ms") || 500;
        widget.lease.setTimeout(() => {
          beat.value += 1;
          schedule();
        }, ms);
      }
      schedule();
      widget.lease.onRelease(() => {
        hold = new Map();
      });

      function maxHoldOf(row) {
        let values = hold.get(row.loKhz);
        if (!values || values.length !== row.db.length) {
          values = Float32Array.from(row.db);
          hold.set(row.loKhz, values);
          return values;
        }
        for (let j = 0; j < values.length; j += 1) {
          if (row.db[j] > values[j]) values[j] = row.db[j];
        }
        return values;
      }

      function paint(segments) {
        const el = canvas.value;
        if (!el) return;
        const range = bandOf(segments);
        if (!range) return;
        const { ctx, w, h: height } = resizeCanvas(el);
        const colors = colorsFrom((name) => getComputedStyle(el).getPropertyValue(name));
        const left = 46;
        const right = Math.max(left + 1, w - 10);
        const top = 10;
        const bottom = Math.max(top + 1, height - 22);
        const sx = (f) => left + ((f - range[0]) / (range[1] - range[0])) * (right - left);
        const sy = (db) => bottom - ((db - DB_MIN) / (DB_MAX - DB_MIN)) * (bottom - top);

        ctx.font = colors.font;
        ctx.fillStyle = colors.muted;
        ctx.strokeStyle = colors.grid;
        ctx.lineWidth = 1;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        const stepY = niceStep(DB_MAX - DB_MIN, 5);
        for (let db = Math.ceil(DB_MIN / stepY) * stepY; db <= DB_MAX; db += stepY) {
          const y = sy(db);
          ctx.beginPath();
          ctx.moveTo(left, y);
          ctx.lineTo(right, y);
          ctx.stroke();
          ctx.fillText(String(db), left - 6, y);
        }
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        const spanMhz = (range[1] - range[0]) / 1000;
        const stepX = niceStep(spanMhz, 5) * 1000;
        for (let f = Math.ceil(range[0] / stepX) * stepX; f <= range[1]; f += stepX) {
          const x = sx(f);
          ctx.beginPath();
          ctx.moveTo(x, top);
          ctx.lineTo(x, bottom);
          ctx.stroke();
          ctx.fillText(String(Number((f / 1000).toFixed(spanMhz >= 50 ? 0 : 1))), x, bottom + 6);
        }

        const width = Math.max(1, Math.floor(right - left));
        const lines = [
          { values: composite(segments, range[0], range[1], width), color: colors.series, dash: [], alpha: 1 },
          { values: composite(segments, range[0], range[1], width, maxHoldOf), color: colors.muted, dash: [4, 3], alpha: 0.8 },
        ];
        for (const line of lines) {
          ctx.strokeStyle = line.color;
          ctx.globalAlpha = line.alpha;
          ctx.lineWidth = 1.4;
          ctx.setLineDash(line.dash);
          ctx.beginPath();
          let pen = false;
          for (let x = 0; x < line.values.length; x += 1) {
            const value = line.values[x];
            if (Number.isNaN(value)) {
              pen = false;
              continue;
            }
            const px = left + x + 0.5;
            const py = sy(Math.max(DB_MIN, Math.min(DB_MAX, value)));
            if (pen) ctx.lineTo(px, py);
            else ctx.moveTo(px, py);
            pen = true;
          }
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }
      }

      return () => {
        beat.value;
        deps.signal.tick.value;
        const board = currentBoard(deps);
        if (!board) {
          return h("div", { class: "spectrum-view" }, empty(rt, "还没有选中节点：先选一块板。"));
        }
        if (board.node_id !== seenNode) {
          seenNode = board.node_id;
          hold = new Map();
        }
        const node = deps.live.node(board.node_id);
        const nowMs = deps.live.now();
        const all = node && node.spectra ? [...node.spectra.values()] : [];
        const visible = fresh(node && node.spectra, nowMs);
        // 全停了就停在最后一帧上：图消失会读成"这条通路没了"，而事实是"板子不扫了"。
        const segments = visible.length ? visible : all;
        const newest = segments.reduce((max, row) => Math.max(max, row.at), 0);
        const staleS = segments.length && nowMs - newest > STALE_MS ? Math.round((nowMs - newest) / 1000) : 0;
        if (segments.length) rt.nextTick(() => paint(segments));
        return h("div", { class: "spectrum-view" }, [
          h("p", { class: "meta" }, [
            sourceBadges(rt, node && node.source ? [node.source] : []),
            ` ${board.display_name || `节点 ${board.node_id}`} · ${segments.length} 段 LO · ${segments.length ? segments[0].db.length : 0} bin · 检测器 ${segments.length ? segments[0].detector : "—"} · ${deps.live.statusLine()}`,
          ]),
          segments.length
            ? h("canvas", { class: "spectrum-plot", ref: canvas })
            : empty(rt, "还没收到频谱帧：板子没在发显示频谱，或当前节点没有频谱数据。"),
          staleS
            ? h("p", { class: "warn" }, `${staleS} 秒没有新频谱帧（曲线停在旧数据上）。`)
            : null,
        ]);
      };
    },
  };
}
```

- [ ] **Step 4: 接进实现表与注册表（本 Task 只为跑通测试，注册表全量对账在 Task 7）**

`components/index.js`：加 import 与映射：

```js
import { create as spectrumView } from "./spectrum-view.js";
...
  "spectrum-view": spectrumView,
```

`registry.js` 的 `COMPONENTS` 末尾（`site-tree` 之后）加：

```js
  {
    id: "spectrum-view",
    name: "真实频谱",
    summary: "板子扫到的连续频谱：按 LO 段拼接，实时线 + 最大保持（频率—幅度）",
    size: { w: 6, h: 4 },
    min: { w: 3, h: 3 },
    source: "live",
    workspace: "site",
    needs: ["live"],
    links: "channel",
  },
```

- [ ] **Step 5: 跑测试确认通过**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
node --test rftrack/frontend/workbench/test/components.test.mjs
```

Expected: 新用例 PASS；`registry.test.mjs` 此时会红（清单未更新），Task 7 处理。

- [ ] **Step 6: 不提交，进入 Task 6。**

---

### Task 6: 真实瀑布格子

**Files:**
- Create: `rftrack/frontend/workbench/components/waterfall-view.js`
- Modify: `components/index.js`、`registry.js`、`test/support/vue-fixture.mjs`
- Test: `test/components.test.mjs`

- [ ] **Step 1: 扩展假画布**

`vue-fixture.mjs` 的 `fakeCanvas` 里，Proxy 的 `get` 在 `canvas` 分支后加：

```js
      if (key === "createImageData") return (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
```

- [ ] **Step 2: 写失败用例**

`components.test.mjs` 追加：

```js
// --- 真实瀑布 ---------------------------------------------------------------

test("真实瀑布：没帧时同样只说缺数据，色表不是借口", () => {
  const { node } = render("waterfall-view", { effective: { refresh_ms: 250 } });
  assert.match(textOf(node), /还没收到频谱帧/);
});

test("真实瀑布：有新帧才前进一行，画布上出现位图", async () => {
  const view = render("waterfall-view", {
    frames: [spectrumFrame()],
    effective: { refresh_ms: 250 },
  });
  const surface = fakeCanvas();
  view.rt.refs.find((row) => row.value === null).value = surface;
  view.tree();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(surface.ops.some(([op]) => op === "putImageData"), "一帧之后必须有一行位图");
  const rowsBefore = surface.ops.filter(([op]) => op === "putImageData").length;
  view.tree(); // 同一版本、同一节拍：不该再落一行
  assert.equal(surface.ops.filter(([op]) => op === "putImageData").length, rowsBefore);
  view.socket = view.sockets[0];
  view.socket.sent(spectrumFrame({ seq: 8 }));
  view.tree();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(surface.ops.filter(([op]) => op === "putImageData").length, rowsBefore + 1);
});
```

- [ ] **Step 3: 跑测试确认失败**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
node --test rftrack/frontend/workbench/test/components.test.mjs
```

Expected: FAIL（`组件 waterfall-view 没注册`）。

- [ ] **Step 4: 实现**

`components/waterfall-view.js`：

```js
/**
 * 真实瀑布：时间—频率—幅度。每来一帧新频谱就前进一行（先按当前频段拼接再量化），
 * 色表来自 `vendor/waterfall-lut.json`（与旧控制台 256 项色表对拍过的那份）；
 * 取不到色表就退灰度并明说，不拿假色装品牌色。色阶跟随噪底（旧控制台口径）。
 */

import { resizeCanvas } from "../chart.js";
import { bandOf, composite, fresh, STALE_MS } from "../spectrum.js";
import { empty, sourceBadges } from "./parts.js";
import { currentBoard } from "./select.js";

export const plugin_id = "waterfall-view";

const LUT_URL = new URL("../vendor/waterfall-lut.json", import.meta.url);
let lutPromise = null;

export function lutOf(json, theme) {
  const entry = json && json.themes && json.themes[theme];
  return entry && Array.isArray(entry.lut) ? entry.lut : null;
}

export function grayscaleLut() {
  const lut = new Array(256 * 3);
  for (let j = 0; j < 256; j += 1) {
    lut[j * 3] = j;
    lut[j * 3 + 1] = j;
    lut[j * 3 + 2] = j;
  }
  return lut;
}

export function loadLut(fetcher = (url) => fetch(url)) {
  if (!lutPromise) {
    lutPromise = fetcher(LUT_URL)
      .then((response) => response.json())
      .catch(() => null);
  }
  return lutPromise;
}

/** 色阶下沿：各段 10 分位取中位；没有段回 -100（旧控制台的默认噪底）。 */
export function floorOf(segments) {
  const tenth = [];
  for (const row of segments) {
    if (!row.db.length) continue;
    const sorted = Float64Array.from(row.db).sort();
    tenth.push(sorted[Math.floor((sorted.length - 1) * 0.1)]);
  }
  if (!tenth.length) return -100;
  tenth.sort((a, b) => a - b);
  return tenth[tenth.length >> 1];
}

/** dB → 0..255；NaN 归 0（"这儿没读数"贴着底色，而不是冒充一个中间亮度）。 */
export function quantize(values, floor) {
  const lo = floor - 5;
  const span = 45;
  const out = new Uint8Array(values.length);
  for (let j = 0; j < values.length; j += 1) {
    const value = values[j];
    out[j] = Number.isNaN(value)
      ? 0
      : Math.max(0, Math.min(255, Math.round(((value - lo) / span) * 255)));
  }
  return out;
}

export function create(rt, deps) {
  const { h, ref } = rt;

  return {
    name: "WaterfallView",
    props: { widget: { type: Object, required: true } },
    setup(props) {
      const widget = props.widget;
      const beat = ref(0);
      const canvas = ref(null);
      let rows = [];
      let lastRange = "";
      let lastVersion = -1;
      let wfFloor = NaN;
      let lut = null;

      function schedule() {
        const ms = deps.store.effectiveOf(widget, "refresh_ms") || 250;
        widget.lease.setTimeout(() => {
          beat.value += 1;
          schedule();
        }, ms);
      }
      schedule();
      widget.lease.onRelease(() => {
        rows = [];
        lastVersion = -1;
      });

      if (typeof document !== "undefined") {
        loadLut().then((json) => {
          const theme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
          lut = json ? lutOf(json, theme) : null;
        });
      }

      function paint(segments, version, range) {
        const el = canvas.value;
        if (!el) return;
        const rangeKey = `${range[0]}:${range[1]}`;
        if (rangeKey !== lastRange) {
          rows = [];
          lastRange = rangeKey;
        }
        const { ctx } = resizeCanvas(el);
        if (version !== lastVersion) {
          lastVersion = version;
          const floor = floorOf(segments);
          wfFloor = Number.isNaN(wfFloor) ? floor : wfFloor + 0.1 * (floor - wfFloor);
          const width = Math.max(1, el.width);
          const values = composite(segments, range[0], range[1], width);
          rows.unshift(quantize(values, wfFloor));
          while (rows.length > el.height) rows.pop();
        }
        const palette = lut || grayscaleLut();
        const width = Math.max(1, el.width);
        const height = Math.max(1, rows.length);
        const image = ctx.createImageData(width, height);
        for (let y = 0; y < rows.length; y += 1) {
          const row = rows[y];
          for (let x = 0; x < width; x += 1) {
            const index = (row[x] || 0) * 3;
            const offset = (y * width + x) * 4;
            image.data[offset] = palette[index];
            image.data[offset + 1] = palette[index + 1];
            image.data[offset + 2] = palette[index + 2];
            image.data[offset + 3] = 255;
          }
        }
        ctx.putImageData(image, 0, 0);
      }

      return () => {
        beat.value;
        deps.signal.tick.value;
        const board = currentBoard(deps);
        if (!board) {
          return h("div", { class: "waterfall-view" }, empty(rt, "还没有选中节点：先选一块板。"));
        }
        const node = deps.live.node(board.node_id);
        const nowMs = deps.live.now();
        const all = node && node.spectra ? [...node.spectra.values()] : [];
        const visible = fresh(node && node.spectra, nowMs);
        const segments = visible.length ? visible : all;
        const range = bandOf(segments);
        const newest = segments.reduce((max, row) => Math.max(max, row.at), 0);
        const staleS = segments.length && nowMs - newest > STALE_MS ? Math.round((nowMs - newest) / 1000) : 0;
        if (range) rt.nextTick(() => paint(segments, node ? node.spectraVersion : 0, range));
        return h("div", { class: "waterfall-view" }, [
          h("p", { class: "meta" }, [
            sourceBadges(rt, node && node.source ? [node.source] : []),
            ` ${board.display_name || `节点 ${board.node_id}`} · ${segments.length} 段 LO · 每格 = 一次有新帧的刷新 · ${deps.live.statusLine()}`,
          ]),
          range
            ? h("canvas", { class: "waterfall-plot", ref: canvas })
            : empty(rt, "还没收到频谱帧：板子没在发显示频谱，或当前节点没有频谱数据。"),
          lut ? null : h("p", { class: "muted" }, "色表未就绪时临时灰度显示。"),
          staleS ? h("p", { class: "warn" }, `${staleS} 秒没有新频谱帧（瀑布停在旧数据上）。`) : null,
        ]);
      };
    },
  };
}
```

- [ ] **Step 5: 接进实现表与注册表**

`components/index.js` 加 `import { create as waterfallView } from "./waterfall-view.js";` 与 `"waterfall-view": waterfallView,`。

`registry.js` 的 `COMPONENTS` 末尾加：

```js
  {
    id: "waterfall-view",
    name: "真实瀑布图",
    summary: "同一块板的时间—频率—幅度：每有新帧前进一行，色阶跟随噪底",
    size: { w: 6, h: 4 },
    min: { w: 3, h: 3 },
    source: "live",
    workspace: "site",
    needs: ["live"],
    links: "channel",
  },
```

- [ ] **Step 6: 跑测试确认通过**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
node --test rftrack/frontend/workbench/test/components.test.mjs
```

Expected: 新用例 PASS。

- [ ] **Step 7: 不提交，进入 Task 7。**

---

### Task 7: 注册表收尾、删骨架、全量闸

**Files:**
- Modify: `registry.js`（PLANNED）、`test/registry.test.mjs`
- Delete: `components/spectrum-band.js`、`test/spectrum-band.test.mjs`

- [ ] **Step 1: 删两条 PLANNED，加 `spectrum-history`**

`registry.js` 里删除 `spectrum-view` 与 `waterfall-view` 两个对象，替换为：

```js
  {
    id: "spectrum-history",
    name: "频谱历史（逐 bin MAX 栅格）",
    summary: "把实时频谱留成可回查的历史（尚未落库）",
    available: false,
    workspace: "site",
    reason:
      "实时频谱已接通：`capture.py` 的 `_frame()` 已把频谱帧发布到 `/ws/live`，页面按 LO 段拼接显示。但逐 bin MAX 的历史栅格还没建：`spectrum_grid.py`、`spectrum_capture` 表与 `GET /api/spectrum` 都不存在。多页面共享历史、离开页面后的回查因此不可用；瀑布只活在当前这次打开期间",
    stage: "P0 阶段 4",
  },
```

- [ ] **Step 2: 更新注册表测试**

`registry.test.mjs`：

1. 组件清单数组末尾加 `"spectrum-view", "waterfall-view"`，`live` 来源数组末尾加 `"spectrum-view", "waterfall-view"`；测试名「十三个组件」改「十五个组件」。
2. PLANNED 用例里删掉：

```js
  const spectrum = registry.PLANNED.find((entry) => entry.id === "spectrum-view");
  assert.match(spectrum.reason, /连续频谱/, "把离散频道当频谱是 §2.3 禁止的那件事，必须在数据里就说明白");
```

换成：

```js
  const liveIds = registry.COMPONENTS.map((entry) => entry.id);
  assert.ok(liveIds.includes("spectrum-view") && liveIds.includes("waterfall-view"), "实时频谱/瀑布已上线，必须出现在 COMPONENTS");
  const history = registry.PLANNED.find((entry) => entry.id === "spectrum-history");
  assert.ok(history, "频谱历史还没做，PLANNED 里必须留着这一条");
  assert.match(history.reason, /\/api\/spectrum/);
```

3. `staged.length >= 2` 改为 `>= 1`（实时两条已升走，只剩历史一条还在阶段 4）。
4. `KNOWN_IDS.has("spectrum-view") === false` 改为：

```js
  assert.equal(registry.KNOWN_IDS.has("spectrum-view"), true);
  assert.equal(registry.KNOWN_IDS.has("spectrum-history"), false, "未上线的条目不算已注册的组件");
```

- [ ] **Step 3: 删骨架与它的测试**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
rm rftrack/frontend/workbench/components/spectrum-band.js rftrack/frontend/workbench/test/spectrum-band.test.mjs
```

- [ ] **Step 4: 全量前端闸**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
node --test rftrack/frontend/workbench/test/
```

Expected: 全 PASS（含 registry/components/waterfall-lut）。

- [ ] **Step 5: 全量后端闸**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58/rftrack/backend
NO_PROXY= no_proxy= /opt/homebrew/bin/python3 -m pytest tests -q --junit-xml=/tmp/rt-all.xml
```

Expected: 全 PASS（原 1 条 skip 仍可接受）。

- [ ] **Step 6: 不提交，进入 Task 8。**

---

### Task 8: Docker 重建 + 真机可视化认证

**Files:**
- 临时脚本：`/tmp/rftrack-spectrum-v1/verify.py`、`/tmp/rftrack-spectrum-v1/open_demo.py`

- [ ] **Step 1: 记录重建前基线**

```bash
curl -s --noproxy '*' http://127.0.0.1:9999/api/health | /opt/homebrew/bin/python3 -c "import json,sys; d=json.load(sys.stdin); print(d['capture']['skipped_frames'], d['capture'].get('spectra_published'))"
```

Expected: `skipped_frames.spectrum` 是一个很大的数（>0），`spectra_published` 缺失或 0。

- [ ] **Step 2: 重建镜像并重启（沿用现有 compose 与端口）**

```bash
cd /Users/fcj/workspace/FPV_space/QiYun-RMC58
RFTRACK_HOST_PORT=9999 docker compose -f rftrack/deploy/docker-compose.yml up -d --build
```

Expected: 构建成功，容器健康；`/api/health` 可达。

- [ ] **Step 3: 重建后基线**

```bash
curl -s --noproxy '*' http://127.0.0.1:9999/api/health | /opt/homebrew/bin/python3 -c "import json,sys; d=json.load(sys.stdin); c=d['capture']; print(c['spectra_published'], c['spectra_unattributed'], c['skipped_frames'])"
```

Expected: `spectra_published > 0` 且持续上涨；`skipped_frames` 里不再有 `spectrum`。

- [ ] **Step 4: Playwright 可视化验证**

脚本要点（真浏览器、真实 USB C5 的频谱帧）：

1. 打开 `http://127.0.0.1:9999/workbench/`，选场地与那块板（沿用控制链脚本的 picker 选择器）。
2. 从组件库加「真实频谱」与「真实瀑布图」（`aside.panel--library button.lib-add` 按文案过滤）。
3. 对两张画布做两次「像素 alpha 计数 + dataURL」采样，间隔 ≥ 1.2 s：断言像素非空、两次 dataURL 不同。
4. `page.on("websocket")` 计数 == 1；无 `/api/spectrum` 请求；无 console/pageerror。
5. 截图 `01-spectrum.png`/`02-waterfall.png`/`03-full.png`，并保存实际数值到 `report.json`。

运行：

```bash
/opt/homebrew/bin/python3 /tmp/rftrack-spectrum-v1/verify.py
```

Expected: 全部断言 PASS；截图里能看到曲线与瀑布行。

- [ ] **Step 5: 开可见窗口演示**

```bash
/opt/homebrew/bin/python3 /tmp/rftrack-spectrum-v1/open_demo.py
```

Expected: 可见浏览器窗口停在已加好两张图的布局上（脚本保活，窗口不自动关）。

- [ ] **Step 6: 更新项目记忆**

在 `/Users/fcj/.qoder-cn/projects/-Users-fcj-workspace-FPV-space-QiYun-RMC58/memory/rftrack-ingress-bench-facts.md` 追加一条：频谱实时通路上线（消息形状、计数、两插件、真机实测数字、脚本路径）。

---

## 自检记录

- 规格覆盖：§6（Task 1/2）、§7.1（Task 3）、§7.2（Task 4）、§7.3（Task 5）、§7.4（Task 6）、§7.5（Task 5/6/7）、§8（Task 5/6 边界 + Task 8 计数）、§9（各 Task 测试 + Task 7/8 全量）。
- 类型一致：`node.spectra`（Map）、`spectraVersion`、`live.now()`、`fresh/bandOf/composite/STALE_MS`、`floorOf/quantize/loadLut/lutOf/grayscaleLut` 在任务间同名。
- 无占位符；每步含可执行命令或完整代码。
- 已知取舍：全无新鲜段时停在最后一帧并告警（不让图消失读成"通路没了"）；瀑布色表未就绪时灰度并明示。