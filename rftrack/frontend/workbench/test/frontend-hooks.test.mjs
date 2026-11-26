import assert from "node:assert/strict";
import test from "node:test";

import { createFrontendHooks } from "../frontend-hooks.js";

const PLUGIN_ID = "com.example.hooks";
const HOOK_NAME = "overlay";

function harness({ status = "enabled", enabled = status === "enabled", version = "1.0.0", envelope = false } = {}) {
  const events = [];
  const warnings = [];
  const imports = [];
  const fetches = [];
  const details = [];
  const state = { installed: true, enabled, status, version, listError: null };
  const hookDeps = { api: { name: "api" }, store: { name: "store" } };
  let installCount = 0;
  let cleanupCount = 0;
  const api = {
    base: "/rftrack",
    registryPlugins: async () => {
      if (state.listError) throw state.listError;
      const rows = state.installed ? [{ plugin_id: PLUGIN_ID, enabled: state.enabled, status: state.status }] : [];
      return envelope ? { instance_role: "site", plugins: rows } : rows;
    },
    pluginDetail: async (pluginId) => {
      details.push(pluginId);
      return {
        plugin_id: pluginId,
        plugin_dir: "/plugins/example",
        manifest: { version: state.version, frontend_hooks: [HOOK_NAME] },
      };
    },
  };
  const coordinator = createFrontendHooks({
    api,
    deps: hookDeps,
    fetchImpl: async (url) => {
      fetches.push(url);
      return { ok: true, url };
    },
    importHook: async (url) => {
      imports.push(url);
      const count = ++installCount;
      return {
        install(receivedDeps) {
          assert.equal(receivedDeps, hookDeps);
          events.push(`install:${count}`);
          return () => {
            cleanupCount += 1;
            events.push(`cleanup:${count}`);
          };
        },
      };
    },
    warn: (message) => warnings.push(message),
    log() {},
  });
  return { coordinator, events, warnings, imports, fetches, details, state, hookDeps, counts: () => ({ installCount, cleanupCount }) };
}

test("接受后端真实的 {plugins: [...]} 清单外壳", async () => {
  const h = harness({ enabled: true, status: "running", envelope: true });
  await h.coordinator.refresh();
  assert.deepEqual(h.events, ["install:1"]);
  assert.deepEqual(h.counts(), { installCount: 1, cleanupCount: 0 });
});

test("status=loaded 的插件不安装前端 hook", async () => {
  const h = harness({ status: "loaded" });
  await h.coordinator.refresh();
  assert.deepEqual(h.counts(), { installCount: 0, cleanupCount: 0 });
  assert.deepEqual(h.details, []);
  assert.deepEqual(h.fetches, []);
  assert.deepEqual(h.imports, []);
});

test("登记已启用且运行态为 running 时仍安装前端 hook", async () => {
  const h = harness({ enabled: true, status: "running" });
  await h.coordinator.refresh();
  assert.deepEqual(h.events, ["install:1"]);
  assert.deepEqual(h.counts(), { installCount: 1, cleanupCount: 0 });
});

test("登记未启用时，即使运行态字段叫 enabled 也不安装 hook", async () => {
  const h = harness({ enabled: false, status: "enabled" });
  await h.coordinator.refresh();
  assert.deepEqual(h.counts(), { installCount: 0, cleanupCount: 0 });
  assert.deepEqual(h.details, []);
});

test("status=enabled 的插件安装 hook，并把真实 deps 传给 install", async () => {
  const h = harness();
  await h.coordinator.refresh();
  assert.deepEqual(h.events, ["install:1"]);
  assert.deepEqual(h.counts(), { installCount: 1, cleanupCount: 0 });
  assert.equal(h.imports[0], "/rftrack/api/v1/ext/plugins/com.example.hooks/panel/hooks/overlay.js?v=1.0.0&g=0");
});

test("调用模块 install 时保留原导出函数的 this 绑定", async () => {
  const api = {
    base: "",
    registryPlugins: async () => [{ plugin_id: PLUGIN_ID, enabled: true, status: "enabled" }],
    pluginDetail: async () => ({ manifest: { version: "1", frontend_hooks: [HOOK_NAME] } }),
  };
  const mod = {
    install() {
      assert.equal(this, mod, "必须按模块导出的 receiver 调用 install");
      return () => {};
    },
  };
  const coordinator = createFrontendHooks({
    api,
    deps: {},
    fetchImpl: async () => ({ ok: true }),
    importHook: async () => mod,
    warn(message) { assert.fail(message); },
    log() {},
  });
  await coordinator.refresh();
  await coordinator.dispose();
});

test("停用成功后先清理已安装 hook，再按新状态对账", async () => {
  const h = harness();
  await h.coordinator.refresh();
  h.state.enabled = false;
  h.state.status = "disabled";
  await h.coordinator.changed({ action: "disable", pluginId: PLUGIN_ID });
  assert.deepEqual(h.events, ["install:1", "cleanup:1"]);
  assert.deepEqual(h.counts(), { installCount: 1, cleanupCount: 1 });
});

test("停用成功但随后列表拉取失败时，仍清理该插件已安装 hook", async () => {
  const h = harness();
  await h.coordinator.refresh();
  h.state.enabled = false;
  h.state.status = "disabled";
  h.state.listError = new Error("offline");
  await h.coordinator.changed({ action: "disable", pluginId: PLUGIN_ID });
  assert.deepEqual(h.events, ["install:1", "cleanup:1"]);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /offline/);
});

test("热重载先 cleanup 再 install，并用受控代次生成新模块 URL", async () => {
  const h = harness();
  await h.coordinator.refresh();
  const firstUrl = h.imports[0];
  await h.coordinator.changed({ action: "reload", pluginId: PLUGIN_ID });
  assert.deepEqual(h.events, ["install:1", "cleanup:1", "install:2"]);
  assert.equal(h.imports.length, 2);
  assert.notEqual(h.imports[1], firstUrl);
  assert.match(h.imports[1], /[?&]g=1$/);
});

test("卸载成功后清理 hook，列表重新出现前不重装", async () => {
  const h = harness();
  await h.coordinator.refresh();
  h.state.installed = false;
  await h.coordinator.changed({ action: "uninstall", pluginId: PLUGIN_ID });
  assert.deepEqual(h.events, ["install:1", "cleanup:1"]);
  assert.deepEqual(h.counts(), { installCount: 1, cleanupCount: 1 });
});

test("插件从列表消失时清理其全部 hook", async () => {
  const h = harness();
  await h.coordinator.refresh();
  h.state.installed = false;
  await h.coordinator.refresh();
  assert.deepEqual(h.events, ["install:1", "cleanup:1"]);
});

test("重复 refresh 幂等，不重复 fetch、import 或 install", async () => {
  const h = harness();
  await Promise.all([h.coordinator.refresh(), h.coordinator.refresh()]);
  await h.coordinator.refresh();
  assert.deepEqual(h.events, ["install:1"]);
  assert.deepEqual(h.counts(), { installCount: 1, cleanupCount: 0 });
  assert.equal(h.fetches.length, 1);
  assert.equal(h.imports.length, 1);
});

test("同一插件的多个 hook 按 hookName 分别安装和清理", async () => {
  const events = [];
  let hookNames = ["first", "second"];
  const api = {
    base: "",
    registryPlugins: async () => [{ plugin_id: PLUGIN_ID, enabled: true, status: "enabled" }],
    pluginDetail: async () => ({ manifest: { version: "1", frontend_hooks: hookNames } }),
  };
  const coordinator = createFrontendHooks({
    api,
    deps: {},
    fetchImpl: async () => ({ ok: true }),
    importHook: async (url) => {
      const hookName = new URL(url, "http://test").pathname.split("/").at(-1).replace(/\.js$/, "");
      return {
        install() {
          events.push(`install:${hookName}`);
          return () => events.push(`cleanup:${hookName}`);
        },
      };
    },
    warn(message) { assert.fail(message); },
    log() {},
  });
  await coordinator.refresh();
  hookNames = ["second"];
  await coordinator.refresh();
  hookNames = [];
  await coordinator.refresh();
  assert.deepEqual(events, [
    "install:first",
    "install:second",
    "cleanup:first",
    "cleanup:second",
  ]);
});

test("cleanup 自身抛错只记录 warn，不阻止其他 hook 清理", async () => {
  const warnings = [];
  const cleaned = [];
  const modules = new Map([
    ["a", { install: () => () => { cleaned.push("a"); throw new Error("cleanup a failed"); } }],
    ["b", { install: () => () => { cleaned.push("b"); } }],
  ]);
  const api = {
    base: "",
    registryPlugins: async () => [
      { plugin_id: "a", enabled: true, status: "enabled" },
      { plugin_id: "b", enabled: true, status: "enabled" },
    ],
    pluginDetail: async (pluginId) => ({ manifest: { version: "1", frontend_hooks: ["main"] } }),
  };
  const coordinator = createFrontendHooks({
    api,
    deps: {},
    fetchImpl: async () => ({ ok: true }),
    importHook: async (url) => modules.get(new URL(url, "http://test").pathname.split("/")[5]),
    warn: (message) => warnings.push(message),
    log() {},
  });
  await coordinator.refresh();
  api.registryPlugins = async () => [];
  await coordinator.refresh();
  assert.deepEqual(cleaned.sort(), ["a", "b"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /a.*main.*cleanup a failed/);
});

test("缓存键只使用 manifest version 与状态代次，版本变化也会重装", async () => {
  const h = harness();
  await h.coordinator.refresh();
  await h.coordinator.refresh();
  assert.equal(h.imports.length, 1, "相同版本与代次必须复用同一 URL");
  h.state.version = "2.0.0";
  await h.coordinator.refresh();
  assert.deepEqual(h.events, ["install:1", "cleanup:1", "install:2"]);
  assert.match(h.imports[1], /[?&]v=2\.0\.0&g=0$/);
  await h.coordinator.changed({ action: "reload", pluginId: PLUGIN_ID });
  assert.match(h.imports[2], /[?&]v=2\.0\.0&g=1$/);
});

test("真实 ESM 模块在普通 refresh 复用实例，状态代次变化才求值新实例", async () => {
  const globalEvents = "__frontendHooksNativeModuleEvents";
  const events = (globalThis[globalEvents] ||= []);
  const source = `
    const events = globalThis.${globalEvents};
    const revision = import.meta.url.split("#")[1];
    events.push("module:" + revision);
    export function install(deps) {
      events.push("install:" + revision);
      return () => events.push("cleanup:" + revision);
    }
  `;
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  let enabled = true;
  const api = {
    base: "",
    registryPlugins: async () => enabled ? [{ plugin_id: PLUGIN_ID, enabled: true, status: "enabled" }] : [],
    pluginDetail: async () => ({ manifest: { version: "1.0.0", frontend_hooks: [HOOK_NAME] } }),
  };
  const coordinator = createFrontendHooks({
    api,
    deps: {},
    fetchImpl: async () => ({ ok: true }),
    importHook: async (logicalUrl) => {
      const revision = new URL(logicalUrl, "http://test").search.slice(1);
      return import(`${moduleUrl}#${revision}`);
    },
    warn(message) { assert.fail(message); },
    log() {},
  });
  try {
    await coordinator.refresh();
    await coordinator.refresh();
    assert.deepEqual(events, [
      "module:v=1.0.0&g=0",
      "install:v=1.0.0&g=0",
    ]);
    await coordinator.changed({ action: "reload", pluginId: PLUGIN_ID });
    assert.deepEqual(events, [
      "module:v=1.0.0&g=0",
      "install:v=1.0.0&g=0",
      "cleanup:v=1.0.0&g=0",
      "module:v=1.0.0&g=1",
      "install:v=1.0.0&g=1",
    ]);
    enabled = false;
    await coordinator.refresh();
    assert.equal(events.at(-1), "cleanup:v=1.0.0&g=1");
    await coordinator.dispose();
  } finally {
    delete globalThis[globalEvents];
  }
});

test("列表拉取失败不改变已安装 hook", async () => {
  const h = harness();
  await h.coordinator.refresh();
  h.state.listError = new Error("offline");
  await h.coordinator.refresh();
  assert.deepEqual(h.events, ["install:1"]);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /offline/);
});

test("boot 对账中快速卸载再挂载市场时，cleanup 后的重新对账排在最后", async () => {
  let releaseList;
  const listGate = new Promise((resolve) => { releaseList = resolve; });
  let firstList = true;
  const api = {
    base: "/rftrack",
    registryPlugins: async () => {
      if (!firstList) return [{ plugin_id: PLUGIN_ID, enabled: true, status: "enabled" }];
      firstList = false;
      await listGate;
      return [{ plugin_id: PLUGIN_ID, enabled: true, status: "enabled" }];
    },
    pluginDetail: async () => ({ manifest: { version: "1", frontend_hooks: [HOOK_NAME] } }),
  };
  const events = [];
  let installs = 0;
  const coordinator = createFrontendHooks({
    api,
    deps: {},
    fetchImpl: async () => ({ ok: true }),
    importHook: async () => ({
      install() {
        const id = ++installs;
        events.push(`install:${id}`);
        return () => events.push(`cleanup:${id}`);
      },
    }),
    warn(message) { throw new Error(message); },
    log() {},
  });
  const boot = coordinator.refresh();
  const unmount = coordinator.changed({ action: "unmount" });
  const mount = coordinator.changed({ action: "mount" });
  releaseList();
  await Promise.all([boot, unmount, mount]);
  assert.deepEqual(events, ["install:1", "cleanup:1", "install:2"]);
});

test("市场卸载动作清理全部 hook，根 dispose 可重复调用", async () => {
  const h = harness();
  await h.coordinator.refresh();
  await h.coordinator.changed({ action: "unmount" });
  await h.coordinator.changed({ action: "unmount" });
  assert.deepEqual(h.events, ["install:1", "cleanup:1"]);
  await h.coordinator.dispose();
  await h.coordinator.dispose();
  h.state.status = "enabled";
  await h.coordinator.refresh();
  assert.deepEqual(h.events, ["install:1", "cleanup:1"]);
});
