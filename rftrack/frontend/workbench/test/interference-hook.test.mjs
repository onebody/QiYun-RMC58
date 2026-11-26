import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createLive } from "../live.js";

const HOOK_URL = new URL(
  "../../../../widscan_plugins/com.fpv.interference-overlay/hooks/interference-detector.js",
  import.meta.url,
).href;
const CHART_URL = "fpv-test:interference-chart";
const CHART_ESM_URL = "fpv-test:interference-chart-esm";
let chartUrl = CHART_URL;
let importCase = 0;

const moduleHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith("/workbench/chart.js")) {
      return { url: chartUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === CHART_URL) {
      return {
        format: "commonjs",
        source: "exports.draw = (...args) => globalThis.__interferenceChartDraw(...args);",
        shortCircuit: true,
      };
    }
    if (url === CHART_ESM_URL) {
      return {
        format: "module",
        source: "export const PAD = { top: 10 }; export function draw(...args) { return globalThis.__interferenceChartDraw(...args); }",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const chart = (await import(CHART_URL)).default;
const originalChartDraw = chart.draw;

class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.style = {};
    this.className = "";
    this.textContent = "";
    this.title = "";
    this.parent = null;
  }

  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }

  querySelector(selector) {
    if (selector === ".fpv-interf-marker") {
      return this.children.find((child) => child.className === "fpv-interf-marker") || null;
    }
    return null;
  }

  set innerHTML(_value) {
    throw new Error("interference hook must not assign innerHTML");
  }
}

function harness({ chartMode = "commonjs", findings = [backendFinding()], deferredFindings = false } = {}) {
  const previous = {
    chartUrl,
    document: globalThis.document,
    window: globalThis.window,
    location: globalThis.location,
    MutationObserver: globalThis.MutationObserver,
    CustomEvent: globalThis.CustomEvent,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    chartDraw: globalThis.__interferenceChartDraw,
  };
  chartUrl = chartMode === "esm" ? CHART_ESM_URL : CHART_URL;
  const timers = new Map();
  const findingCalls = [];
  let resolveFindings;
  let failFindings = false;
  let responseSiteId = 7;
  const observers = [];
  const events = [];
  const createdStyles = [];
  const visibleStyles = () => createdStyles.filter((style) => style.parent);
  const createdSpans = [];
  const visibleMarkers = () => createdSpans.filter((marker) => marker.className === "fpv-interf-marker" && marker.parent);
  const cells = Array.from({ length: 6 }, (_, slot) => {
    const cell = new Element("td");
    cell.dataset = { slot: String(slot) };
    cell.style.position = "";
    return cell;
  });
  let nextTimer = 0;
  const body = new Element("body");
  const head = new Element("head");
  const document = {
    body,
    head,
    querySelector: (selector) => (selector === "base" ? { href: "https://example.test/" } : null),
    getElementById: (id) => visibleStyles().find((style) => style.id === id) || null,
    createElement: (tag) => {
      const element = new Element(tag);
      if (tag === "style") createdStyles.push(element);
      if (tag === "span") createdSpans.push(element);
      return element;
    },
    querySelectorAll: (selector) => {
      if (selector === ".fpv-interf-marker") return visibleMarkers();
      const match = /^\[data-slot="(\d+)"\], \[data-channel="(\d+)"\]$/.exec(selector);
      if (!match) return [];
      const slot = Number(match[1] ?? match[2]);
      return cells.filter((cell) => Number(cell.dataset.slot) === slot);
    },
  };
  class MutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      observers.push(this);
    }

    observe(target, options) {
      this.target = target;
      this.options = options;
    }

    disconnect() {
      this.disconnected = true;
    }
  }
  class CustomEvent {
    constructor(type, options) {
      this.type = type;
      this.detail = options?.detail;
    }
  }
  const drawCalls = [];
  globalThis.document = document;
  globalThis.window = { dispatchEvent: (event) => events.push(event) };
  globalThis.location = { href: "https://example.test/workbench/" };
  globalThis.MutationObserver = MutationObserver;
  globalThis.CustomEvent = CustomEvent;
  globalThis.setInterval = (callback, ms) => {
    const id = ++nextTimer;
    timers.set(id, { callback, ms });
    return id;
  };
  globalThis.clearInterval = (id) => timers.delete(id);
  globalThis.__interferenceChartDraw = (...args) => drawCalls.push(args);

  const live = createLive();
  live.state.siteId = 7;
  const row = (nodeId, hot) => {
    const values = [-90, -90, hot, -35, -90, -90];
    return {
      node_id: nodeId,
      site_id: 7,
      channels: new Map(values.map((rssi, id) => [id, { id, rssi }])),
    };
  };
  live.state.nodes.set(11, row(11, -90));
  live.state.nodes.set(12, row(12, -30));

  const api = {
    pluginFindings(pluginId, params) {
      findingCalls.push({ pluginId, params });
      if (failFindings) return Promise.reject(new Error("findings unavailable"));
      if (deferredFindings) {
        return new Promise((resolve) => { resolveFindings = resolve; });
      }
      return Promise.resolve({ site_id: responseSiteId, findings: findings || [] });
    },
  };

  return {
    previous,
    timers,
    findingCalls,
    resolveFindings: (payload) => resolveFindings(payload),
    setFindingsFailure: (value) => { failFindings = value; },
    setResponseSiteId: (value) => { responseSiteId = value; },
    observers,
    events,
    styles: visibleStyles,
    markers: visibleMarkers,
    cells,
    body,
    document,
    drawCalls,
    live,
    deps: { live, registry: {}, api, store: {} },
    restore() {
      chartUrl = previous.chartUrl;
      for (const [name, value] of Object.entries(previous)) {
        if (name !== "chartUrl") globalThis[name] = value;
      }
    },
  };
}

async function freshHook() {
  importCase += 1;
  return import(`${HOOK_URL}?case=${importCase}`);
}

function context() {
  const rects = [];
  return {
    rects,
    ctx: {
      canvas: { height: 180 },
      save() {},
      restore() {},
      setLineDash() {},
      fillRect: (...args) => rects.push(args),
      strokeRect() {},
      fillText() {},
    },
  };
}

const backendFinding = (overrides = {}) => ({
  finding_id: 1,
  site_id: 7,
  gateway_id: 3,
  node_id: 11,
  plugin_id: "com.fpv.interference-overlay",
  kind: "interference",
  threshold: 41,
  source: "real",
  evidence: {
    start: 1,
    end: 4,
    span: 4,
    max_rssi_db: -28,
    baseline_db: -72.5,
    excess_db: 44.5,
    at: "2026-11-27T12:00:00+00:00",
  },
  ...overrides,
});

test("overlay 只消费当前场地的后端 Finding，不在前端重算阈值", async () => {
  const finding = backendFinding();
  const h = harness({ findings: [finding] });
  let cleanup;
  try {
    const { install } = await freshHook();
    cleanup = await install(h.deps);
    await h.timers.values().next().value.callback();
    assert.deepEqual(h.findingCalls, [{
      pluginId: "com.fpv.interference-overlay",
      params: { site: 7, seconds: 3 },
    }]);
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].detail.baseline, -72.5);
    assert.deepEqual(h.events[0].detail.segments, [{
      start: 1,
      end: 4,
      span: 4,
      max_rssi_db: -28,
      baseline_db: -72.5,
      excess_db: 44.5,
      at: "2026-11-27T12:00:00+00:00",
    }]);
    assert.equal(h.events[0].detail.threshold, 41);
    h.observers[0].callback();
    assert.equal(h.markers().length, 4);
    assert.match(h.markers()[0].children[0].textContent, /44\.5dB/);
  } finally {
    if (typeof cleanup === "function") await cleanup();
    h.restore();
  }
});

test("没有当前场地时不请求后端，并清空 overlay", async () => {
  const h = harness();
  let cleanup;
  try {
    const { install } = await freshHook();
    cleanup = await install(h.deps);
    h.live.state.siteId = null;
    await h.timers.values().next().value.callback();
    assert.equal(h.findingCalls.length, 0);
    assert.deepEqual(h.events[0].detail, { siteId: null, segments: [], baseline: null, threshold: null, findings: [] });
    h.observers[0].callback();
    assert.equal(h.markers().length, 0);
  } finally {
    if (typeof cleanup === "function") await cleanup();
    h.restore();
  }
});

test("Finding 请求失败时清空旧 overlay，不保留陈旧判定", async () => {
  const h = harness();
  let cleanup;
  try {
    const { install } = await freshHook();
    cleanup = await install(h.deps);
    await h.timers.values().next().value.callback();
    h.observers[0].callback();
    assert.equal(h.markers().length, 4);

    h.setFindingsFailure(true);
    await h.timers.values().next().value.callback();
    assert.deepEqual(h.events.at(-1).detail.segments, []);
    h.observers[0].callback();
    assert.equal(h.markers().length, 0);
  } finally {
    if (typeof cleanup === "function") await cleanup();
    h.restore();
  }
});

test("响应场地与当前场地不一致时清空旧 overlay", async () => {
  const h = harness();
  let cleanup;
  try {
    const { install } = await freshHook();
    cleanup = await install(h.deps);
    await h.timers.values().next().value.callback();
    h.observers[0].callback();
    assert.equal(h.markers().length, 4);

    h.setResponseSiteId(8);
    await h.timers.values().next().value.callback();
    assert.deepEqual(h.events.at(-1).detail, { siteId: 7, segments: [], baseline: null, threshold: null, findings: [] });
    h.observers[0].callback();
    assert.equal(h.markers().length, 0);
  } finally {
    if (typeof cleanup === "function") await cleanup();
    h.restore();
  }
});

test("后端判定为空时，live 里的高热读数不得自行生成 overlay", async () => {
  const h = harness({ findings: [] });
  let cleanup;
  try {
    const { install } = await freshHook();
    cleanup = await install(h.deps);
    await h.timers.values().next().value.callback();
    assert.equal(h.findingCalls.length, 1);
    assert.deepEqual(h.events[0].detail.segments, []);
    h.observers[0].callback();
    assert.equal(h.markers().length, 0);
  } finally {
    if (typeof cleanup === "function") await cleanup();
    h.restore();
  }
});

test("判定请求晚于 cleanup 返回时不得再发布事件或挂 marker", async () => {
  const h = harness({ deferredFindings: true });
  let cleanup;
  try {
    const { install } = await freshHook();
    cleanup = await install(h.deps);
    const pending = h.timers.values().next().value.callback();
    await cleanup();
    h.resolveFindings({ site_id: 7, findings: [backendFinding()] });
    await pending;
    assert.equal(h.events.length, 0);
    assert.equal(h.markers().length, 0);
    cleanup = null;
  } finally {
    if (typeof cleanup === "function") await cleanup();
    h.restore();
  }
});

test("后端 Finding 驱动 chart.draw overlay 与 DOM marker", async () => {
  const h = harness();
  let cleanup;
  try {
    const { install } = await freshHook();
    cleanup = await install(h.deps);
    assert.equal(typeof cleanup, "function");
    assert.equal(h.timers.size, 1);
    assert.notEqual(chart.draw, originalChartDraw, "真实导入链应 patch 可写的 chart.draw");

    await h.timers.values().next().value.callback();
    assert.equal(h.events.length, 1);
    const detail = h.events[0].detail;
    assert.equal(detail.baseline, -72.5);
    assert.equal(detail.threshold, 41);
    assert.equal(detail.segments.length, 1);
    assert.equal(detail.segments[0].start, 1);
    assert.equal(detail.segments[0].end, 4);
    assert.equal(detail.segments[0].max_rssi_db, -28);

    const { ctx, rects } = context();
    const model = {
      xLabels: Array.from({ length: 6 }, (_, tick) => ({ tick, x: tick * 10 })),
      yRange: { min: -100, max: 0 },
    };
    chart.draw(ctx, model, {});
    assert.equal(h.drawCalls.length, 1, "patch 必须继续调用原 draw");
    assert.equal(rects.length, 1, "干扰段应画出一个 overlay 矩形");

    h.observers[0].callback();
    assert.equal(h.markers().length, 4);
    assert.equal(h.styles().length, 1);
    assert.match(h.markers()[0].textContent, /干扰/);
  } finally {
    if (typeof cleanup === "function") await cleanup();
    h.restore();
  }
});

test("cleanup 撤销 timer、observer、chart patch、样式和 marker，并允许重新安装", async () => {
  const h = harness();
  let cleanup;
  try {
    const { install } = await freshHook();
    cleanup = await install(h.deps);
    assert.equal(typeof cleanup, "function");
    await h.timers.values().next().value.callback();
    h.observers[0].callback();
    assert.equal(h.markers().length, 4);

    await cleanup();
    await cleanup();
    assert.equal(h.timers.size, 0);
    assert.equal(h.observers[0].disconnected, true);
    assert.equal(chart.draw, originalChartDraw);
    assert.equal(h.styles().length, 0);
    assert.equal(h.markers().filter((marker) => marker.parent).length, 0);
    assert.ok(h.cells.every((cell) => cell.style.position === ""));

    const { ctx, rects } = context();
    chart.draw(ctx, { xLabels: [{ tick: 2, x: 20 }, { tick: 3, x: 30 }], yRange: { min: -100, max: 0 } }, {});
    assert.equal(rects.length, 0, "cleanup 后原 draw 不再追加 overlay");

    const reinstalled = await install(h.deps);
    assert.equal(typeof reinstalled, "function");
    assert.equal(h.timers.size, 1);
    assert.equal(h.observers.length, 2);
    assert.notEqual(chart.draw, originalChartDraw);
    cleanup = reinstalled;
  } finally {
    if (typeof cleanup === "function") await cleanup();
    h.restore();
  }
});

test("重复 install 幂等，只保留一组 timer、observer 和 patch", async () => {
  const h = harness();
  let cleanup;
  try {
    const { install } = await freshHook();
    const [first, second] = await Promise.all([install(h.deps), install(h.deps)]);
    assert.equal(typeof first, "function");
    assert.equal(first, second);
    assert.equal(h.timers.size, 1);
    assert.equal(h.observers.length, 1);
    assert.equal(h.styles().length, 1);
    cleanup = first;
  } finally {
    if (typeof cleanup === "function") await cleanup();
    h.restore();
  }
});

test("原生 ESM chart 命名空间不可写时，用可撤销的 canvas 绘制钩子保留 overlay", async () => {
  const h = harness({ chartMode: "esm" });
  const originalBeginPath = function beginPath() {};
  const originalFillText = function fillText() {};
  const prototype = { beginPath: originalBeginPath, fillText: originalFillText };
  globalThis.CanvasRenderingContext2D = function CanvasRenderingContext2D() {};
  globalThis.CanvasRenderingContext2D.prototype = prototype;
  let cleanup;
  try {
    const { install } = await freshHook();
    cleanup = await install(h.deps);
    assert.equal(typeof cleanup, "function");
    assert.notEqual(prototype.beginPath, originalBeginPath);
    assert.notEqual(prototype.fillText, originalFillText);

    await h.timers.values().next().value.callback();
    const chartModule = await import(CHART_ESM_URL);
    const originalDraw = chartModule.draw;
    const rects = [];
    const ctx = Object.assign(Object.create(prototype), {
      canvas: { getAttribute: () => "综合电平分线（示例）" },
      save() {},
      restore() {},
      setLineDash() {},
      fillRect: (...args) => rects.push(args),
      strokeRect() {},
    });
    globalThis.__interferenceChartDraw = (target) => {
      target.beginPath();
      target.fillText("2", 10, 168);
      target.fillText("3", 20, 168);
      target.fillText("4", 30, 168);
      target.fillText("5", 40, 168);
    };
    chartModule.draw(ctx, {}, {});
    await new Promise((resolve) => queueMicrotask(resolve));
    assert.equal(chartModule.draw, originalDraw, "原生 ESM 导出不能被改写");
    assert.equal(rects.length, 1, "combined-spectrum 的真实标签形状应能定位干扰段");

    await cleanup();
    assert.equal(prototype.beginPath, originalBeginPath);
    assert.equal(prototype.fillText, originalFillText);
    cleanup = null;
  } finally {
    if (typeof cleanup === "function") await cleanup();
    h.restore();
  }
});

test.after(() => {
  moduleHooks.deregister();
});
