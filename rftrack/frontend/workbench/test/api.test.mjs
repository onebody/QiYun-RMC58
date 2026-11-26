/**
 * 调用层单测：对着假 fetch 断言**错误形状**与**URL 形状**。
 *
 * 页面是按 `reason` 分支处理的，所以这里钉的是"每个失败路径都能落成一个可分支的字符串"，
 * 而不是某句自然语言文案。文案会变，`reason` 是契约。
 *
 * URL 那一半同样是指令性的：查询名是后端 `Query(alias=…)` 定下来的，前端写错一个字母不会
 * 报错，只会让筛选静默失效——那种 bug 在页面上长得和"这一档真的没数据"一模一样。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { ApiError, AUDIT_LIMIT, createApi, detectApiBase } from "../api.js";

const response = ({ status = 200, body = null, json = true } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => (json ? body : (() => { throw new Error("not json"); })()),
});

const fakeFetch = (handler) => async (url, init) => handler(url, init);

test("detectApiBase：末端目录名是 workbench 就剥掉它", () => {
  assert.equal(detectApiBase({ pathname: "/workbench/index.html" }), "");
  assert.equal(detectApiBase({ pathname: "/rftrack/workbench/" }), "/rftrack");
  assert.equal(detectApiBase({ pathname: "/workbench/" }), "");
  // 目录没被改名成 workbench 时不猜"应该是根"，把探测结果原样留着（状态栏会显示它）。
  assert.equal(detectApiBase({ pathname: "/some/where/app.html" }), "/some/where");
  assert.equal(detectApiBase({ pathname: "/Workbench/index.html" }), "");
});

test("detectApiBase：?api= 与 override 是显式覆盖位，原样使用", () => {
  assert.equal(detectApiBase({ pathname: "/workbench/index.html", search: "?api=/backend/v1" }), "/backend/v1");
  assert.equal(detectApiBase({ pathname: "/x", override: "/y/" }), "/y");
  // 空值不算覆盖——否则 `?api=` 会把前缀清成根，比不写更难发现。
  assert.equal(detectApiBase({ pathname: "/rftrack/workbench/a", search: "?api=" }), "/rftrack");
});

test("成功路径：GET 带查询串、空值与 undefined 不进查询", async () => {
  const seen = [];
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async (url, init) => { seen.push([url, init.method]); return response({ body: [{ ok: 1 }] }); }),
  });
  const rows = await api.nodes({ site: 3, gateway: undefined });
  assert.deepEqual(rows, [{ ok: 1 }]);
  assert.deepEqual(seen[0], ["/api/nodes?site=3", "GET"]);
});

test("插件注册表清单与插件宿主清单使用不同端点", async () => {
  const seen = [];
  const api = createApi({
    base: "/rftrack",
    fetchImpl: fakeFetch(async (url, init) => {
      seen.push([url, init.method]);
      return response({ body: { instance_role: "site", plugins: [] } });
    }),
  });
  assert.deepEqual(await api.registryPlugins(), { instance_role: "site", plugins: [] });
  assert.deepEqual(seen, [["/rftrack/api/plugins", "GET"]]);
});

test("插件判定读口：场地、时间窗与 limit 原样进入查询", async () => {
  const seen = [];
  const api = createApi({
    base: "/rftrack",
    fetchImpl: fakeFetch(async (url, init) => {
      seen.push([url, init.method]);
      return response({ body: { site_id: 7, findings: [] } });
    }),
  });
  const payload = await api.pluginFindings("com.fpv.interference-overlay", {
    site: 7,
    seconds: 3,
    limit: 20,
  });
  assert.equal(payload.site_id, 7);
  assert.deepEqual(seen, [[
    "/rftrack/api/plugins/com.fpv.interference-overlay/findings?site=7&seconds=3&limit=20",
    "GET",
  ]]);
});

test("S6 的三个读端点：路径与查询名要和后端 routers/{samples,events}.py 对得上", async () => {
  const seen = [];
  const api = createApi({
    base: "/rftrack",
    fetchImpl: fakeFetch(async (url, init) => {
      seen.push([url, init.method]);
      return response({ body: { rows: [] } });
    }),
  });
  // 后端的窗口上界用 alias：Python 侧叫 `start`/`end`，线上传的是 `from`/`to`。
  // 前端跟着线上写，写错一个字母就是" filters 静默失效、拉回一整张表"。
  await api.samplesSummary({ site: 1, node: 30, slot: 0, from: "2026-10-29T04:00:00Z", to: undefined, bucket: 1, limit: 150 });
  assert.deepEqual(seen[0], [
    "/rftrack/api/samples/summary?site=1&node=30&slot=0&from=2026-10-29T04%3A00%3A00Z&bucket=1&limit=150",
    "GET",
  ]);
  assert.ok(seen[0][0].includes("slot=0"), "第 0 档是档位，不是「没给」——被当成空就等于查了全部档");

  await api.eventsFeed({ site: 2, node: 30, kind: "signal_lost", from: "2026-10-29T04:00:00Z", limit: 50 });
  assert.deepEqual(seen[1], [
    "/rftrack/api/events?site=2&node=30&kind=signal_lost&from=2026-10-29T04%3A00%3A00Z&limit=50",
    "GET",
  ]);

  // 主键读不带 site：那是"跨场地扫表"的写法，后端会把带 site 的读当成场地校验。
  await api.eventDetail(41);
  assert.deepEqual(seen[2], ["/rftrack/api/events/41", "GET"]);
  await api.eventDetail(41, 2);
  assert.deepEqual(seen[3], ["/rftrack/api/events/41?site=2", "GET"]);
});

test("读端点的空值查询参数不进 URL，也不许回落到别人的默认值", async () => {
  const seen = [];
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async (url) => {
      seen.push(url);
      return response({ body: { rows: [] } });
    }),
  });
  await api.samplesSummary({ site: 1, node: null, slot: undefined, from: "" });
  assert.deepEqual(seen, ["/api/samples/summary?site=1"]);
  await api.eventsFeed({ site: 1 });
  assert.deepEqual(seen[1], "/api/events?site=1");
});

test("写请求带 JSON 体，204 回 null 而不是解析空响应", async () => {
  let captured = null;
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async (url, init) => {
      captured = { url, init };
      return response({ status: 204, body: null });
    }),
  });
  assert.equal(await api.deleteLayout(7), null);
  assert.equal(captured.init.method, "DELETE");
  assert.equal(captured.url, "/api/layouts/7");

  await api.putGlobalSettings({ version: 2 });
  assert.equal(captured.init.headers["Content-Type"], "application/json");
  assert.equal(captured.init.body, JSON.stringify({ version: 2 }));
});

test("nodeCommand：URL/体形状对得上后端，板子 ERR 是 200 带 ok:false 而不是抛错", async () => {
  let captured = null;
  const api = createApi({
    base: "/rftrack",
    fetchImpl: fakeFetch(async (url, init) => {
      captured = { url, init };
      // 板子拒绝：后端 services/node_control.py 的 `_result` 回 200 + ok:false + 原词。
      return response({ status: 200, body: { node_id: 30, ok: false, reply: "ERR gain_range", command: "GAIN 999" } });
    }),
  });
  const out = await api.nodeCommand(30, "GAIN 999");
  assert.equal(captured.url, "/rftrack/api/nodes/30/command");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.headers["Content-Type"], "application/json");
  assert.equal(captured.init.body, JSON.stringify({ command: "GAIN 999" }), "命令原样进体，调用层不裁剪不改大小写");
  // 关键契约：ERR 不抛——页面要把板子的原话画出来，当成"请求失败"就丢了原词。
  assert.equal(out.ok, false);
  assert.equal(out.reply, "ERR gain_range");
});

test("nodeCommand：后端拒绝（409 control_disabled）才抛 ApiError，reason 可分支", async () => {
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async () => response({ status: 409, body: { detail: { reason: "control_disabled", detail: "命令通路没开" } } })),
  });
  await assert.rejects(() => api.nodeCommand(30, "SCAN START"), (err) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 409);
    assert.equal(err.reason, "control_disabled");
    return true;
  });
});

test("建库三步与探测：路径与方法要和后端 routers/{sites,relays,gateways}.py 对得上", async () => {
  const seen = [];
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async (url, init) => {
      seen.push([url, init.method, init.body]);
      return response({ status: 201, body: { ok: 1 } });
    }),
  });
  await api.createSite({ name: "A 号赛段", slug: "site-a" });
  await api.createRelay({ site_id: 1, name: "起点" });
  await api.createGateway({ relay_id: 10, name: "桥 A", base_url: "http://192.168.99.50:8080" });
  await api.probeGateway(20);
  assert.deepEqual(seen, [
    ["/api/sites", "POST", JSON.stringify({ name: "A 号赛段", slug: "site-a" })],
    ["/api/relays", "POST", JSON.stringify({ site_id: 1, name: "起点" })],
    ["/api/gateways", "POST", JSON.stringify({ relay_id: 10, name: "桥 A", base_url: "http://192.168.99.50:8080" })],
    ["/api/gateways/20/probe", "POST", JSON.stringify({})],
  ]);
});

test("约定形状：{detail:{reason}} 原样成为 ApiError.reason", async () => {
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async () => response({ status: 409, body: { detail: { reason: "plugin_immutable", detail: "x" } } })),
  });
  await assert.rejects(api.activateLayout(1), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 409);
    assert.equal(error.reason, "plugin_immutable");
    assert.equal(error.path, "/api/layouts/1/activate");
    assert.equal(error.method, "POST");
    return true;
  });
});

test("FastAPI 校验数组收成一个口径：request_invalid + 逐字段", async () => {
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async () => response({
      status: 422,
      body: { detail: [{ loc: ["body", "settings", "refresh_ms"], type: "greater_than", msg: "Input should be greater than 0" }] },
    })),
  });
  await assert.rejects(api.putGlobalSettings({ version: 0, settings: {} }), (error) => {
    assert.equal(error.reason, "request_invalid");
    assert.deepEqual(error.fields, [{ field: "settings.refresh_ms", type: "greater_than", message: "Input should be greater than 0" }]);
    return true;
  });
});

test("认不出来的响应不编 reason：unexpected_response 带着原 bodies", async () => {
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async () => response({ status: 500, body: "Internal Server Error", json: false })),
  });
  await assert.rejects(api.health(), (error) => {
    assert.equal(error.reason, "unexpected_response");
    assert.deepEqual(error.detail, { body: null });
    return true;
  });
});

test("网络层失败：status 0 + network_unreachable，页面还能说清是谁没答话", async () => {
  const api = createApi({
    base: "",
    fetchImpl: async () => { throw new TypeError("Failed to fetch"); },
  });
  await assert.rejects(api.health(), (error) => {
    assert.equal(error.status, 0);
    assert.equal(error.reason, "network_unreachable");
    assert.match(error.detail.cause, /Failed to fetch/);
    return true;
  });
  assert.deepEqual(api.audit().calls.at(-1), { method: "GET", path: "/api/health", status: 0 });
});

test("调用账是有界的：满了丢最旧并计数（这条判据靠它，不是靠人盯网络面板）", async () => {
  const api = createApi({
    base: "",
    auditLimit: 3,
    fetchImpl: fakeFetch(async () => response({ body: [] })),
  });
  for (let i = 0; i < 5; i += 1) await api.sites();
  const { calls, dropped } = api.audit();
  assert.equal(calls.length, 3);
  assert.equal(dropped, 2);
  assert.equal(AUDIT_LIMIT, 200);
});

test("ZIP 安装：multipart 与 force 查询形状正确，成功也进入调用账", async () => {
  let captured = null;
  const api = createApi({
    base: "/rftrack",
    fetchImpl: fakeFetch(async (url, init) => {
      captured = { url, init };
      return response({ status: 201, body: { plugin: { plugin_id: "com.example.test" } } });
    }),
  });
  const file = new File(["zip"], "test.zip", { type: "application/zip" });
  assert.equal((await api.installZipPlugin(file, { force: true })).plugin.plugin_id, "com.example.test");
  assert.equal(captured.url, "/rftrack/api/v1/ext/plugins/install?force=true");
  assert.equal(captured.init.method, "POST");
  assert.ok(captured.init.body instanceof FormData);
  assert.equal(captured.init.body.get("file"), file);
  assert.equal(captured.init.body.get("force"), "true");
  assert.deepEqual(api.audit().calls.at(-1), { method: "POST", path: "/api/v1/ext/plugins/install", status: 201 });
});

test("ZIP 安装：网络失败也进入调用账，reason 保持 network_unreachable", async () => {
  const api = createApi({
    base: "",
    fetchImpl: async () => { throw new TypeError("Failed to fetch"); },
  });
  await assert.rejects(() => api.installZipPlugin(new File(["zip"], "test.zip")), (error) => {
    assert.equal(error.reason, "network_unreachable");
    assert.equal(error.status, 0);
    return true;
  });
  assert.deepEqual(api.audit().calls.at(-1), { method: "POST", path: "/api/v1/ext/plugins/install", status: 0 });
});

test("插件管理 token：只附加到 ext 插件写请求，可清除且不进入调用账", async () => {
  const seen = [];
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async (url, init) => {
      seen.push({ url, init });
      return response({ status: 200, body: { ok: true } });
    }),
  });
  api.setPluginAdminToken("  fixture-admin-token  ");
  await api.plugins();
  await api.putGlobalSettings({ version: 1 });
  await api.installPlugin("/data/plugins/fixture");
  await api.enablePlugin("com.example.fixture");
  await api.disablePlugin("com.example.fixture");
  await api.reloadPlugin("com.example.fixture");
  await api.uninstallPlugin("com.example.fixture");

  assert.equal(seen[0].init.headers.Authorization, undefined);
  assert.equal(seen[1].init.headers.Authorization, undefined);
  for (const request of seen.slice(2)) {
    assert.equal(request.init.headers.Authorization, "Bearer fixture-admin-token");
  }
  assert.equal(JSON.stringify(api.audit()).includes("fixture-admin-token"), false);

  api.setPluginAdminToken("");
  await api.enablePlugin("com.example.fixture");
  assert.equal(seen.at(-1).init.headers.Authorization, undefined);
});

test("ZIP 安装：自定义 multipart 请求也携带插件管理 token", async () => {
  let headers = null;
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async (_url, init) => {
      headers = init.headers;
      return response({ status: 201, body: { ok: true } });
    }),
  });
  api.setPluginAdminToken("fixture-zip-token");
  await api.installZipPlugin(new File(["zip"], "fixture.zip"));
  assert.equal(headers.Authorization, "Bearer fixture-zip-token");
  assert.equal(headers["Content-Type"], undefined, "浏览器必须自行生成 multipart boundary");
});

test("touched()：断言「切场地没碰写端点」用的就是它", async () => {
  const api = createApi({
    base: "",
    fetchImpl: fakeFetch(async () => response({ body: [] })),
  });
  await api.relays(1);
  await api.gateways(1);
  await api.nodes({ site: 1 });
  assert.equal(api.touched("/api/layouts", "POST"), false);
  assert.equal(api.touched("/api/settings/global", "PUT"), false);
  assert.equal(api.touched("/api/relays", "GET"), true);
});
