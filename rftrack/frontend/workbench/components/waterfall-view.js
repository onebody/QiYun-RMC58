/**
 * 真实瀑布：时间—频率—幅度。每来一帧新频谱就前进一行（先按当前频段拼接再量化），
 * 色表来自 `vendor/waterfall-lut.json`（与旧控制台 256 项色表对拍过的那份）；
 * 取不到色表就退灰度并明说，不拿假色装品牌色。色阶跟随噪底（旧控制台口径）。
 *
 * 行只在新帧到达时前进一次（按 `spectraVersion` 判），刷新节拍本身不产生新行——
 * 否则瀑布会被页面刷新速度灌成一张没信息的纯色图。
 */

import { resizeCanvas } from "../chart.js";
import { bandOf, composite, fresh, STALE_MS } from "../spectrum.js";
import { empty, sourceBadges } from "./parts.js";
import { currentBoard } from "./select.js";

export const plugin_id = "waterfall-view";

const LUT_URL = new URL("../vendor/waterfall-lut.json", import.meta.url);
let lutPromise = null;

export function lutOf(json, theme) {
  const entry = json && json.themes && json.themes[theme];
  return entry && Array.isArray(entry.lut) ? entry.lut : null;
}

export function grayscaleLut() {
  const lut = new Array(256 * 3);
  for (let j = 0; j < 256; j += 1) {
    lut[j * 3] = j;
    lut[j * 3 + 1] = j;
    lut[j * 3 + 2] = j;
  }
  return lut;
}

export function loadLut(fetcher = (url) => fetch(url)) {
  if (!lutPromise) {
    lutPromise = fetcher(LUT_URL)
      .then((response) => response.json())
      .catch(() => null);
  }
  return lutPromise;
}

/** 色阶下沿：各段 10 分位取中位；没有段回 -100（旧控制台的默认噪底）。 */
export function floorOf(segments) {
  const tenth = [];
  for (const row of segments) {
    if (!row.db.length) continue;
    const sorted = Float64Array.from(row.db).sort();
    tenth.push(sorted[Math.floor((sorted.length - 1) * 0.1)]);
  }
  if (!tenth.length) return -100;
  tenth.sort((a, b) => a - b);
  return tenth[tenth.length >> 1];
}

/** dB → 0..255；NaN 归 0（"这儿没读数"贴着底色，而不是冒充一个中间亮度）。 */
export function quantize(values, floor) {
  const lo = floor - 5;
  const span = 45;
  const out = new Uint8Array(values.length);
  for (let j = 0; j < values.length; j += 1) {
    const value = values[j];
    out[j] = Number.isNaN(value)
      ? 0
      : Math.max(0, Math.min(255, Math.round(((value - lo) / span) * 255)));
  }
  return out;
}

export function create(rt, deps) {
  const { h, ref } = rt;

  return {
    name: "WaterfallView",
    props: { widget: { type: Object, required: true } },
    setup(props) {
      const widget = props.widget;
      const beat = ref(0);
      const canvas = ref(null);
      let rows = [];
      let lastRange = "";
      let lastVersion = -1;
      let wfFloor = NaN;
      let lut = null;

      function schedule() {
        const ms = deps.store.effectiveOf(widget, "refresh_ms") || 250;
        widget.lease.setTimeout(() => {
          beat.value += 1;
          schedule();
        }, ms);
      }
      schedule();
      widget.lease.onRelease(() => {
        rows = [];
        lastVersion = -1;
      });

      if (typeof document !== "undefined") {
        loadLut().then((json) => {
          const theme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
          lut = json ? lutOf(json, theme) : null;
        });
      }

      function paint(segments, version, range) {
        const el = canvas.value;
        if (!el) return;
        const rangeKey = `${range[0]}:${range[1]}`;
        let dirty = false;
        if (rangeKey !== lastRange) {
          rows = [];
          lastRange = rangeKey;
          dirty = true;
        }
        const { ctx } = resizeCanvas(el);
        if (version !== lastVersion) {
          lastVersion = version;
          const floor = floorOf(segments);
          wfFloor = Number.isNaN(wfFloor) ? floor : wfFloor + 0.1 * (floor - wfFloor);
          const width = Math.max(1, el.width);
          const values = composite(segments, range[0], range[1], width);
          rows.unshift(quantize(values, wfFloor));
          while (rows.length > el.height) rows.pop();
          dirty = true;
        }
        // 没有新行就不重贴位图：节拍只负责让页面跟上数据，不该制造"新的一行"。
        if (!dirty || !rows.length) return;
        const palette = lut || grayscaleLut();
        const width = Math.max(1, el.width);
        const height = Math.max(1, rows.length);
        const image = ctx.createImageData(width, height);
        for (let y = 0; y < rows.length; y += 1) {
          const row = rows[y];
          for (let x = 0; x < width; x += 1) {
            const index = (row[x] || 0) * 3;
            const offset = (y * width + x) * 4;
            image.data[offset] = palette[index];
            image.data[offset + 1] = palette[index + 1];
            image.data[offset + 2] = palette[index + 2];
            image.data[offset + 3] = 255;
          }
        }
        ctx.putImageData(image, 0, 0);
      }

      return () => {
        beat.value; // 依赖：每个节拍重读一次实时数
        deps.signal.tick.value; // 依赖：选中/联动/保存之后跟着重算
        const board = currentBoard(deps);
        if (!board) {
          return h("div", { class: "waterfall-view" }, empty(rt, "还没有选中节点：先选一块板。"));
        }
        const node = deps.live.node(board.node_id);
        const nowMs = deps.live.now();
        const all = node && node.spectra ? [...node.spectra.values()] : [];
        const visible = fresh(node && node.spectra, nowMs);
        const segments = visible.length ? visible : all;
        const range = bandOf(segments);
        const newest = segments.reduce((max, row) => Math.max(max, row.at), 0);
        const staleS = segments.length && nowMs - newest > STALE_MS ? Math.round((nowMs - newest) / 1000) : 0;
        if (range) rt.nextTick(() => paint(segments, node ? node.spectraVersion : 0, range));
        return h("div", { class: "waterfall-view" }, [
          h("p", { class: "meta" }, [
            sourceBadges(rt, node && node.source ? [node.source] : []),
            ` ${board.display_name || `节点 ${board.node_id}`} · ${segments.length} 段 LO · 每格 = 一次有新帧的刷新 · ${deps.live.statusLine()}`,
          ]),
          range
            ? h("canvas", { class: "waterfall-plot", ref: canvas })
            : empty(rt, "还没收到频谱帧：板子没在发显示频谱，或当前节点没有频谱数据。"),
          lut ? null : h("p", { class: "muted" }, "色表未就绪时临时灰度显示。"),
          staleS ? h("p", { class: "warn" }, `${staleS} 秒没有新频谱帧（瀑布停在旧数据上）。`) : null,
        ]);
      };
    },
  };
}