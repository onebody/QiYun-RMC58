import assert from "node:assert/strict";
import test from "node:test";

import { create } from "../components/plugin-market.js";
import { fakeRt, textOf, walk } from "./support/vue-fixture.mjs";

const PLUGIN_ID = "com.example.rule";
const entry = {
  plugin_id: PLUGIN_ID,
  status: "enabled",
  manifest: { id: PLUGIN_ID, version: "1.0.0", caps: ["rule"] },
  files: [],
  stats: {},
};

function harness({ deferredPlugins = false } = {}) {
  const rt = fakeRt();
  const changes = [];
  const state = { installed: true, status: "enabled", fail: null, pluginCalls: 0 };
  let resolvePlugins;
  const current = () => ({ ...entry, status: state.status });
  const write = (action) => async (pluginId) => {
    assert.equal(pluginId, PLUGIN_ID);
    if (state.fail === action) throw new Error(`${action} failed`);
    if (action === "enable") state.status = "enabled";
    if (action === "disable") state.status = "disabled";
    if (action === "uninstall") state.installed = false;
  };
  const api = {
    base: "",
    plugins: deferredPlugins
      ? () => {
        state.pluginCalls += 1;
        return new Promise((resolve) => { resolvePlugins = resolve; });
      }
      : async () => {
        state.pluginCalls += 1;
        return state.installed ? [current()] : [];
      },
    pluginDetail: async () => current(),
    pluginStats: async () => ({ enabled: true, stats: {} }),
    setPluginAdminToken() {},
    enablePlugin: write("enable"),
    disablePlugin: write("disable"),
    reloadPlugin: write("reload"),
    uninstallPlugin: write("uninstall"),
    installPlugin: async (path) => {
      if (state.fail === "install") throw new Error("install failed");
      state.installed = true;
      state.status = "loaded";
      return { plugin: current() };
    },
    installZipPlugin: async () => {
      if (state.fail === "upload") throw new Error("upload failed");
      state.installed = true;
      state.status = "loaded";
      return { plugin: current() };
    },
  };
  const component = create(rt, {
    api,
    signal: { tick: { value: 0 }, bump() {} },
    onPluginsChanged: (change) => { changes.push(change); },
  });
  const tree = component.setup();
  return {
    rt,
    tree,
    changes,
    state,
    api,
    resolvePlugins: () => resolvePlugins([current()]),
  };
}

function button(tree, label) {
  const node = walk(tree()).find((row) => row.tag === "button" && textOf(row) === label);
  assert.ok(node, `缺少按钮：${label}`);
  return node;
}

async function perform(h, action) {
  await h.rt.hooks.mounted[0]();
  h.changes.length = 0;
  if (action === "install") {
    const input = walk(h.tree()).find((row) => row.props?.placeholder === "/path/to/my-plugin");
    assert.ok(input);
    input.props.onInput({ target: { value: "/tmp/example-plugin" } });
    await button(h.tree, "从路径安装").props.onClick();
    return;
  }
  if (action === "upload") {
    const input = walk(h.tree()).find((row) => row.props?.class === "pf-file-input");
    assert.ok(input);
    input.props.onChange({ target: { files: [{ name: "example-plugin.zip" }], value: "" } });
    await new Promise((resolve) => setImmediate(resolve));
    return;
  }
  if (action === "uninstall") {
    await button(h.tree, "卸载").props.onClick();
    await button(h.tree, "强制卸载").props.onClick();
    return;
  }
  const label = { enable: "启用", disable: "停用", reload: "热重载" }[action];
  await button(h.tree, label).props.onClick();
}

for (const action of ["enable", "disable", "reload", "uninstall", "install", "upload"]) {
  test(`插件市场 ${action} 成功后通知根工作台对账 hook`, async (t) => {
    const h = harness();
    t.after(() => h.rt.hooks.unmounted.forEach((fn) => fn()));
    if (action === "enable") h.state.status = "disabled";
    await perform(h, action);
    assert.deepEqual(h.changes, [{ action, pluginId: PLUGIN_ID }]);
  });
}

test("插件市场写操作失败时不通知根工作台，保持现有 hook 状态", async (t) => {
  for (const action of ["enable", "disable", "reload", "uninstall", "install", "upload"]) {
    const h = harness();
    t.after(() => h.rt.hooks.unmounted.forEach((fn) => fn()));
    if (action === "enable") h.state.status = "disabled";
    h.state.fail = action;
    await perform(h, action);
    assert.deepEqual(h.changes, [], `${action} 失败不能触发 hook reconcile`);
  }
});

test("挂载请求晚于卸载完成时不得再发送 mount 通知", async () => {
  const h = harness({ deferredPlugins: true });
  const mounting = h.rt.hooks.mounted[0]();
  await Promise.resolve();
  h.rt.hooks.unmounted.forEach((fn) => fn());
  assert.deepEqual(h.changes, [{ action: "unmount" }]);

  h.resolvePlugins();
  await mounting;

  assert.deepEqual(h.changes, [{ action: "unmount" }]);
});

test("卸载前发出的写操作晚完成时不得通知或刷新", async () => {
  const h = harness();
  h.state.status = "disabled";
  await h.rt.hooks.mounted[0]();
  h.changes.length = 0;
  const callsBefore = h.state.pluginCalls;
  let finishWrite;
  h.api.enablePlugin = () => new Promise((resolve) => { finishWrite = resolve; });
  const writing = button(h.tree, "启用").props.onClick();
  h.rt.hooks.unmounted.forEach((fn) => fn());

  finishWrite();
  await writing;

  assert.deepEqual(h.changes, [{ action: "unmount" }]);
  assert.equal(h.state.pluginCalls, callsBefore);
});

test("插件市场挂载和卸载都通知根工作台，分别对账与清理全部 hook", async (t) => {
  const h = harness();
  await h.rt.hooks.mounted[0]();
  assert.deepEqual(h.changes, [{ action: "mount" }]);
  h.rt.hooks.unmounted.forEach((fn) => fn());
  assert.deepEqual(h.changes, [
    { action: "mount" },
    { action: "unmount" },
  ]);
});
