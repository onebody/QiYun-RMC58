/**
 * 真实频谱：板子扫到哪就画哪。数据来自整页那条 `/ws/live` 的 `spectrum` 帧，
 * 按 LO 段拼接（`spectrum.js`），频率轴来自帧本身的 loKhz/startOffHz/binHz。
 * 一格里只有四级选择器选中的那块板；最大保持按 LO 段维护，段参数变了就重置。
 *
 * 频段全停了就**停在最后一帧上并明说它旧了**：图整个消失会被读成"这条通路没了"，
 * 而事实只是"板子不扫了"——两者对运营者的处置完全不同。
 */

import { colorsFrom, niceStep, resizeCanvas } from "../chart.js";
import { bandOf, composite, fresh, STALE_MS } from "../spectrum.js";
import { empty, sourceBadges } from "./parts.js";
import { currentBoard } from "./select.js";

export const plugin_id = "spectrum-view";

const DB_MIN = -120;
const DB_MAX = -20;

export function create(rt, deps) {
  const { h, ref } = rt;

  return {
    name: "SpectrumView",
    props: { widget: { type: Object, required: true } },
    setup(props) {
      const widget = props.widget;
      const beat = ref(0);
      const canvas = ref(null);
      let hold = new Map();
      let seenNode = null;

      function schedule() {
        const ms = deps.store.effectiveOf(widget, "refresh_ms") || 500;
        widget.lease.setTimeout(() => {
          beat.value += 1;
          schedule();
        }, ms);
      }
      schedule();
      widget.lease.onRelease(() => {
        hold = new Map();
      });

      function maxHoldOf(row) {
        let values = hold.get(row.loKhz);
        if (!values || values.length !== row.db.length) {
          values = Float32Array.from(row.db);
          hold.set(row.loKhz, values);
          return values;
        }
        for (let j = 0; j < values.length; j += 1) {
          if (row.db[j] > values[j]) values[j] = row.db[j];
        }
        return values;
      }

      function paint(segments) {
        const el = canvas.value;
        if (!el) return;
        const range = bandOf(segments);
        if (!range) return;
        const { ctx, w, h: height } = resizeCanvas(el);
        const colors = colorsFrom((name) => getComputedStyle(el).getPropertyValue(name));
        const left = 46;
        const right = Math.max(left + 1, w - 10);
        const top = 10;
        const bottom = Math.max(top + 1, height - 22);
        const sx = (f) => left + ((f - range[0]) / (range[1] - range[0])) * (right - left);
        const sy = (db) => bottom - ((db - DB_MIN) / (DB_MAX - DB_MIN)) * (bottom - top);

        ctx.font = colors.font;
        ctx.fillStyle = colors.muted;
        ctx.strokeStyle = colors.grid;
        ctx.lineWidth = 1;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        const stepY = niceStep(DB_MAX - DB_MIN, 5);
        for (let db = Math.ceil(DB_MIN / stepY) * stepY; db <= DB_MAX; db += stepY) {
          const y = sy(db);
          ctx.beginPath();
          ctx.moveTo(left, y);
          ctx.lineTo(right, y);
          ctx.stroke();
          ctx.fillText(String(db), left - 6, y);
        }
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        const spanMhz = (range[1] - range[0]) / 1000;
        const stepX = niceStep(spanMhz, 5) * 1000;
        for (let f = Math.ceil(range[0] / stepX) * stepX; f <= range[1]; f += stepX) {
          const x = sx(f);
          ctx.beginPath();
          ctx.moveTo(x, top);
          ctx.lineTo(x, bottom);
          ctx.stroke();
          ctx.fillText(String(Number((f / 1000).toFixed(spanMhz >= 50 ? 0 : 1))), x, bottom + 6);
        }

        const width = Math.max(1, Math.floor(right - left));
        const lines = [
          { values: composite(segments, range[0], range[1], width), color: colors.series, dash: [], alpha: 1 },
          { values: composite(segments, range[0], range[1], width, maxHoldOf), color: colors.muted, dash: [4, 3], alpha: 0.8 },
        ];
        for (const line of lines) {
          ctx.strokeStyle = line.color;
          ctx.globalAlpha = line.alpha;
          ctx.lineWidth = 1.4;
          ctx.setLineDash(line.dash);
          ctx.beginPath();
          let pen = false;
          for (let x = 0; x < line.values.length; x += 1) {
            const value = line.values[x];
            if (Number.isNaN(value)) {
              pen = false;
              continue;
            }
            const px = left + x + 0.5;
            const py = sy(Math.max(DB_MIN, Math.min(DB_MAX, value)));
            if (pen) ctx.lineTo(px, py);
            else ctx.moveTo(px, py);
            pen = true;
          }
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }
      }

      return () => {
        beat.value; // 依赖：每个节拍重读一次实时数
        deps.signal.tick.value; // 依赖：选中/联动/保存之后跟着重算
        const board = currentBoard(deps);
        if (!board) {
          return h("div", { class: "spectrum-view" }, empty(rt, "还没有选中节点：先选一块板。"));
        }
        if (board.node_id !== seenNode) {
          seenNode = board.node_id;
          hold = new Map();
        }
        const node = deps.live.node(board.node_id);
        const nowMs = deps.live.now();
        const all = node && node.spectra ? [...node.spectra.values()] : [];
        const visible = fresh(node && node.spectra, nowMs);
        // 全停了就停在最后一帧上：图消失会读成"这条通路没了"，而事实是"板子不扫了"。
        const segments = visible.length ? visible : all;
        const newest = segments.reduce((max, row) => Math.max(max, row.at), 0);
        const staleS = segments.length && nowMs - newest > STALE_MS ? Math.round((nowMs - newest) / 1000) : 0;
        if (segments.length) rt.nextTick(() => paint(segments));
        return h("div", { class: "spectrum-view" }, [
          h("p", { class: "meta" }, [
            sourceBadges(rt, node && node.source ? [node.source] : []),
            ` ${board.display_name || `节点 ${board.node_id}`} · ${segments.length} 段 LO · ${segments.length ? segments[0].db.length : 0} bin · 检测器 ${segments.length ? segments[0].detector : "—"} · ${deps.live.statusLine()}`,
          ]),
          segments.length
            ? h("canvas", { class: "spectrum-plot", ref: canvas })
            : empty(rt, "还没收到频谱帧：板子没在发显示频谱，或当前节点没有频谱数据。"),
          staleS
            ? h("p", { class: "warn" }, `${staleS} 秒没有新频谱帧（曲线停在旧数据上）。`)
            : null,
        ]);
      };
    },
  };
}