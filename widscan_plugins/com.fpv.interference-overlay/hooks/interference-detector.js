/**
 * interference-detector.js —— 插件 com.fpv.interference-overlay 的前端 hook。
 *
 * 每 500 ms 按当前 siteId 读取后端持久化的最近干扰 Finding，只负责 canvas 与 DOM overlay。
 * 判定阈值、连续档数与证据都由后端 rule 产出；install() 返回幂等 cleanup，卸载时归还所有补丁。
 */

// hook 模块约定：export async function install({ api, store, live, registry, actions, signal, rt })
// 也可用 export default 匿名函数

const PLUGIN_ID = "com.fpv.interference-overlay";
const TICK_MS = 500;
const FINDING_WINDOW_S = 3;

let interferenceSegments = [];
let patchInstalled = false;
let chartPatch = null;
let canvasPatch = null;
let activeCleanup = null;
let installing = null;
const markerOwners = new Map();

export function install(deps) {
  if (activeCleanup) return Promise.resolve(activeCleanup);
  if (installing) return installing;

  installing = (async () => {
    const cleanup = await setup(deps);
    activeCleanup = cleanup;
    return cleanup;
  })().finally(() => {
    installing = null;
  });
  return installing;
}

async function setup(deps) {
  const { api, live } = deps;
  await patchChart();

  let disposed = false;
  let polling = false;
  let timer = null;
  let observer = null;
  let style = null;
  if (live?.state && typeof api?.pluginFindings === "function") {
    timer = setInterval(async () => {
      if (disposed || polling) return;
      polling = true;
      try {
        await refreshFindings(api, live, () => !disposed);
      } finally {
        polling = false;
      }
    }, TICK_MS);
  }

  try {
    style = injectStyles();
    observer = new MutationObserver(handleDomChange);
    observer.observe(document.body, { childList: true, subtree: true });
  } catch (error) {
    if (timer !== null) clearInterval(timer);
    observer?.disconnect();
    style?.remove();
    restorePatch();
    throw error;
  }

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    if (timer !== null) clearInterval(timer);
    observer?.disconnect();
    restorePatch();
    style?.remove();
    removeMarkers();
    interferenceSegments = [];
    if (activeCleanup === cleanup) activeCleanup = null;
  };
  return cleanup;
}

// ---- chart / canvas overlay -------------------------------------------------

function chartCandidates() {
  const base = document.querySelector("base")?.href || new URL("./", location.href).href;
  return [...new Set([
    new URL("workbench/chart.js", base).href,
    new URL("/workbench/chart.js", location.href).href,
  ])];
}

async function patchChart() {
  let imported = null;
  let lastError = null;
  for (const url of chartCandidates()) {
    try {
      imported = await import(/* @vite-ignore */ url);
    } catch (error) {
      lastError = error;
      continue;
    }
    if (typeof imported.draw !== "function") continue;

    // CommonJS interop 的 default 是可变对象；原生 ESM 的命名空间是只读的。
    const target = imported.default && typeof imported.default.draw === "function"
      ? imported.default
      : imported;
    const originalDraw = target.draw;
    const patchedDraw = function (...args) {
      const result = originalDraw.apply(this, args);
      drawInterferenceOverlay(args[0], args[1]);
      return result;
    };
    try {
      target.draw = patchedDraw;
      chartPatch = { target, originalDraw, patchedDraw };
      patchInstalled = true;
      return;
    } catch (error) {
      lastError = error;
    }
  }

  // 原生 chart.js 是 ESM，不能改命名空间导出。改为钩住 combined-spectrum 画刻度标签
  // 的 canvas 调用，仍能取得每个 slot 的 x 坐标；这两个原型方法在 cleanup 中原样归还。
  if (imported && patchCanvasLabels(imported)) {
    patchInstalled = true;
    return;
  }
  console.warn("[interference-detector] chart overlay patch 失败: " + (lastError?.message || lastError));
}

function patchCanvasLabels(chartModule) {
  const prototype = globalThis.CanvasRenderingContext2D?.prototype;
  if (!prototype || typeof prototype.beginPath !== "function" || typeof prototype.fillText !== "function") {
    return false;
  }
  const originalBeginPath = prototype.beginPath;
  const originalFillText = prototype.fillText;
  const states = new WeakMap();
  const plotTop = chartModule.PAD?.top ?? 10;

  prototype.beginPath = function (...args) {
    const state = states.get(this) || { labels: [], scheduled: false };
    state.labels = [];
    state.scheduled = false;
    states.set(this, state);
    return originalBeginPath.apply(this, args);
  };
  prototype.fillText = function (text, x, y, ...args) {
    const result = originalFillText.call(this, text, x, y, ...args);
    const label = String(text);
    const aria = this.canvas?.getAttribute?.("aria-label") || "";
    if (!aria.includes("综合电平") || !/^\d+$/.test(label)) return result;

    const state = states.get(this) || { labels: [], scheduled: false };
    state.labels.push({ tick: Number(label) - 1, x, y });
    states.set(this, state);
    if (!state.scheduled) {
      state.scheduled = true;
      const ctx = this;
      const drawState = state;
      queueMicrotask(() => drawLabelledOverlay(ctx, drawState.labels, plotTop));
    }
    return result;
  };
  canvasPatch = { prototype, originalBeginPath, originalFillText };
  return true;
}

function restorePatch() {
  if (chartPatch) {
    if (chartPatch.target.draw === chartPatch.patchedDraw) {
      chartPatch.target.draw = chartPatch.originalDraw;
    }
    chartPatch = null;
  }
  if (canvasPatch) {
    canvasPatch.prototype.beginPath = canvasPatch.originalBeginPath;
    canvasPatch.prototype.fillText = canvasPatch.originalFillText;
    canvasPatch = null;
  }
  patchInstalled = false;
}

function drawInterferenceOverlay(ctx, model) {
  if (!interferenceSegments.length || !model || !Array.isArray(model.xLabels) || !model.xLabels.length) return;
  const top = model.yRange ? model.yRange.min : 0;
  const height = model.yRange ? model.yRange.max - model.yRange.min : ctx.canvas.height;
  drawSegments(ctx, model.xLabels, top, height);
}

function drawLabelledOverlay(ctx, labels, top) {
  if (!interferenceSegments.length || !labels.length) return;
  // chart.js 把横轴文字画在 plot bottom + 6；从真实标签反解 bottom，不猜画布尺寸。
  const bottom = labels[0].y - 6;
  drawSegments(ctx, labels, top, Math.max(1, bottom - top));
}

function drawSegments(ctx, labels, top, height) {
  const slotToX = new Map(labels.map((label) => [label.tick, label.x]));
  for (const segment of interferenceSegments) {
    const x1 = slotToX.get(segment.start);
    const x2 = slotToX.get(segment.end);
    if (x1 === undefined || x2 === undefined) continue;
    const rectX = Math.min(x1, x2);
    const rectWidth = Math.abs(x2 - x1);

    ctx.save();
    ctx.fillStyle = "rgba(239,68,68,0.18)";
    ctx.strokeStyle = "rgba(239,68,68,0.65)";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.fillRect(rectX - rectWidth * 0.02, top, rectWidth * 1.04, height);
    ctx.strokeRect(rectX - rectWidth * 0.02, top, rectWidth * 1.04, height);
    ctx.restore();

    ctx.save();
    ctx.font = "bold 11px system-ui, sans-serif";
    ctx.fillStyle = "#ef4444";
    ctx.fillText("⚠", rectX + rectWidth / 2 - 4, top + 14);
    ctx.restore();
  }
}

// ---- backend findings ------------------------------------------------------

async function refreshFindings(api, live, isActive) {
  const siteId = live?.state?.siteId;
  if (siteId === null || siteId === undefined) {
    applyFindings([], { siteId: null, segments: [], baseline: null, threshold: null }, isActive);
    return;
  }
  try {
    const payload = await api.pluginFindings(PLUGIN_ID, { site: siteId, seconds: FINDING_WINDOW_S });
    if (!isActive()) return;
    if (live.state.siteId !== siteId || payload?.site_id !== siteId) {
      applyFindings([], { siteId: live.state.siteId ?? null, segments: [], baseline: null, threshold: null }, isActive);
      return;
    }
    const findings = Array.isArray(payload.findings) ? payload.findings : [];
    applyFindings(findings, { siteId, ...segmentsFromFindings(findings) }, isActive);
  } catch {
    if (isActive() && live.state.siteId === siteId) {
      applyFindings([], { siteId, segments: [], baseline: null, threshold: null }, isActive);
    }
  }
}

function segmentsFromFindings(findings) {
  const segments = new Map();
  let baseline = null;
  let threshold = null;
  for (const finding of findings) {
    if (finding?.kind !== "interference" || finding.evidence_error) continue;
    const evidence = finding.evidence;
    if (!evidence || !Number.isInteger(evidence.start) || !Number.isInteger(evidence.end)) continue;
    if (evidence.start < 0 || evidence.end < evidence.start) continue;
    if (!Number.isFinite(evidence.excess_db) || !Number.isFinite(evidence.baseline_db)) continue;
    const key = `${evidence.start}:${evidence.end}`;
    if (segments.has(key)) continue;
    if (baseline === null) baseline = evidence.baseline_db;
    if (threshold === null && Number.isFinite(finding.threshold)) threshold = finding.threshold;
    segments.set(key, {
      start: evidence.start,
      end: evidence.end,
      span: evidence.end - evidence.start + 1,
      max_rssi_db: evidence.max_rssi_db,
      baseline_db: evidence.baseline_db,
      excess_db: evidence.excess_db,
      at: evidence.at,
    });
  }
  return { segments: [...segments.values()], baseline, threshold };
}

function applyFindings(findings, detail, isActive) {
  if (!isActive()) return;
  interferenceSegments = detail.segments;
  removeMarkers();
  handleDomChange();
  window.dispatchEvent(new CustomEvent("fpv:interference-update", {
    detail: { ...detail, findings },
  }));
}

// ---- DOM markers ------------------------------------------------------------

function injectStyles() {
  if (document.getElementById("fpv-interference-style")) return null;
  const css = `
    /* 干扰悬浮标记 */
    .fpv-interf-marker {
      position: absolute; z-index: 9999; pointer-events: auto;
      background: rgba(239,68,68,0.92); color: #fff;
      padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: 700;
      box-shadow: 0 2px 8px rgba(239,68,68,0.45);
      transform: translate(-50%, -120%); white-space: nowrap;
      cursor: help; animation: interf-pulse 1.6s ease-in-out infinite;
    }
    .fpv-interf-marker::after {
      content: ""; position: absolute; left: 50%; bottom: -4px;
      transform: translateX(-50%);
      border: 4px solid transparent; border-top-color: rgba(239,68,68,0.92);
    }
    @keyframes interf-pulse {
      0%,100% { opacity: 0.9; }
      50% { opacity: 1; box-shadow: 0 2px 14px rgba(239,68,68,0.75); }
    }
    .fpv-interf-marker .interf-label { color:#fecaca; font-size:9px; margin-left:4px; font-weight:400; }
  `;
  const style = document.createElement("style");
  style.id = "fpv-interference-style";
  style.textContent = css;
  document.head.appendChild(style);
  return style;
}

function handleDomChange() {
  for (const segment of interferenceSegments) {
    for (let slot = segment.start; slot <= segment.end; slot += 1) {
      document.querySelectorAll(`[data-slot="${slot}"], [data-channel="${slot}"]`).forEach((element) => {
        if (element.querySelector(".fpv-interf-marker")) return;
        const marker = document.createElement("span");
        marker.className = "fpv-interf-marker";
        marker.textContent = "⚠ 干扰 ";
        const label = document.createElement("span");
        label.className = "interf-label";
        label.textContent = `+${segment.excess_db.toFixed(1)}dB`;
        marker.appendChild(label);
        marker.title = `slot ${slot} 干扰段: ${segment.start}–${segment.end}, 超基线 +${segment.excess_db.toFixed(1)}dB`;
        const previousPosition = element.style.position;
        markerOwners.set(marker, { element, previousPosition });
        element.style.position = "relative";
        element.appendChild(marker);
      });
    }
  }
}

function removeMarkers() {
  for (const [marker, owner] of markerOwners) {
    marker.remove();
    owner.element.style.position = owner.previousPosition;
  }
  markerOwners.clear();
}
