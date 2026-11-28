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

test("节点内核：命令扩展体、状态路径与租约路径", async () => {
  const seen = [];
  const api = createApi({
    base: "/rftrack",
    fetchImpl: fakeFetch(async (url, init) => {
      seen.push([url, init.method, init.body]);
      return response({ body: { id: "lease-1" } });
    }),
  });
  await api.nodeCommand(1, "STATUS?", { write: true, lease_id: "l", site: 2 });
  assert.deepEqual(seen[0], [
    "/rftrack/api/nodes/1/command",
    "POST",
    JSON.stringify({ command: "STATUS?", write: true, lease_id: "l", site: 2 }),
  ]);
  await api.nodeKernel(1, 2);
  assert.deepEqual(seen[1], ["/rftrack/api/nodes/1/kernel?site=2", "GET", undefined]);
  const payload = { mode: "timer", owner: "a", ttl_s: 30, write_access: true };
  await api.acquireNodeLease(1, 2, payload);
  assert.deepEqual(seen[2], ["/rftrack/api/nodes/1/kernel/lease?site=2", "POST", JSON.stringify(payload)]);
  await api.releaseNodeLease(1, 2, "l/1");
  assert.deepEqual(seen[3], ["/rftrack/api/nodes/1/kernel/lease/l%2F1?site=2", "DELETE", undefined]);
});

test("「连接节点」三个调用：路径、方法、`ep` 编码，与 409 的 reason 原样透传", async () => {
  const seen = [];
  let reply = response({ body: { links: [] } });
  const api = createApi({
    base: "/rftrack",
    fetchImpl: fakeFetch(async (url, init) => {
      seen.push([url, init.method, init.body, init.headers]);
      return reply;
    }),
  });

  await api.gatewayLinks(4);
  assert.deepEqual(seen[0], ["/rftrack/api/gateways/4/links", "GET", undefined, {}]);

  // 端点号里有 `:` 与 `/`：POST 走 JSON body（原样），DELETE 走查询串（必须编码）。
  // 编码错一个字符，后端 `endpoint_not_found`，页面上长得和"这块板真拔走了"一模一样。
  await api.connectLink(4, "serial:/dev/widscan58-1");
  assert.equal(seen[1][0], "/rftrack/api/gateways/4/links");
  assert.equal(seen[1][1], "POST");
  assert.deepEqual(JSON.parse(seen[1][2]), { ep: "serial:/dev/widscan58-1", allow_stops_rh: false });

  // 默认 `allow_stops_rh: false` 是 R21 的前端那一半：写成 true 就等于把确认框做成摆设。
  await api.connectLink(4, "uart:/dev/ttyAMA0", true);
  assert.deepEqual(JSON.parse(seen[2][2]), { ep: "uart:/dev/ttyAMA0", allow_stops_rh: true });

  await api.disconnectLink(4, "serial:/dev/widscan58-1");
  assert.equal(seen[3][0], "/rftrack/api/gateways/4/links?ep=serial%3A%2Fdev%2Fwidscan58-1");
  assert.equal(seen[3][1], "DELETE");
  assert.equal(seen[3][2], undefined, "DELETE 不带请求体：后端从 Query 取 ep");
  assert.deepEqual(seen[3][3], {}, "没有 body 就不该带 Content-Type");

  reply = response({
    status: 409,
    body: { detail: { reason: "stops_rh_unconfirmed", medium: "uart-pl011", ep: "uart:/dev/ttyAMA0" } },
  });
  const error = await api.connectLink(4, "uart:/dev/ttyAMA0").then(() => null, (cause) => cause);
  assert.ok(error instanceof ApiError);
  assert.equal(error.status, 409);
  assert.equal(error.reason, "stops_rh_unconfirmed");
  assert.equal(error.detail.medium, "uart-pl011", "向导要按介质说清会停掉什么，不能只说「不行」");
  assert.equal(api.touched("/api/gateways/4/links", "DELETE"), true);
});
