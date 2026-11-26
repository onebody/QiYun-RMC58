/**
 * float-windows.js  —— 插件 com.fpv.float-windows 的前端 hook。
 *
 * 功能：在工作台里提供「浮动窗口」模式。默认 **关闭**（widget 按栅格 dock 进布局），
 * 打开后所有 widget 变成可拖动/可缩放的 fixed 面板。状态持久化到 localStorage，
 * 但第一次进入工作台时必须是 dock 模式——这是用户明确提的默认行为。
 */

const LS_ENABLED = "fpv.float-windows.enabled";
const LS_POSITIONS = "fpv.float-windows.positions";
const FLOAT_STYLE_KEYS = ["left", "top", "width", "height", "zIndex"];

let patchInstalled = false;
let installedCleanup = null;
let enabled = false;
let observer = null;
let savedPositions = {};
const floatWidgets = new Map();

export async function install(deps) {
  if (patchInstalled) return installedCleanup;
  patchInstalled = true;
  savedPositions = {};

  try {
    enabled = localStorage.getItem(LS_ENABLED) === "1";
  } catch {
    enabled = false;
  }
  try {
    const raw = localStorage.getItem(LS_POSITIONS);
    if (raw) savedPositions = JSON.parse(raw);
  } catch {
    savedPositions = {};
  }

  const style = injectStyles();
  const controller = new AbortController();

  // 全局切换：挂到 window 上，toolbar 里的按钮直接 toggleFloat()
  const api = window.__fpvFloat = {
    get enabled() { return enabled; },
    toggle() { setEnabled(!enabled); },
  };

  // MutationObserver：只在 enabled 时浮动新出现的 widget
  observer = new MutationObserver(() => {
    if (!enabled) return;
    document.querySelectorAll(".widget:not(.fpv-floated)").forEach((el) => attachFloatBehavior(el));
  });
  observer.observe(document.body, { childList: true, subtree: true });

  // 点空白取消置顶
  window.addEventListener("pointerdown", (e) => {
    if (!enabled) return;
    if (e.target === document.querySelector(".workspace")) {
      document.querySelectorAll(".widget.fpv-floated").forEach((el) => (el.style.zIndex = "1"));
    }
  }, { signal: controller.signal });

  // ESC 退出浮动模式——怕用户误开之后找不到怎么关
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && enabled) setEnabled(false);
  }, { signal: controller.signal });

  if (enabled) applyAll();
  console.log(`[float-windows] ✓ hook 已安装（初始 ${enabled ? "开启" : "关闭"}）`);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    controller.abort();
    observer.disconnect();
    revertAll();
    style?.remove();
    if (window.__fpvFloat === api) delete window.__fpvFloat;
    patchInstalled = false;
    if (installedCleanup === cleanup) installedCleanup = null;
  };
  installedCleanup = cleanup;
  return cleanup;
}

function setEnabled(next) {
  if (enabled === next) return;
  enabled = next;
  try { localStorage.setItem(LS_ENABLED, enabled ? "1" : "0"); } catch { /* ignore */ }
  if (enabled) applyAll();
  else revertAll();
  // 通知宿主刷新顶部按钮文案
  try { window.__fpvFloat?.notify?.(); } catch { /* ignore */ }
}

function applyAll() {
  document.querySelectorAll(".widget").forEach((el) => attachFloatBehavior(el));
}

function revertAll() {
  floatWidgets.forEach(({ controller, originalStyle }, el) => {
    controller.abort();
    el.classList.remove("fpv-floated");
    FLOAT_STYLE_KEYS.forEach((key) => (el.style[key] = originalStyle[key]));
  });
  floatWidgets.clear();
}

// ---- 样式 ------------------------------------------------------------

function injectStyles() {
  const existing = document.getElementById("fpv-float-style");
  if (existing) return null;
  const style = document.createElement("style");
  style.id = "fpv-float-style";
  style.textContent = `
.widget.fpv-floated {
  position: fixed !important;
  z-index: 1;
  box-shadow: 0 8px 28px rgba(0,0,0,0.35);
  border: 1px solid rgba(255,255,255,0.12);
  border-radius: 8px;
  backdrop-filter: blur(12px);
  background: rgba(15,23,42,0.88);
  transition: box-shadow 0.18s ease;
}
.widget.fpv-floated:hover { box-shadow: 0 12px 36px rgba(0,0,0,0.5), 0 0 0 1px rgba(59,130,246,0.4); }
.widget.fpv-floated.widget--selected { box-shadow: 0 12px 36px rgba(59,130,246,0.45), 0 0 0 1px #3b82f6; }
.widget.fpv-floated .widget-head { cursor: move; user-select: none; }
.widget.fpv-floated .handle {
  position: absolute; right: 4px; bottom: 4px;
  width: 16px; height: 16px; cursor: nwse-resize;
  background: linear-gradient(135deg, transparent 50%, rgba(255,255,255,0.4) 50%);
  border-radius: 2px;
}
.widget.fpv-floated .handle:hover { background: linear-gradient(135deg, transparent 40%, #3b82f6 40%); }
.fpv-float-btn.is-on { border-color: var(--accent, #3b82f6) !important; color: var(--accent, #3b82f6) !important; }
  `;
  document.head.appendChild(style);
  return style;
}

// ---- 浮动行为 --------------------------------------------------------

function attachFloatBehavior(widgetEl) {
  if (floatWidgets.has(widgetEl)) return;
  const controller = new AbortController();
  const originalStyle = Object.fromEntries(FLOAT_STYLE_KEYS.map((key) => [key, widgetEl.style[key]]));
  floatWidgets.set(widgetEl, { controller, originalStyle });
  widgetEl.classList.add("fpv-floated");

  const instanceId = widgetEl.dataset.instance;
  if (!instanceId) return;

  // 位置恢复：localStorage 有就拿，没有就从原 grid 位置取 boundingBox
  const saved = savedPositions[instanceId];
  if (saved) {
    widgetEl.style.left = saved.left + "px";
    widgetEl.style.top = saved.top + "px";
    widgetEl.style.width = saved.width + "px";
    widgetEl.style.height = saved.height + "px";
  } else {
    const rect = widgetEl.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      widgetEl.style.left = Math.round(rect.left) + "px";
      widgetEl.style.top = Math.round(rect.top) + "px";
      widgetEl.style.width = Math.round(rect.width) + "px";
      widgetEl.style.height = Math.round(rect.height) + "px";
      savedPositions[instanceId] = {
        left: Math.round(rect.left), top: Math.round(rect.top),
        width: Math.round(rect.width), height: Math.round(rect.height),
      };
      persist();
    }
  }

  // 点击置顶
  widgetEl.addEventListener("pointerdown", () => {
    const all = document.querySelectorAll(".widget.fpv-floated");
    let topZ = 10;
    all.forEach((el) => (topZ = Math.max(topZ, parseInt(el.style.zIndex || "10"))));
    widgetEl.style.zIndex = topZ + 1;
  }, { signal: controller.signal });

  // 标题栏拖动
  const head = widgetEl.querySelector(".widget-head");
  if (head) {
    head.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".icon")) return;
      e.stopPropagation();
      widgetEl.setPointerCapture(e.pointerId);
      const startX = e.clientX, startY = e.clientY;
      const origLeft = widgetEl.offsetLeft, origTop = widgetEl.offsetTop;
      const move = (ev) => {
        widgetEl.style.left = origLeft + (ev.clientX - startX) + "px";
        widgetEl.style.top = origTop + (ev.clientY - startY) + "px";
      };
      const up = () => {
        savedPositions[instanceId] = {
          left: parseInt(widgetEl.style.left), top: parseInt(widgetEl.style.top),
          width: widgetEl.offsetWidth, height: widgetEl.offsetHeight,
        };
        persist();
        widgetEl.removeEventListener("pointermove", move);
        widgetEl.removeEventListener("pointerup", up);
      };
      widgetEl.addEventListener("pointermove", move, { signal: controller.signal });
      widgetEl.addEventListener("pointerup", up, { signal: controller.signal });
    }, { signal: controller.signal });
  }

  // 右下角缩放
  const handle = widgetEl.querySelector(".handle");
  if (handle) {
    handle.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      widgetEl.setPointerCapture(e.pointerId);
      const startX = e.clientX, startY = e.clientY;
      const origW = widgetEl.offsetWidth, origH = widgetEl.offsetHeight;
      const move = (ev) => {
        widgetEl.style.width = Math.max(120, origW + (ev.clientX - startX)) + "px";
        widgetEl.style.height = Math.max(80, origH + (ev.clientY - startY)) + "px";
      };
      const up = () => {
        savedPositions[instanceId] = {
          left: parseInt(widgetEl.style.left), top: parseInt(widgetEl.style.top),
          width: widgetEl.offsetWidth, height: widgetEl.offsetHeight,
        };
        persist();
        widgetEl.removeEventListener("pointermove", move);
        widgetEl.removeEventListener("pointerup", up);
      };
      widgetEl.addEventListener("pointermove", move, { signal: controller.signal });
      widgetEl.addEventListener("pointerup", up, { signal: controller.signal });
    }, { signal: controller.signal });
  }
}

function persist() {
  try { localStorage.setItem(LS_POSITIONS, JSON.stringify(savedPositions)); } catch { /* ignore */ }
}
