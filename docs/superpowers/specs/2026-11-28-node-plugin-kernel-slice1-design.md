# 单机控制台插件化：切片 1 节点插件内核设计

日期：2026-11-28
状态：第 1–4 节已逐节确认；用户已授权开始切片 1

## 1. 目标与边界

切片 1 只建共享节点插件内核，不新增业务页面：

1. 每个插件实例可绑定一个节点：跟随当前选择，或固定到指定节点。
2. 能力闸只认节点声明；未声明、声明不支持、声明缺上限都不可用。
3. 实时层新增 `telemetry` 帧，所有插件共享同一份节点实时视图。
4. 命令客户端复用现有 `POST /api/nodes/{id}/command`，不另开串口、不另建命令协议。
5. 写权限与设备模式由服务端租约仲裁：只读监控可并存，写操作与 timer/power/flashing 模式互斥。
6. 工作台状态栏常驻显示当前节点的内核状态，保证“现在看的是哪块板、什么模式、是否可写、数据是否新鲜”可见。

非目标：

- 不实现频道卡、全景、缩放、历史、遥测面板、扫描器、RAW IQ、计时、功率或烧录业务组件。
- 不修改固件，不新增数据库表，不把租约持久化到 SQLite。
- 不删除 `/app/` 旧控制台，不改变现有 `/ws/live` 一条连接的原则。
- 不做多进程分布式租约；当前部署是单后端进程，租约随进程重启清空。

## 2. 架构

```
插件实例配置
   │ node_mode / node_id / write_access / mode
   ▼
frontend/workbench/node-kernel.js（纯 JS，无 Vue）
   │ 绑定解析、能力闸、新鲜度、命令、租约
   ├── context.js（节点名册与当前选择）
   ├── live.js（共享实时视图，含 telemetry）
   └── api.js（节点内核 REST + 既有 command REST）
                  │
                  ▼
backend/app/services/node_kernel.py（内存租约仲裁）
   ├── routers/node_kernel.py（状态 / 获取 / 释放租约）
   └── routers/nodes.py（command 扩展 write / lease_id / site）
                  │
                  ▼
backend/app/services/node_control.py（唯一命令通路）
```

后端 `NodeKernelService` 只负责任务仲裁，不解析命令、不接触串口。所有命令仍交给 `NodeControl.send()`。前端内核不认识 Vue，可在 Node 测试中直接断言；工作台根实例负责它的生命周期。

## 3. 节点绑定与能力闸

插件实例配置：

```json
{
  "node_mode": "selected",
  "node_id": null,
  "refresh_ms": 1000,
  "write_access": false,
  "mode": "monitor"
}
```

约束：

- `node_mode` 只接受 `selected | fixed`。
- `selected` 跟随 `context.state.nodeId`；切换节点时旧节点的实时快照、租约句柄与错误状态全部清空。
- `fixed` 必须给出整数 `node_id`，且该节点必须属于当前场地；跨场地固定节点返回 `node_site_mismatch`。
- `refresh_ms` 范围 200–600000，默认 1000。
- `write_access` 默认 `false`；汇聚实例永远只读。
- `mode` 只接受 `monitor | timer | power | flashing`。
- 能力检查函数 `requireCapability(name)` 只接受 `node.capabilities[name].supported === true`；`null`、缺失、`undeclared`、`declared_unsupported`、`missing_limits` 全部拒绝。

## 4. 实时数据契约

`/ws/live` 新增消息：

```json
{
  "kind": "telemetry",
  "site_id": 1,
  "node_id": 1,
  "source": "real",
  "ts": "2026-11-28T00:00:00+00:00",
  "t_ms": 12345,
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
  "running": true
}
```

单位约定：

- `rotation_mhz` 保留固件字段名，单位是毫赫兹（rotations/second × 1000）。
- `link_fill_pm` 单位是千分比。
- 其余时间字段单位是微秒，`t_ms` 是板子启动后的毫秒数。

`snapshot` 新增 `telemetry: [<同样消息>...]`，按 `node_id` 排序，每节点只留最后一帧。前端节点行新增 `telemetry`、`telemetryAt`、`telemetryVersion`；遥测独立判断新鲜度，默认超过 3 秒即 `stale`，不用电平帧的新鲜度代替。

## 5. 命令与租约契约

### 5.1 命令请求扩展

`POST /api/nodes/{id}/command` 请求体在兼容旧客户端的前提下扩展：

```json
{
  "command": "STATUS?",
  "write": false,
  "lease_id": null,
  "site": 1
}
```

- 旧客户端只传 `command` 时行为不变。
- `write=false` 是查询，不需要租约。
- `write=true` 必须携带有效的写租约；内核客户端未显式持租约时，由服务端临时获取短租约，命令结束立即释放。
- 传入 `site` 时必须与节点所属场地一致，否则 409 `node_site_mismatch`。

### 5.2 租约 API

`GET /api/nodes/{id}/kernel?site=1`

```json
{
  "node_id": 1,
  "site_id": 1,
  "capabilities": {"levels": {"supported": true}},
  "mode": "monitor",
  "leases": [
    {
      "id": "lease-...",
      "mode": "monitor",
      "owner": "workbench",
      "write_access": false,
      "expires_at": "2026-11-28T00:00:30+00:00"
    }
  ],
  "server_time": "2026-11-28T00:00:00+00:00"
}
```

`POST /api/nodes/{id}/kernel/lease?site=1`

```json
{"mode": "timer", "owner": "widget:timer-1", "ttl_s": 120, "write_access": true}
```

`DELETE /api/nodes/{id}/kernel/lease/{lease_id}?site=1`

仲裁规则：

- 只读 `monitor` 租约可并存。
- 任意 `write_access=true` 租约都是独占。
- `timer | power | flashing` 视为独占模式，即使 `write_access=false` 也拒绝与其他租约并存。
- 同一 `owner` 重复获取同一模式视为续租；更换模式必须先释放旧租约。
- `ttl_s` 范围 5–300，默认 30；过期租约在下次访问时惰性清理。
- 租约 id 使用服务端生成的随机 token，客户端不能指定。
- 进程重启后租约全部清空，设备模式回落 `monitor`；页面下一次刷新会看到真实状态。

## 6. 前端内核接口

`createNodeKernel({ api, context, live, timers, now })` 提供：

- `configure(instanceId, config)`：规范化并保存一个插件实例的绑定配置。
- `remove(instanceId)`：删除绑定并释放其租约。
- `resolve(instanceId)`：返回 `{ state, node, live, telemetry, kernel, reason }`。
- `requireCapability(instanceId, name)`：能力不满足时抛出带 reason 的错误。
- `command(instanceId, command, { write = false } = {})`：经共享 API 发命令。
- `acquire(instanceId)` / `release(instanceId)`：获取或释放当前实例的模式租约。
- `selected()`：为状态栏解析当前选中节点。
- `start()` / `stop()`：状态栏轮询生命周期；轮询只读内核状态，不触碰设备命令。
- `statusParts()`：状态栏片段。

状态词表：

- 绑定：`no_site | no_node | node_missing | node_site_mismatch | ready`
- 数据：`empty | fresh | stale | offline`
- 写权：`read_only | aggregator_read_only | writable | lease_required | lease_conflict`
- 模式：`monitor | timer | power | flashing`

## 7. 错误、兼容与回退

- 遥测坏帧只增加 `bad_frames`，不建节点行、不覆盖最后一帧。
- 无归属遥测只计 `telemetry_unattributed`，不进快照、不缓存。
- 租约冲突返回 409 `lease_conflict`，详情包含当前模式与持有者。
- 跨场地节点返回 409 `node_site_mismatch`。
- 旧命令客户端不受影响；旧页面不认识 `telemetry` 时只增加未知帧计数，不影响 samples/spectrum。
- 回退只需停用前端内核状态条并移除新增路由；采集、实时与旧命令通路保持原状。无数据库迁移需要回滚。

## 8. 安全边界

- 租约 API 与命令写侧继续使用 `require_writable_session`，汇聚实例 405。
- 命令形状校验仍由 `NodeControl.validate_command()` 唯一负责；内核不复制白名单。
- 插件不能直接访问 `BridgeHub`、串口或 Web Serial。
- 固定节点必须通过当前场地校验，不能靠 node_id 猜测跨场地对象。
- 状态栏与诊断入口不输出命令凭据；租约 token 只用于当前后端进程内的写权仲裁。

## 9. 验收

自动化：

- 后端遥测发布、快照、未归属与坏帧测试。
- 租约获取/续租/释放/过期/冲突/跨场地/汇聚只读测试。
- 命令接口旧请求兼容、写租约强制、查询免租约测试。
- 前端遥测合并、独立陈旧度、绑定解析、能力闸、写权与租约状态测试。
- 工作台注册表、现有实时与组件测试不降。

真机：

- USB C5 连接后 `/api/health` 的 `telemetry_published` 增长，`skipped_frames.telemetry` 不增长。
- 浏览器 `/workbench/` 状态栏显示当前节点、`monitor`、只读、遥测新鲜。
- 断开 C5 后状态变为 `stale/offline`，重连后恢复 `fresh`。
- 通过内核命令客户端执行一次只读 `STATUS?`，确认既有命令通路可用。
- 获取一个短写租约并释放，确认服务端状态回到无持有者；不执行会改变设备模式的命令。
