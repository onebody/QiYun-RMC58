import assert from "node:assert/strict";
import test from "node:test";

import { createNodeKernel } from "../node-kernel.js";

function rig({ siteId = 1, nodeId = 10, liveStatus = "open" } = {}) {
  const context = {
    state: {
      siteId,
      nodeId,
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
    status: () => ({ status: liveStatus }),
  };
  const commands = [];
  const leases = [];
  const released = [];
  const api = {
    nodeKernel: async () => ({ mode: "monitor", capabilities: { levels: { supported: true } }, leases: [] }),
    nodeCommand: async (...args) => { commands.push(args); return { command: args[1] }; },
    acquireNodeLease: async (...args) => {
      leases.push(args);
      return { id: "lease-1", mode: args[2].mode, write_access: args[2].write_access };
    },
    releaseNodeLease: async (...args) => { released.push(args); return { released: args[2] }; },
  };
  const intervals = [];
  const cleared = [];
  const timers = {
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: (id) => cleared.push(id),
  };
  const kernel = createNodeKernel({ api, context, live, timers, now: () => 0 });
  return { kernel, context, live, commands, leases, released, intervals, cleared };
}

test("selected 跟随当前节点，fixed 校验当前场地", () => {
  const { kernel } = rig();
  kernel.configure("a", { node_mode: "selected" });
  assert.equal(kernel.resolve("a").node.node_id, 10);
  kernel.configure("b", { node_mode: "fixed", node_id: 20 });
  assert.equal(kernel.resolve("b").state, "node_site_mismatch");
});

test("未配场地、未选节点与节点消失各有稳定状态", () => {
  const { kernel, context } = rig({ siteId: null, nodeId: null });
  kernel.configure("a", { node_mode: "selected" });
  assert.equal(kernel.resolve("a").state, "no_site");
  context.state.siteId = 1;
  assert.equal(kernel.resolve("a").state, "no_node");
  context.state.nodeId = 99;
  assert.equal(kernel.resolve("a").state, "node_missing");
});

test("能力只认 supported === true", () => {
  const { kernel } = rig();
  kernel.configure("a", { node_mode: "selected" });
  assert.doesNotThrow(() => kernel.requireCapability("a", "levels"));
  assert.throws(() => kernel.requireCapability("a", "spectrum"), /spectrum/);
});

test("写命令携带当前租约，释放后清空句柄", async () => {
  const { kernel, commands, leases, released } = rig();
  kernel.configure("a", { node_mode: "selected", write_access: true, mode: "timer" });
  await kernel.acquire("a");
  await kernel.command("a", "STATUS?", { write: true });
  assert.deepEqual(leases[0], [10, 1, { mode: "timer", owner: "a", ttl_s: 30, write_access: true }]);
  assert.deepEqual(commands.at(-1), [10, "STATUS?", { write: true, lease_id: "lease-1", site: 1 }]);
  await kernel.release("a");
  assert.deepEqual(released[0], [10, 1, "lease-1"]);
  assert.equal(kernel.resolve("a").config.leaseId, null);
});

test("重新配置与删除都会释放旧租约，切场地后仍按原场地释放", async () => {
  const { kernel, context, released } = rig();
  kernel.configure("a", { node_mode: "fixed", node_id: 10, mode: "power" });
  await kernel.acquire("a");
  context.state.siteId = 2;
  kernel.configure("a", { node_mode: "fixed", node_id: 20, mode: "monitor" });
  await Promise.resolve();
  assert.deepEqual(released[0], [10, 1, "lease-1"]);
  context.state.siteId = 1;
  kernel.configure("a", { node_mode: "fixed", node_id: 10, mode: "monitor" });
  await kernel.acquire("a");
  await kernel.remove("a");
  assert.deepEqual(released.at(-1), [10, 1, "lease-1"]);
  assert.equal(kernel.resolve("a").state, "node_missing");
});

test("只有遥测没有电平行时也按遥测时间判断新鲜度", () => {
  const { kernel, live } = rig({ liveStatus: "closed" });
  live.telemetryOf = () => ({ at: 0, t_ms: 100 });
  live.telemetryStale = (row) => !row || row.at === 0;
  kernel.configure("a", { node_mode: "selected" });
  assert.equal(kernel.resolve("a").data, "stale");
  live.telemetryStale = () => false;
  assert.equal(kernel.resolve("a").data, "fresh");
  live.telemetryOf = () => null;
  assert.equal(kernel.resolve("a").data, "offline");
});

test("状态条显示节点、模式、写权和独立遥测状态", async () => {
  const { kernel, live } = rig();
  kernel.configure("__statusbar__", { node_mode: "selected" });
  live.node = () => ({ at: 0 });
  live.telemetryStale = () => false;
  await kernel.refreshSelected();
  const [part] = kernel.statusParts();
  assert.equal(part.label, "节点内核");
  assert.match(part.value, /A · monitor · 只读 · 遥测新鲜/);
  assert.equal(part.tone, "ok");
});

test("start 幂等并按配置间隔刷新，stop 后不再刷新", async () => {
  const { kernel, intervals, cleared } = rig();
  kernel.configure("__statusbar__", { refresh_ms: 250 });
  kernel.start();
  kernel.start();
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 250);
  await intervals[0].fn();
  assert.ok(kernel.resolve("__statusbar__").kernel);
  kernel.stop();
  assert.deepEqual(cleared, [1]);
});
