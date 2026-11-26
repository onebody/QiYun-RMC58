import assert from "node:assert/strict";
import test from "node:test";

const HOOK_URL = new URL(
  "../../../../widscan_plugins/com.fpv.float-windows/hooks/float-windows.js",
  import.meta.url,
).href;

let importCase = 0;

class EventTargetStub {
  listeners = new Map();

  addEventListener(type, listener, options = {}) {
    const entries = this.listeners.get(type) || [];
    if (!entries.some((entry) => entry.listener === listener && entry.signal === options.signal)) {
      entries.push({ listener, signal: options.signal });
      this.listeners.set(type, entries);
    }
    options.signal?.addEventListener("abort", () => this.removeEventListener(type, listener), { once: true });
  }

  removeEventListener(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter((entry) => entry.listener !== listener));
  }

  dispatch(type, event = {}) {
    for (const { listener } of [...(this.listeners.get(type) || [])]) {
      listener({ stopPropagation() {}, ...event });
    }
  }

  count(type) {
    return (this.listeners.get(type) || []).length;
  }
}

class ElementStub extends EventTargetStub {
  constructor(tag, { classes = "", dataset = {}, rect = {} } = {}) {
    super();
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parent = null;
    this.style = {};
    this.dataset = dataset;
    this.classes = new Set(classes.split(/\s+/).filter(Boolean));
    this.classList = {
      add: (...names) => names.forEach((name) => this.classes.add(name)),
      remove: (...names) => names.forEach((name) => this.classes.delete(name)),
      contains: (name) => this.classes.has(name),
    };
    this.rect = { left: 10, top: 20, width: 200, height: 100, ...rect };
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

  matches(selector) {
    if (selector.startsWith(".")) return this.classes.has(selector.slice(1));
    return false;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector) {
    if (selector === ".widget:not(.fpv-floated)") {
      return this.descendants().filter((element) => element.matches(".widget") && !element.matches(".fpv-floated"));
    }
    if (selector === ".widget.fpv-floated") {
      return this.descendants().filter((element) => element.matches(".widget") && element.matches(".fpv-floated"));
    }
    return this.descendants().filter((element) => element.matches(selector));
  }

  descendants() {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }

  closest(selector) {
    return this.matches(selector) ? this : this.parent?.closest(selector) || null;
  }

  getBoundingClientRect() {
    return this.rect;
  }

  setPointerCapture() {}
  stopPropagation() {}
}

function harness({ enabled = false } = {}) {
  const previous = Object.fromEntries([
    "window", "document", "localStorage", "MutationObserver", "console",
  ].map((name) => [name, globalThis[name]]));
  const head = new ElementStub("head");
  const workspace = new ElementStub("div", { classes: "workspace" });
  const body = new ElementStub("body");
  body.appendChild(workspace);
  const observers = [];
  const widget = new ElementStub("div", { classes: "widget", dataset: { instance: "one" } });
  const title = new ElementStub("div", { classes: "widget-head" });
  const handle = new ElementStub("div", { classes: "handle" });
  widget.appendChild(title);
  widget.appendChild(handle);
  workspace.appendChild(widget);
  Object.assign(widget, { offsetLeft: 10, offsetTop: 20, offsetWidth: 200, offsetHeight: 100 });
  const document = new EventTargetStub();
  Object.assign(document, {
    body,
    head,
    createElement: (tag) => new ElementStub(tag),
    getElementById: (id) => head.children.find((element) => element.id === id) || null,
    querySelector: (selector) => selector === ".workspace" ? workspace : body.querySelector(selector),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
  });
  const window = new EventTargetStub();
  const values = new Map(enabled ? [["fpv.float-windows.enabled", "1"]] : []);
  globalThis.window = window;
  globalThis.document = document;
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  globalThis.MutationObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() { this.disconnected = true; }
  };
  globalThis.console = { log() {} };
  return {
    previous,
    window,
    document,
    head,
    body,
    workspace,
    widget,
    title,
    handle,
    observers,
    styles: () => head.children.filter((element) => element.id === "fpv-float-style"),
    restore() {
      for (const [name, value] of Object.entries(previous)) globalThis[name] = value;
    },
  };
}

async function freshHook() {
  importCase += 1;
  return import(`${HOOK_URL}?case=${importCase}`);
}

test("install 返回 cleanup 函数", async (t) => {
  const h = harness();
  t.after(() => h.restore());
  const { install } = await freshHook();
  const cleanup = await install({});
  assert.equal(typeof cleanup, "function");
});

test("cleanup 删除自己的全局 API 和注入样式", async (t) => {
  const h = harness({ enabled: true });
  t.after(() => h.restore());
  const { install } = await freshHook();
  const cleanup = await install({});
  assert.equal(h.styles().length, 1);
  assert.equal(typeof h.window.__fpvFloat.toggle, "function");

  cleanup();

  assert.equal(h.window.__fpvFloat, undefined);
  assert.equal(h.styles().length, 0);
});

test("cleanup 不删除后来替换的全局 API", async (t) => {
  const h = harness();
  t.after(() => h.restore());
  const { install } = await freshHook();
  const cleanup = await install({});
  const replacement = { owner: "another hook" };
  h.window.__fpvFloat = replacement;

  cleanup();

  assert.equal(h.window.__fpvFloat, replacement);
});

test("反复开关浮动不重复绑定 widget 监听器", async (t) => {
  const h = harness();
  t.after(() => h.restore());
  const { install } = await freshHook();
  const cleanup = await install({});

  for (let cycle = 0; cycle < 4; cycle += 1) {
    h.window.__fpvFloat.toggle();
    assert.equal(h.window.__fpvFloat.enabled, true);
    assert.equal(h.widget.classList.contains("fpv-floated"), true);
    assert.equal(h.widget.count("pointerdown"), 1);
    assert.equal(h.title.count("pointerdown"), 1);
    assert.equal(h.handle.count("pointerdown"), 1);

    h.window.__fpvFloat.toggle();
    assert.equal(h.window.__fpvFloat.enabled, false);
    assert.equal(h.widget.classList.contains("fpv-floated"), false);
    assert.equal(h.widget.count("pointerdown"), 0);
    assert.equal(h.title.count("pointerdown"), 0);
    assert.equal(h.handle.count("pointerdown"), 0);
  }
  cleanup();
});

test("cleanup 幂等，重复调用不改变已清理状态", async (t) => {
  const h = harness({ enabled: true });
  t.after(() => h.restore());
  const { install } = await freshHook();
  const cleanup = await install({});

  cleanup();
  cleanup();
  cleanup();

  assert.equal(h.window.__fpvFloat, undefined);
  assert.equal(h.styles().length, 0);
  assert.equal(h.observers[0].disconnected, true);
  assert.equal(h.window.count("pointerdown"), 0);
  assert.equal(h.document.count("keydown"), 0);
  assert.equal(h.widget.count("pointerdown"), 0);
  assert.equal(h.title.count("pointerdown"), 0);
  assert.equal(h.handle.count("pointerdown"), 0);
  assert.equal(h.widget.classList.contains("fpv-floated"), false);
});

test("cleanup 后可重新 install，重复 install 复用 cleanup", async (t) => {
  const h = harness({ enabled: true });
  t.after(() => h.restore());
  const { install } = await freshHook();
  const firstCleanup = await install({});
  assert.equal(await install({}), firstCleanup);
  firstCleanup();

  const secondCleanup = await install({});
  assert.equal(typeof secondCleanup, "function");
  assert.equal(await install({}), secondCleanup);
  assert.equal(h.observers.length, 2);
  assert.equal(h.observers[0].disconnected, true);
  assert.equal(h.observers[1].disconnected, false);
  assert.equal(h.window.count("pointerdown"), 1);
  assert.equal(h.document.count("keydown"), 1);
  assert.equal(h.styles().length, 1);
  assert.equal(h.widget.count("pointerdown"), 1);
  assert.equal(h.title.count("pointerdown"), 1);
  assert.equal(h.handle.count("pointerdown"), 1);

  firstCleanup();
  assert.equal(h.window.__fpvFloat.enabled, true);
  assert.equal(h.widget.classList.contains("fpv-floated"), true);
  assert.equal(h.widget.count("pointerdown"), 1);
  assert.equal(h.observers[1].disconnected, false);
  secondCleanup();
});

test("cleanup 恢复 widget 原有 dock class 和行内样式", async (t) => {
  const h = harness({ enabled: true });
  t.after(() => h.restore());
  h.widget.classList.add("docked");
  Object.assign(h.widget.style, { left: "3px", top: "4px", width: "150px", height: "90px", zIndex: "7" });
  const originalStyle = { ...h.widget.style };
  const { install } = await freshHook();
  const cleanup = await install({});
  assert.equal(h.widget.classList.contains("fpv-floated"), true);
  assert.notDeepEqual(h.widget.style, originalStyle);

  cleanup();

  assert.equal(h.widget.classList.contains("fpv-floated"), false);
  assert.equal(h.widget.classList.contains("docked"), true);
  assert.deepEqual(h.widget.style, originalStyle);
});

test("cleanup 撤销 widget、标题栏、缩放及进行中的拖动监听器", async (t) => {
  const h = harness({ enabled: true });
  t.after(() => h.restore());
  const { install } = await freshHook();
  const cleanup = await install({});
  assert.equal(h.widget.count("pointerdown"), 1);
  assert.equal(h.title.count("pointerdown"), 1);
  assert.equal(h.handle.count("pointerdown"), 1);

  h.title.dispatch("pointerdown", { target: h.title, pointerId: 1, clientX: 10, clientY: 20 });
  h.handle.dispatch("pointerdown", { target: h.handle, pointerId: 2, clientX: 10, clientY: 20 });
  assert.equal(h.widget.count("pointermove"), 2);
  assert.equal(h.widget.count("pointerup"), 2);

  cleanup();

  for (const element of [h.widget, h.title, h.handle]) {
    assert.equal(element.count("pointerdown"), 0);
    assert.equal(element.count("pointermove"), 0);
    assert.equal(element.count("pointerup"), 0);
  }
});

test("cleanup 断开 observer 并移除根监听器", async (t) => {
  const h = harness({ enabled: true });
  t.after(() => h.restore());
  const { install } = await freshHook();
  const cleanup = await install({});
  assert.equal(h.window.count("pointerdown"), 1);
  assert.equal(h.document.count("keydown"), 1);
  assert.equal(h.observers.length, 1);

  cleanup();

  assert.equal(h.observers[0].disconnected, true);
  assert.equal(h.window.count("pointerdown"), 0);
  assert.equal(h.document.count("keydown"), 0);
});
