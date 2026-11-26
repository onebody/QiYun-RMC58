/**
 * 频道卡片（原版"Channels"tile 在工作台里的等价物）。
 *
 * 工作台上每块板的实时帧里已经带齐了各档的量：RSSI / SNR / floor / peak / 中心偏移 / OBW，
 * 所以这份组件不再像 repo/web 那样自己维护 profile 里的频道方案名（`CHANNELS R1=5658…`）——
 * 工作台没有那个端点，帧里也没有每档的 MHz。这里就用"档位号"当名字、`loKhz + slot*带宽`
 * 粗略估一个频率显示在第二行。
 *
 * 元信息小行与 sparkline 都只在 FULL 帧里拿得到；LEVELS 帧只保证 RSSI + SNR，
 * 那几列就空着，不说假话。
 */

import { empty, fmtDb, fmtKhzAsMhz, sourceBadges, stateNote, statePill } from "./parts.js";
import { currentBoard, dataState, linkedSlot } from "./select.js";

export const plugin_id = "channel-cards";

/** 从档位号估中心频率：固件默认一档 5 MHz，loKhz 是整帧共用的最低 LO。 */
function approxCenterMhz(loKhz, slotNo) {
  if (loKhz === null || loKhz === undefined) return null;
  return loKhz / 1000 + slotNo * 5;
}

/** 把 flags 翻译成简短 badge 列表。跟 repo/web 里的 badgesFor() 口径一致，
 * 但工作台的 CHF 常量要从 live 里拿或写死。 */
function badgesFor(flags, stale, masked = true) {
  const out = [];
  if (stale) out.push({ txt: "过期", cls: "stale" });
  if (!flags) return out;
  if (flags & 1) out.push({ txt: "有信号", cls: "good" });
  if (flags & 2) out.push({ txt: "饱和", cls: "critical" });
  if (flags & 4) out.push({ txt: masked ? "杂散被掩" : "杂散", cls: masked ? "serious" : "warning" });
  if (flags & 8) out.push({ txt: "边缘", cls: "warning" });
  return out;
}

/**
 * 画一张小 sparkline canvas：RSSI 历史（过去 10 s）的折线 + floor 基线。
 * 没有历史或没有 canvas 就静默跳过。
 */
function sparkline(canvas, series, floor) {
  try {
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (!series || !series.length) return;
    // 范围：floor - 5 到 max(floor+30, peak+3)
    const now = Date.now();
    let maxV = -Infinity;
    let minV = Infinity;
    const recent = [];
    for (const pt of series) {
      const age = now - pt.t;
      if (age > 10000) continue;
      recent.push(pt);
      if (pt.v > maxV) maxV = pt.v;
      if (pt.v < minV) minV = pt.v;
    }
    if (!recent.length) return;
    const base = floor !== null && floor !== undefined ? floor : Math.min(...recent.map((p) => p.v)) - 10;
    const lo = base - 5;
    const hi = Math.max(base + 30, maxV + 3);
    // 基线
    ctx.strokeStyle = "rgba(255,255,255,0.15)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h - ((base - lo) / (hi - lo)) * h);
    ctx.lineTo(w, h - ((base - lo) / (hi - lo)) * h);
    ctx.stroke();
    // 折线
    ctx.strokeStyle = "rgba(96, 165, 250, 0.9)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let first = true;
    for (const pt of recent) {
      const x = w - ((now - pt.t) / 10000) * w;
      const clamped = Math.max(lo, Math.min(hi, pt.v));
      const y = h - ((clamped - lo) / (hi - lo)) * h;
      if (first) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      first = false;
    }
    ctx.stroke();
  } catch {
    // canvas 渲染错了别拖死整个组件
  }
}

export function create(rt, deps) {
  const { h, ref } = rt;

  return {
    name: "ChannelCards",
    props: { widget: { type: Object, required: true } },
    setup(props) {
      const beat = ref(0);
      const canvasRefs = new Map(); // slot id → canvas element（渲染函数里用）
      const history = new Map(); // slot id → [{t, v}] 环形缓冲

      function schedule() {
        const ms = deps.store.effectiveOf(props.widget, "refresh_ms") || 250;
        props.widget.lease.setTimeout(() => {
          beat.value += 1;
          schedule();
        }, ms);
      }
      schedule();

      // 历史维护：每档最多保留最近 10 秒的 RSSI 点
      function updateHistory(node) {
        if (!node || !node.channels) return;
        const now = Date.now();
        for (const [slotId, point] of node.channels) {
          if (point.rssi === null || point.rssi === undefined) continue;
          let buf = history.get(slotId);
          if (!buf) {
            buf = [];
            history.set(slotId, buf);
          }
          // 去重：和上一个值一样且在 200 ms 内，不追加
          const last = buf[buf.length - 1];
          if (!last || now - last.t > 200) buf.push({ t: now, v: point.rssi });
          // 截断：保留最近 10 s
          while (buf.length && now - buf[0].t > 10000) buf.shift();
        }
      }

      return () => {
        beat.value; // 心跳
        deps.signal.tick.value; // 选中变化也重画（换板 / 联动频道）

        const node = currentBoard(deps);
        updateHistory(node);

        const scope = deps.context.state;
        const state = dataState(deps, scope);
        const threshold = deps.store.effectiveOf(props.widget, "threshold_db");
        const linked = linkedSlot(deps);

        // 没有板子：空状态
        if (!node) {
          return h("div", { class: "channel-cards" }, [
            h("p", { class: "meta" }, [sourceBadges(rt, state.sources), " ", stateNote(state)]),
            empty(rt, "没有选中的板", "先到顶部「板」下拉挑一块，或从「接收机」面板直连一块"),
          ]);
        }

        // 每一档一个 tile
        const rows = [];
        // 优先按 scope.slot（联动档位），没联动就按 node.channels 全部
        const wanted = deps.store.effectiveOf(props.widget, "slots");
        const slotIds = wanted && wanted.length ? wanted : [...node.channels.keys()].sort((a, b) => a - b);
        const stale = node.frames === 0 || (Date.now() - (node.ts ?? 0)) > 2000;

        for (const id of slotIds) {
          const point = node.channels.get(id);
          if (!point) {
            // 配置里勾了但板没报这档：画占位 tile
            rows.push(
              h("div", { class: "cc cc--missing" }, [
                h("div", { class: "cc-key" }),
                h("div", { class: "cc-body" }, [
                  h("div", { class: "cc-name" }, `档位 ${id + 1}`),
                  h("div", { class: "cc-big" }, "—"),
                  h("div", { class: "cc-sub" }, "（板未报这档）"),
                ]),
              ])
            );
            continue;
          }
          // 频道名与频率
          const center = approxCenterMhz(node.loKhz, id);
          // 颜色：按档位号循环取调色板
          const palette = ["#ef4444", "#f97316", "#eab308", "#22c55e", "#14b8a6", "#3b82f6", "#8b5cf6", "#ec4899"];
          const color = palette[id % palette.length];
          // RSSI 大字：优先 EMA（更平滑）
          const level = point.rssiEma ?? point.rssi;
          const sig = point.flags & 1;
          const occ = sig && !(point.flags & 16); // CHF.NO_CENTROID = 16
          // 进度条：floor-10..floor+40 dB
          const floor = point.floor !== null && point.floor !== undefined ? point.floor : level - 30;
          const frac = Math.max(0, Math.min(1, (level - (floor - 10)) / 50));

          // 历史 sparkline
          let sparkCanvas = null;
          const past = history.get(id);
          const sparkId = `cc-spark-${id}`;
          sparkCanvas = h("canvas", {
            id: sparkId,
            class: "cc-spark",
            width: 160,
            height: 36,
            ref: (el) => {
              // 在 DOM 里拿到 canvas 之后异步画
              if (el) {
                requestAnimationFrame(() => sparkline(el, past, floor));
              }
            },
          });

          // badge
          const badges = badgesFor(point.flags, stale, point.peak !== null);

          rows.push(
            h(
              "div",
              {
                class: ["cc", sig ? "cc--signal" : null, stale ? "cc--stale" : null],
                style: { "--cc-color": color },
                title: `档位 ${id + 1}${center !== null ? ` · ${center.toFixed(0)} MHz` : ""}`,
              },
              [
                h("div", { class: "cc-key" }, String(id + 1)),
                h("div", { class: "cc-body" }, [
                  h("div", { class: "cc-row-top" }, [
                    h("div", { class: "cc-name" }, center !== null ? `${center.toFixed(0)} MHz` : `档位 ${id + 1}`),
                    h(
                      "div",
                      { class: "cc-badges" },
                      badges.map((b) => h("span", { class: [`badge`, b.cls] }, b.txt))
                    ),
                  ]),
                  h("div", { class: "cc-big-row" }, [
                    h("span", { class: "cc-big" }, level !== null && level !== undefined ? level.toFixed(1) : "—"),
                    h("span", { class: "cc-unit" }, "dBFS"),
                  ]),
                  h("div", { class: "cc-bar-wrap" }, [
                    h("div", { class: "cc-bar", style: { width: `${(frac * 100).toFixed(1)}%` } }),
                  ]),
                  h(
                    "div",
                    { class: "cc-kv" },
                    point.snr !== null && point.snr !== undefined
                      ? [
                          h("span", null, "SNR"),
                          h("span", null, `${point.snr.toFixed(1)} dB`),
                          point.floor !== null && point.floor !== undefined
                            ? [h("span", null, "底噪"), h("span", null, point.floor.toFixed(1))]
                            : null,
                          point.clearFloor !== null
                            ? [h("span", null, "clear"), h("span", null, point.clearFloor.toFixed(1))]
                            : null,
                          point.centroidOffHz !== null
                            ? [
                                h("span", null, "偏移"),
                                h(
                                  "span",
                                  null,
                                  occ ? `${point.centroidOffHz >= 0 ? "+" : ""}${(point.centroidOffHz / 1000).toFixed(0)} kHz` : "—"
                                ),
                              ]
                            : null,
                          point.obwLoHz !== null && point.obwHiHz !== null
                            ? [h("span", null, "OBW"), h("span", null, occ ? `${((point.obwHiHz - point.obwLoHz) / 1e6).toFixed(2)} MHz` : "—")]
                            : null,
                          point.peak !== null ? [h("span", null, "峰值"), h("span", null, point.peak.toFixed(1))] : null,
                        ].filter(Boolean)
                      : h("span", { class: "cc-sub" }, "（LEVELS 帧只有 RSSI/SNR）")
                  ),
                  sparkCanvas,
                ]),
              ]
            )
          );
        }

        return h("div", { class: "channel-cards" }, [
          h("p", { class: "meta" }, [
            sourceBadges(rt, state.sources),
            " ",
            statePill(rt, state),
            node.loKhz !== null && node.loKhz !== undefined ? h("span", null, ` · 帧 LO ${fmtKhzAsMhz(node.loKhz)}`) : null,
            ` · ${slotIds.length} 档`,
            linked !== null && linked !== undefined ? ` · 联动档位 ${linked}` : "",
          ]),
          h("div", { class: "cc-grid" }, rows),
        ]);
      };
    },
  };
}
