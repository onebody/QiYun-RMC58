import assert from "node:assert/strict";
import test from "node:test";

import { create } from "../components/plugin-market.js";
import { clickNode, fakeRt, textOf, walk } from "./support/vue-fixture.mjs";

const entry = {
  plugin_id: "com.example.rule",
  status: "enabled",
  manifest: { id: "com.example.rule", version: "1.0.0", caps: ["rule"] },
  files: [],
  stats: {},
};

function harness() {
  const rt = fakeRt();
  const tokens = [];
  const api = {
    base: "",
    plugins: async () => [entry],
    pluginDetail: async () => entry,
    pluginStats: async () => ({ enabled: true, stats: {} }),
    setPluginAdminToken: (token) => tokens.push(token),
  };
  const component = create(rt, { api, signal: { tick: { value: 0 }, bump() {} } });
  const tree = component.setup();
  return { rt, tree, tokens };
}

test("插件管理 token 仅存于页面内存，可清除且组件卸载时清空", () => {
  const { rt, tree, tokens } = harness();
  let input = walk(tree()).find((row) => row.props?.type === "password");
  assert.ok(input, "需要可直接填写管理 token 的密码框");
  assert.equal(input.props.autocomplete, "off");
  input.props.onInput({ target: { value: "fixture-ui-token" } });
  input = walk(tree()).find((row) => row.props?.type === "password");
  assert.equal(input.props.value, "fixture-ui-token");
  assert.deepEqual(tokens, ["fixture-ui-token"]);

  clickNode(tree(), (row) => row.tag === "button" && textOf(row) === "清除 token");
  assert.deepEqual(tokens, ["fixture-ui-token", ""]);
  assert.equal(walk(tree()).find((row) => row.props?.type === "password").props.value, "");

  rt.hooks.unmounted.forEach((fn) => fn());
  assert.equal(tokens.at(-1), "", "关闭插件市场后不能继续保留管理凭据");
});

test("插件市场卸载时清掉详情轮询、卸载确认和 toast 定时器", async () => {
  const original = { setInterval, clearInterval, setTimeout, clearTimeout };
  const pending = new Map();
  let nextId = 0;
  const schedule = (store) => (fn, ms) => {
    const id = ++nextId;
    store.set(id, { fn, ms });
    return id;
  };
  const cancel = (store) => (id) => store.delete(id);
  globalThis.setInterval = schedule(pending);
  globalThis.clearInterval = cancel(pending);
  globalThis.setTimeout = schedule(pending);
  globalThis.clearTimeout = cancel(pending);
  try {
    const { rt, tree } = harness();
    await rt.hooks.mounted[0]();
    let node = tree();
    clickNode(node, (row) => textOf(row) === "详情");
    await new Promise((resolve) => setImmediate(resolve));
    node = tree();
    clickNode(node, (row) => textOf(row) === "卸载");
    node = tree();
    const input = walk(node).find((row) => row.props?.class === "pf-file-input");
    assert.ok(input);
    input.props.onChange({ target: { files: [{ name: "not-a-plugin.txt" }], value: "x" } });
    assert.equal(pending.size, 3, "应同时存在详情轮询、确认超时和 toast 超时");
    assert.deepEqual([...pending.values()].map((row) => row.ms).sort((a, b) => a - b), [3000, 4500, 8000]);

    rt.hooks.unmounted.forEach((fn) => fn());
    assert.equal(pending.size, 0, "组件销毁后不允许留下任何定时器");
  } finally {
    globalThis.setInterval = original.setInterval;
    globalThis.clearInterval = original.clearInterval;
    globalThis.setTimeout = original.setTimeout;
    globalThis.clearTimeout = original.clearTimeout;
  }
});
