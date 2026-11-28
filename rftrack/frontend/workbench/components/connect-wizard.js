/**
 * 「连接节点」向导：全局模态，**不是注册表格子**——它不占栅格、不进布局、没有 `needs`，
 * 由 `app.js` 的根渲染直接挂出来（`h(ConnectWizard, {open, links})`）。
 *
 * 四张方式卡只是**筛选**，不是四条实现路径：端点表是桥给的（`GET …/links`），
 * 每行自带 `medium`，卡的作用是把"我手上这块板是怎么接的"翻译成一次过滤。这样
 * 新增一种介质只会在列表里多一行，不需要这里再多一张卡。
 *
 * 纪律与 `site-tree.js` 同一条：只调 `deps.actions.*`，一次也不碰 `deps.api` 的写口
 * （测试给一个会抛的假 `api`，碰了就红）；错误就地显示 `store.describe()` 的人话。
 *
 * 会停 RotorHazard 计时的介质（`stops_rh`，今天只有 `uart-pl011`）必须二次确认：
 * 后端也认这一条（不带 `allow_stops_rh=true` 就 409，而且是在开上游**之前**判），
 * 前端这一层是给操作员看的人话，不是唯一的闸门。
 */

export function create(rt, deps) {
  const { h, ref } = rt;

  return {
    name: "ConnectWizard",
    props: {
      open: { type: Boolean, default: false },
      links: { type: Array, default: () => [] },
    },
    setup(props) {
      const way = ref(null);
      const busy = ref(false);
      const error = ref(null);
      const confirmEp = ref(null);
      const last = ref(null);
      const relayName = ref("");
      const gwName = ref("");
      const gwUrl = ref("");
      const usbPath = ref("");
      const usbCandidate = ref(null);

      async function run(fn) {
        if (busy.value) return;
        busy.value = true;
        error.value = null;
        try {
          await fn();
        } catch (caught) {
          error.value = deps.store.describe(caught);
        }
        busy.value = false;
        deps.signal.bump();
      }

      const gatewayId = () => deps.context.state.gatewayId;

      function usbRows() {
        const live = (props.links || []).filter((row) => row.medium === "usb-native");
        const seen = new Set(live.map((row) => row.ep));
        const known = (deps.context.state.nodes || [])
          .filter((node) => node.gateway_id === gatewayId() && node.transport?.kind === "usb-native" && node.transport.addr)
          .map((node) => {
            const ep = `serial:${node.transport.addr}`;
            return {
              id: ep,
              ep,
              label: node.display_name || ep,
              path: node.transport.addr,
              medium: "usb-native",
              stops_rh: false,
              online: false,
              known_only: true,
              link: { state: "idle", holders: 0, readers: 0, suppressed: false },
            };
          })
          .filter((row) => {
            if (seen.has(row.ep)) return false;
            seen.add(row.ep);
            return true;
          });
        if (usbCandidate.value && !seen.has(usbCandidate.value.ep)) {
          known.push(usbCandidate.value);
          seen.add(usbCandidate.value.ep);
        }
        return live.concat(known);
      }

      function addManualUsb() {
        const path = usbPath.value.trim();
        if (!path.startsWith("/dev/") || /\s/.test(path)) {
          error.value = { reason: "local", message: "填写完整设备路径，如 /dev/cu.usbmodem1101" };
          deps.signal.bump();
          return;
        }
        const ep = `serial:${path}`;
        if (usbRows().some((row) => row.ep === ep)) {
          error.value = { reason: "local", message: "这个设备已经在列表里，不用重复添加" };
          deps.signal.bump();
          return;
        }
        error.value = null;
        usbCandidate.value = {
          id: ep,
          ep,
          label: path,
          path,
          medium: "usb-native",
          stops_rh: false,
          manual: true,
          link: { state: "idle", holders: 0, readers: 0, suppressed: false },
        };
        deps.signal.bump();
      }

      async function pickWay(def) {
        way.value = def.way;
        confirmEp.value = null;
        last.value = null;
        if (def.medium === null) return; // 手动登记那一格先填表，还没有接入机可问
        if (!gatewayId()) return;
        await run(() => deps.actions.loadLinks(gatewayId()));
      }

      async function connect(row, allowStopsRh) {
        confirmEp.value = null;
        await run(async () => {
          last.value = await deps.actions.connectLink(gatewayId(), row.ep, allowStopsRh);
          if (row.manual) {
            usbCandidate.value = null;
            usbPath.value = "";
          }
        });
      }

      async function disconnect(row) {
        confirmEp.value = null;
        await run(async () => {
          last.value = await deps.actions.disconnectLink(gatewayId(), row.ep);
        });
      }

      async function registerGateway() {
        const name = gwName.value.trim();
        if (!name) {
          error.value = { reason: "local", message: "接入机名先填上" };
          return;
        }
        await run(async () => {
          let relayId = deps.context.state.relayId;
          if (!relayId) {
            const relay = await deps.actions.createRelay({
              site_id: deps.context.state.siteId,
              name: relayName.value.trim() || name,
            });
            relayId = relay.relay_id;
          }
          const created = await deps.actions.createGateway({
            relay_id: relayId,
            name,
            base_url: gwUrl.value.trim() || null,
          });
          gwName.value = "";
          gwUrl.value = "";
          relayName.value = "";
          // 登记完就切过去列它的端点：向导的意义是"接着连"，不是"建完自己去找"。
          await deps.actions.selectGateway(created.gateway_id);
          way.value = "usb";
          await deps.actions.loadLinks(created.gateway_id);
        });
      }

      function stateWord(link) {
        if (link.state === "manual") return "手动连接";
        if (link.state === "background") return "后台持有";
        return link.suppressed ? "未连接（已手动断开）" : "未连接";
      }

      function errorLine() {
        return error.value
          ? h("p", { class: "probe-line probe-line--bad", "data-reason": error.value.reason }, error.value.message)
          : null;
      }

      function lastLine() {
        if (!last.value) return null;
        if (last.value.ep === undefined && last.value.closed === undefined) return null;
        const text = last.value.closed !== undefined
          ? `已断开 · ${last.value.closed ? "上游关掉了，串口交还给了桥" : "本来就没握着"}${last.value.suppressed ? " · 自动收养已暂停" : ""}`
          : `已连接 · ${last.value.answered ? `板子答了：${last.value.reply}` : "板子没答 INFO（可能在 RH 模式），链路是通的"}`;
        return h("p", { class: "probe-line probe-line--ok", "data-last": "1" }, text);
      }

      function wayCards() {
        return h("div", { class: "way-grid" }, WAYS.map((def) =>
          h("button", {
            class: ["way-card", way.value === def.way ? "is-current" : null, def.warn ? "way-card--warn" : null],
            type: "button",
            "data-way": def.way,
            disabled: busy.value,
            onClick: () => pickWay(def),
          }, [
            h("span", { class: "way-title" }, def.title),
            h("span", { class: def.warn ? "warn" : "muted" }, def.note),
          ])
        ));
      }

      function linkRow(row) {
        const link = row.link || { state: "idle", holders: 0, readers: 0, suppressed: false };
        const idle = link.state === "idle";
        const asking = confirmEp.value === row.ep;
        const stateText = row.known_only
          ? "已知设备 · 暂不可连"
          : row.manual
            ? "手动路径 · 待桥核对"
            : `${stateWord(link)} · ${link.holders} 持有 · ${link.readers} 读者`;
        return h("div", { class: "link-row", "data-ep": row.ep, "data-state": link.state, "data-source": row.known_only ? "known" : row.manual ? "manual" : "live" }, [
          h("div", { class: "link-main" }, [
            h("span", { class: "tree-name" }, row.label || row.ep),
            h("span", { class: "muted" }, row.ep),
            h("span", { class: `chip chip--${row.medium || "unknown"}` }, MEDIUM_TEXT[row.medium] || row.medium || "未知介质"),
            h("span", { class: `chip chip--link-${link.state}` }, stateText),
            row.online === false && !row.known_only ? h("span", { class: "chip chip--unreachable" }, "桥说它不在线") : null,
            row.stops_rh ? h("span", { class: "warn" }, "连它会停掉这台接入机的 RotorHazard 计时") : null,
          ]),
          h("div", { class: "link-actions" }, [
            idle
              ? h("button", {
                  class: "btn",
                  type: "button",
                  disabled: busy.value || row.online === false,
                  onClick: () => (row.stops_rh ? (confirmEp.value = row.ep) : connect(row, false)),
                }, link.suppressed ? "重新连接" : "连接")
              : h("button", {
                  class: "btn btn--danger",
                  type: "button",
                  disabled: busy.value,
                  onClick: () => disconnect(row),
                }, "断开"),
          ]),
          asking
            ? h("div", { class: "confirm-block", "data-confirm": row.ep }, [
                h("p", { class: "warn" }, "这块板走串口三线：连上它，这台接入机的 RotorHazard 计时会停。"),
                h("button", {
                  class: "btn btn--danger",
                  type: "button",
                  disabled: busy.value,
                  onClick: () => connect(row, true),
                }, "我已知道会停计时，继续连接"),
                h("button", { class: "btn", type: "button", disabled: busy.value, onClick: () => { confirmEp.value = null; deps.signal.bump(); } }, "算了"),
              ])
            : null,
        ]);
      }

      function targets() {
        const def = WAYS.find((row) => row.way === way.value);
        if (!def) return h("p", { class: "meta" }, "先选一种接入方式：卡片只是筛选，端点表由桥现给。");
        if (def.medium === null) return manualForm();
        if (!gatewayId()) {
          return h("p", { class: "meta" }, "左边树上还没有选中的接入机：先选一台，或走「手动登记接入机」。");
        }
        const rows = def.way === "usb"
          ? usbRows()
          : (props.links || []).filter((row) => row.medium === def.medium);
        return h("div", { class: "link-list", "data-way": def.way }, [
          h("div", { class: "wizard-row" }, [
            h("p", { class: "meta" }, `${def.title} · ${rows.length} 个目标（桥实时端点 + 已知 USB）`),
            h("button", { class: "btn", type: "button", disabled: busy.value, onClick: () => run(() => deps.actions.loadLinks(gatewayId())) }, "刷新"),
          ]),
          rows.length
            ? rows.map(linkRow)
            : h("p", { class: "meta" }, "这一类下面没有目标。板子没插、桥没起、或者它属于另一种接入方式。"),
          def.way === "usb" ? manualUsbForm() : null,
        ]);
      }

      function manualUsbForm() {
        return h("fieldset", { class: "wizard-block", disabled: busy.value }, [
          h("legend", null, "手动设备路径"),
          h("div", { class: "wizard-row" }, [
            h("input", {
              class: "wizard-input",
              placeholder: "设备路径，如 /dev/cu.usbmodem1101",
              value: usbPath.value,
              onInput: (e) => { usbPath.value = e.target.value; },
            }),
            h("button", { class: "btn", type: "button", disabled: busy.value, onClick: addManualUsb }, "加入列表"),
          ]),
          h("p", { class: "meta" }, "用于桥没自动列出、但你知道设备路径的情况；连接时仍由桥实时核对。"),
        ]);
      }

      function manualForm() {
        return h("fieldset", { class: "wizard-block", disabled: busy.value }, [
          h("legend", null, "手动登记接入机"),
          h("div", { class: "wizard-row" }, [
            deps.context.state.relayId
              ? null
              : h("input", {
                  class: "wizard-input",
                  placeholder: "位置名（当前没选位置，会顺手建一个）",
                  value: relayName.value,
                  onInput: (e) => { relayName.value = e.target.value; },
                }),
            h("input", {
              class: "wizard-input",
              placeholder: "接入机名，如 桥 B",
              value: gwName.value,
              onInput: (e) => { gwName.value = e.target.value; },
            }),
            h("input", {
              class: "wizard-input",
              placeholder: "base_url，如 http://192.168.99.50:8080",
              value: gwUrl.value,
              onInput: (e) => { gwUrl.value = e.target.value; },
            }),
            h("button", { class: "btn", type: "button", disabled: busy.value, onClick: registerGateway }, "登记并列端点"),
          ]),
          h("p", { class: "meta" }, "地址只收局域网；登记完自动切到它，按 USB 那一类先列一遍端点。"),
        ]);
      }

      return () => {
        deps.signal.tick.value;
        if (!props.open) return null;
        return h("div", { class: "modal-mask" }, [
          h("div", { class: "modal", role: "dialog", "aria-label": "连接节点" }, [
            h("div", { class: "modal-head" }, [
              h("h2", null, "连接节点"),
              h("button", { class: "btn", type: "button", onClick: () => deps.actions.closeConnect() }, "关闭"),
            ]),
            h("p", { class: "meta" }, "连接与断开都是真改链路：断开会把串口交还给桥（RotorHazard 随即起来），并且不再被自动收养。"),
            errorLine(),
            lastLine(),
            wayCards(),
            targets(),
          ]),
        ]);
      };
    },
  };
}

const WAYS = [
  { way: "usb", medium: "usb-native", title: "USB 直连", note: "板子插在这台接入机上" },
  { way: "uart", medium: "uart-pl011", title: "串口三线", note: "会停 RotorHazard 计时", warn: true },
  { way: "relay", medium: "node-ws", title: "无线中继节点", note: "另一台机器上的板，走 WebSocket" },
  { way: "manual", medium: null, title: "手动登记接入机", note: "先登记一台接入机，再列它的端点" },
];

const MEDIUM_TEXT = {
  "usb-native": "USB 直连",
  "uart-pl011": "串口三线",
  "node-ws": "无线中继节点",
};
