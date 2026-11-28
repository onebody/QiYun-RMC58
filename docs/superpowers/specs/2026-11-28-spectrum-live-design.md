# 工作台真实频谱与瀑布图（实时通路）设计

日期：2026-11-28
状态：已确认范围（方案 C：实时通路 + 频谱历史留在 PLANNED）

## 1. 背景与目标

工作台（`rftrack/frontend/workbench/`）今天只有离散频道电平的图，没有频率分辨的频谱。
旧单节点控制台（`web/`）有完整的「拼接全景 + 瀑布」实现（`web/src/views/panorama.ts`），
但数据只进旧页面的 `store.ts`，工作台这条链上频谱帧被采集层丢弃。

目标：让工作台插件直接显示**板子正在扫出的真实频谱**并自动刷新（用户原话：
"自动扫频刷新数据，这功能并没有啊，应该在插件里面自己实现掉"）：

1. 采集层接住频谱帧，按节点归属后经每页唯一的 `/ws/live` 推送。
2. 两个新插件格子：`spectrum-view`（实时频谱 + 最大保持）、`waterfall-view`（瀑布）。
3. 不落库、不开新端点；频谱历史作为明确的后续条目登记在 `registry.PLANNED`。

## 2. 非目标

- 不做 `spectrum_grid.py` / `spectrum_capture` 表 / `GET /api/spectrum`（历史回查）。
- 不开 `/ws/spectrum`；不破坏"整页一条 `/ws/live`"的判据。
- 不动固件、SPEC 设置与 `src` 侧协议；频谱帧当前已由板子持续发出。
- 不做导出、多页面共享历史、服务端合帧节流。

## 3. 关键事实（实测证据，2026-11-27）

- 运行中的 USB C5（`/dev/cu.usbmodem21401`，容器 9999）健康检查：
  `skipped_frames.spectrum = 18262`，即板子**已在持续发 FRAME_SPECTRUM**，是
  `capture.py::_frame()` 把无 `channels` 的帧整帧丢弃（`_count_skipped`）。
- `frame_parser.parse_spectrum(payload)` 已能解出：
  `seq, loKhz, startOffHz, binHz, detector, db[]`（每 bin 一个 u8 码，
  dBFS = code/2 − 127.5；UART 出口钳到 ≤512 bins）。
- `LiveHub`（`services/live.py`）只认 `samples` 与 `event` 两类消息，快照同口径。
- 旧控制台参考口径：按 `loKhz` 分段的 latest/maxHold/avg；拼接时每个像素取
  "LO 最近的那一段"的最近 bin；瀑布每转一圈一行，色阶跟随噪底
  （各段 floor 中位、平滑，floor−5 起 45 dB 跨度）。
- 256 项色表已对拍：`workbench/vendor/waterfall-lut.json`（dark/light 两套 `lut`）。
- 工作台占位骨架 `components/spectrum-band.js` 记录了三条缺口；
  本设计落地后 "capture" 与 "path" 两条翻案，骨架与其测试一并删除。

## 4. 架构与数据流

```
板子 --FRAME_SPECTRUM--> capture._frame
                           |  (SPECTRUM 分支，先于 "channels" 检查)
                           v
                    _node_for(endpoint) --无归属--> spectra_unattributed+1（不缓冲）
                           | 有归属
                           v
              LiveHub.publish(site_id, {"kind":"spectrum", ...})
                           |  内存按 (node_id, loKhz) 留最后一帧
                           v
              /ws/live（每页一条）--> live.js mergeSpectrum
                           |
                           v
          node.spectra: Map<loKhz, row>  <-- 两个插件格子按节拍读
                           |
              spectrum.js（新鲜段过滤 + 拼接）
                    /                    \
        spectrum-view（线）        waterfall-view（位图行）
```

## 5. 消息格式

沿用 `samples` 消息的元数据字段（`capture.py::_emit` 同款）：camelCase 来自
`parse_spectrum` 的键名，元数据与 samples 一致。

```json
{
  "kind": "spectrum",
  "ts": "2026-11-27T16:00:00.000000Z",
  "site_id": 1,
  "gateway_id": 1,
  "node_id": 3,
  "transport_addr": "/dev/cu.usbmodem21401",
  "display_name": "C5-USB",
  "ep": "...",
  "source": "real",
  "seq": 12345,
  "loKhz": 5677000,
  "startOffHz": -5000000,
  "binHz": 20000,
  "detector": 1,
  "db": [-98.5, -97.0, -98.0, "..."]
}
```

`snapshot` 增加 `"spectra": [<同样消息>...]`，按 `(node_id, loKhz)` 升序，
保证晚加入的页面不用等下一轮扫频。

## 6. 后端改动

### 6.1 `services/capture.py`

- `_frame()`：`decode` 之后、`"channels" not in decoded` 分支之前，按
  `piece.type == frame_parser.FRAME_SPECTRUM` 分流到新方法 `_spectrum(endpoint, decoded)`。
- `_spectrum()`：
  - `_node_for(endpoint)` 为 `None` → `self.spectra_unattributed += 1`，**不进 pending 缓冲**
    （频谱是最新状态，攒陈旧帧无意义；与电平帧 pending 的理由不同）。
  - 有归属 → 计 `self.spectra_published += 1`；`publisher` 为 `None` 时到此为止；
    否则 `publish(node.site_id, {...})`，元数据字段与 `_emit` 的 samples 消息一致，
    `ts = utcnow().isoformat()`。
- `status()` 暴露 `spectra_published` / `spectra_unattributed`；
  `skipped_frames` 不再因正常频谱帧增长（坏帧仍走原 `_count_skipped`）。

### 6.2 `services/live.py`

- `_remember()` 增加 `kind == "spectrum"` 分支：`_spectra[site_id][(node_id, loKhz)] = message`。
- `snapshot()` 增加 `"spectra": [...]`（按 `(node_id, loKhz)` 排序）。
- `status()` 的计数沿用 `_snapshot_nodes` 的安全模式：频谱份数用独立计数器
  `_snapshot_spectra`，不在事件循环外遍历可变的嵌套字典。
- 队列语义不变（每订阅者丢最旧）；不做服务端合帧。

## 7. 前端改动

### 7.1 `live.js`

- 节点行新增 `spectra: new Map()`、`spectraVersion: 0`；建行逻辑抽成
  `ensureNode(frame)`，`mergeSamples` 与新增的 `mergeSpectrum` 共用（同一 NODE_CAP 剔除）。
- `mergeSpectrum(frame)`：
  - `node_id`/`loKhz`/非空 `db` 缺失 → `state.badFrames += 1`，丢弃。
  - 成功 → `node.spectra.set(loKhz, { seq, loKhz, startOffHz, binHz, detector, db, at })`，
    `node.spectraVersion += 1`，`node.ts = at`（若更晚），`state.spectra += 1`，
    `state.lastSpectrumAt = at`。
- `ingestSnapshot`：清空后先合并 `samples`，再合并 `message.spectra`（同一建行逻辑）。
- 暴露 `spectra(nodeId)` 与 `spectrumVersion(nodeId)` 给组件；`statusLine()` 不变。

### 7.2 新纯函数模块 `workbench/spectrum.js`

无 Vue、可被 Node 直接断言：

- `fresh(spectra, nowMs, staleMs = 3000)` → 数组，最后一个帧时刻在窗口内的段。
- `bandOf(segments)` → `[f0Khz, f1Khz]`（每段 `loKhz + startOffHz/1000` 起，
  长度 `db.length * binHz/1000`）；空 → `null`。
- `composite(segments, f0Khz, f1Khz, width, project = (row) => row.db)` →
  `Float32Array(width)`，NaN 表空隙。逐像素：频率 → 每段最近 bin，选 `|f − loKhz|`
  最小的一段（重叠区取 LO 最近，旧控制台口径）。**不做插值**。

### 7.3 `components/spectrum-view.js`（真实频谱）

- 板子取 `select.js` 的 `currentBoard(deps)`（四级选择器唯一判据）；节点名进元信息。
- 画布 DPR 感知（沿用 `node-rawiq.js` 的现做法）；节拍 `refresh_ms` 默认 500。
- 每拍：`fresh()` → `bandOf()` → 实时线（`db`）+ 最大保持线（按 LO 段维护，
  `db.length/binHz/detector` 变化即重置该段；节点切换整体重置）。
- X 轴 MHz（`fmtKhzAsMhz`），Y 轴固定 −120…−20 dBFS，20 dB 网格。
- 元信息：`<节点名> · N 段 LO · M bin · 检测器 D · <live.statusLine()>`；
  最新帧 > 3 s → `.warn`"N 秒没有新频谱帧（曲线停在旧数据上）"。
- 空状态："还没收到频谱帧：板子没在发显示频谱，或当前节点没有频谱数据。"
  ——只说事实，不诊断天线，不承诺任何命令。

### 7.4 `components/waterfall-view.js`（真实瀑布）

- 同一板子选择与节拍（默认 250）；仅当 `spectrumVersion` 相比上一拍变化时前进一行：
  `composite(db)` 按画布宽度重采 → 量化到 256 级 → 环形行缓冲（新在上，长度=绘图高）。
- 色表：`fetch(new URL("../vendor/waterfall-lut.json", import.meta.url))`，模块级缓存；
  主题按 `document.documentElement.dataset.theme === "light"` 选 `themes.light`，
  否则 `themes.dark`。失败 → 灰度渐变 + `.warn`"色表加载失败，临时灰度"，不静默。
- 色阶：各段 `db` 10 分位取中位，`wfFloor` 0.1 平滑；无数据默认 −100；
  `lo = floor − 5`，跨度 45 dB（旧控制台口径）。
- 节点切换或 `bandOf` 范围变化清环；> 3 s 无新帧 → 同款警告；空状态同频谱图。
- 标签："每格 = 一次有新帧的刷新 · 当前 refresh_ms"。

### 7.5 注册表与实现表

- `registry.js`：`spectrum-view`（真实频谱）与 `waterfall-view`（真实瀑布图）
  升入 `COMPONENTS`：`source: "live"`、`workspace: "site"`、`needs: ["live"]`、
  `links: "channel"`；各自 `config.refresh_ms` 默认 500 / 250。
- `PLANNED`：删除上述两条，新增 `spectrum-history`
  （名称：频谱历史（逐 bin MAX 栅格）），reason 写明缺 `spectrum_grid.py`、
  `spectrum_capture` 表、`GET /api/spectrum`，多页面共享历史与回查均不可用。
- `components/index.js` 增加两个实现；删除 `components/spectrum-band.js` 与
  `test/spectrum-band.test.mjs`（三条缺口测试的使命随功能落地结束）。

## 8. 错误与边界

- 无归属频谱帧：计数 `spectra_unattributed`，不发布、不缓冲。
- 换场地：`live.js` 整份清空节点表（含 spectra），组件重读为空态。
- 换 LO 计划：旧段 3 s 后退出拼接；瀑布范围变化清环。
- detector 或 binHz 变化：该 LO 段最大保持重置，不跨口径比较。
- 色表加载失败：灰度 + 明示，不伪造品牌色。
- 帧量：≤512 bin × 约 6 B ≈ 3 KB/帧、每秒数帧级；若 `/ws/live` 的 `dropped`
  实测上涨，后续单独立项做服务端合帧，本期不做。

## 9. 测试与验收

### 9.1 后端（pytest）

- 造真实 SPECTRUM 帧字节（用 `frame_parser` 的常量与打包方式）喂 capture：
  断言发布消息字段（kind/node_id/loKhz/db 长度与首尾值）、`spectra_published` 增长、
  `skipped_frames.spectrum` 不增长。
- 无节点归属时：`spectra_unattributed` 增长，hub 未收到该帧。
- `LiveHub`：publish 两段不同 LO → 快照 `spectra` 含两条并排序；
  同 (node, lo) 后到覆盖先到。

### 9.2 前端（node --test）

- `live.js`：合并增量、快照合并、换场清空、坏帧计数、`spectraVersion` 单调。
- `spectrum.js`：手写字面量夹具（3 段 LO × 4 bin），断言 `bandOf`、`fresh`、
  `composite` 的逐像素期望值（重叠取最近 LO、空隙 NaN）；期望值由人手写，不由被测函数生成。
- 注册表对账测试自动覆盖新条目；删除 spectrum-band 测试后全量跑绿。

### 9.3 全链路与可视化认证

- 既有控制链 28 条断言与全部前后端测试不降。
- 重建 Docker 镜像，容器仍起在 9999（同一 compose 项目与数据卷）。
- 对真实 USB C5 浏览器实测：
  - `/api/health` 里 `skipped_frames.spectrum` 停涨、`spectra_published` 上涨；
  - 两张新图可加入布局；频谱画布有真实像素且两拍之间变化；
  - 瀑布逐行增长；页面只有一条 `/ws/live` 连接；无 console/pageerror；
  - 截图留证，最后开可见浏览器窗口演示。
- 证据分级照旧：源码审计 / 实测 / 推断分开写；截图上没有的不说。