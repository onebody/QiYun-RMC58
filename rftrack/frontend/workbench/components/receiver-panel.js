/**
 * 接收机连接面板：工作台顶部「接收机」入口打开的那一块。
 *
 * 它做三件事，正好对应「直连板子」这个需求的三个用途：
 * 1. **设备管理**：发现/连接/断开、看型号与固件版本、看串口与收发计数。
 * 2. **模式切换**：扫描模式（`PROTOCOL MONITOR`）/ 计圈模式（`PROTOCOL RH`），以及
 *    量测口径 FULL/RSSI/SNR 与 5.8 GHz 频段选择（下发 `CHANNELS`）。
 * 3. **数据源确认**：连上后这里每个频道都有读数，同时数据被喂进 `live`，其余实时组件
 *    只要在「板」里选中「本地接收机」就能看到同样的帧。
 *
 * 面板不认识 Web Serial 细节——连接与协议都在 `serial-link.js`，这里只画。
 */

import { BANDS } from "../serial-link.js?v=20261126d";
import { fmtDb } from "./parts.js";

export const plugin_id = "receiver-panel";

export function create(rt, deps) {
  const { h, ref } = rt;

  return {
    name: "ReceiverPanel",
    setup() {
      const busy = ref(false);

      async function run(fn) {
        if (busy.value) return;
        busy.value = true;
        try {
          await fn();
        } catch (error) {
          deps.boardLink.state.error = String(error && error.message ? error.message : error);
        } finally {
          busy.value = false;
          deps.signal.bump();
        }
      }

      const btn = (label, onClick, { primary = false, disabled = false, active = false } = {}) =>
        h(
          "button",
          {
            type: "button",
            class: ["btn", primary ? "btn--primary" : null, active ? "btn--active" : null],
            disabled: disabled || busy.value,
            onClick,
          },
          label
        );

      return () => {
        deps.signal.tick.value;
        const link = deps.boardLink;
        const s = link.state;
        const open = s.status === "open";

        const statusText =
          s.status === "open"
            ? `已连接 · ${s.portLabel || "USB 串口"}`
            : s.status === "connecting"
            ? "连接中…"
            : s.status === "error"
            ? `未连接 · ${s.error || "出错"}`
            : "未连接";

        const head = h("div", { class: "rp-head" }, [
          h("strong", null, "接收机直连"),
          h("span", { class: ["rp-status", open ? "is-open" : s.status === "error" ? "is-error" : ""] }, statusText),
          h("span", { class: "spacer" }),
          btn("关闭", () => deps.receiver.close(), { disabled: false }),
        ]);

        if (!s.supported) {
          return h("section", { class: "receiver-panel" }, [
            head,
            h("p", { class: "rp-note rp-note--warn" }, [
              "此浏览器不支持 Web Serial。请用 Chrome / Edge / Opera，并通过 ",
              h("code", null, "https"),
              " 或 ",
              h("code", null, "localhost"),
              " 打开工作台。",
            ]),
          ]);
        }

        const connectRow = h("div", { class: "rp-row" }, [
          open
            ? btn("断开", () => run(() => deps.receiver.disconnect()), {})
            : btn("连接接收机", () => run(() => deps.receiver.connect()), { primary: true }),
          open ? btn("刷新设备信息", () => run(async () => { await link.requestProfile(); await link.requestStatus(); }), {}) : null,
          h("span", { class: "rp-meta" }, `帧 ${s.frames} · ${s.bytes} B${s.crcErrors ? ` · CRC 错 ${s.crcErrors}` : ""}`),
        ]);

        const info = s.info
          ? h("p", { class: "rp-meta" }, [
              `${s.info.model || "widscan58"}`,
              s.info.firmware ? ` · 固件 ${s.info.firmware}` : "",
              s.info.version ? ` · ${s.info.version}` : "",
              s.info.simulated ? " · 模拟固件" : "",
            ])
          : null;

        const protocolRow = h("div", { class: "rp-row" }, [
          h("span", { class: "rp-label" }, "模式"),
          btn("扫描", () => run(() => link.setProtocol("MONITOR")), { disabled: !open, active: s.protocol === "MONITOR" }),
          btn("计圈", () => run(() => link.setProtocol("RH")), { disabled: !open, active: s.protocol === "RH" }),
          h("span", { class: "rp-meta" }, s.protocol ? `当前：${s.protocol}` : "当前：未知"),
        ]);

        const metricsRow = h("div", { class: "rp-row" }, [
          h("span", { class: "rp-label" }, "量测"),
          ...["FULL", "RSSI", "SNR"].map((mode) =>
            btn(mode, () => run(() => link.setMetrics(mode)), { disabled: !open, active: s.metricsMode === mode })
          ),
        ]);

        const bandRow = h("div", { class: "rp-row" }, [
          h("span", { class: "rp-label" }, "频段"),
          ...BANDS.map((band) => btn(band.letter, () => run(() => link.requestBand(band.letter)), { disabled: !open })),
        ]);

        const channels = s.profile && Array.isArray(s.profile.channels) ? s.profile.channels : [];
        const channelList = channels.length
          ? h(
              "ul",
              { class: "rp-channels" },
              channels.map((ch) => {
                const point = s.channels.get(ch.id);
                const mhz = ch.khz ? Math.round(ch.khz / 1000) : null;
                return h("li", { class: "rp-channel" }, [
                  h("span", { class: "rp-ch-name" }, ch.name || `CH${ch.id + 1}`),
                  h("span", { class: "rp-ch-mhz" }, mhz === null ? "" : `${mhz} MHz`),
                  h("span", { class: ["rp-ch-db", point ? "is-live" : ""] }, point ? `${fmtDb(point.rssi)} dBFS` : "—"),
                ]);
              })
            )
          : null;

        const logLines = s.log.slice(-10).reverse();

        return h("section", { class: "receiver-panel" }, [
          head,
          connectRow,
          info,
          protocolRow,
          metricsRow,
          bandRow,
          channelList,
          h("div", { class: "rp-log" }, logLines.length ? logLines.map((entry) => h("div", { class: ["rp-log-line", `is-${entry.tone}`] }, entry.text)) : h("div", { class: "rp-log-line" }, "（还没有串口日志）")),
          h("p", { class: "rp-note" }, "连接后工作台会多出一块「本地接收机」板，选中它，多频道矩阵/单频道详情/综合电平分线读的就是这台板子的实时帧。"),
        ]);
      };
    },
  };
}
