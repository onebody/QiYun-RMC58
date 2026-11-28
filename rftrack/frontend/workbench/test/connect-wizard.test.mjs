/**
 * 「连接节点」向导单测：对着假 `deps` 断言**它调了哪个动作、传了什么参数、画了哪几行**。
 *
 * 三条纪律在这里是指令性的，不是风格问题：
 * 1. 组件一次也不许碰 `deps.api`（写侧一律走 `actions`）——所以假 `api` 是个**取任何属性就抛**
 *    的 Proxy：碰了就红，靠不住"我看过代码了"。
 * 2. 会停 RotorHazard 计时的行必须先出二次确认块，确认之后才发 `allow_stops_rh=true`；
 *    不停计时的行直接连、第三参为 `false`。这是 R21 的前端那一半。
 * 3. 方式卡只是筛选：四张卡都在，选一张只改"列出哪些行"，不改连接语义。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { create } from "../components/connect-wizard.js";
import { clickNode, fakeRt, findByClass, textOf, walk } from "./support/vue-fixture.mjs";

const GW = 12;

const row = (ep, medium, extra = {}) => ({
  id: ep,
  ep,
  label: extra.label ?? ep,
  medium,
  stops_rh: medium === "uart-pl011",
  online: extra.online ?? true,
  link: extra.link ?? { state: "idle", holders: 0, readers: 0, suppressed: false },
});

const USB_IDLE = row("serial:/dev/widscan58-1", "usb-native", { label: "板 A" });
const USB_SUPPRESSED = row("serial:/dev/widscan58-2", "usb-native", {
  label: "板 B",
  link: { state: "idle", holders: 0, readers: 0, suppressed: true },
});
const UART_HELD = row("uart:/dev/ttyAMA0", "uart-pl011", {
  label: "计时板",
  link: { state: "background", holders: 1, readers: 0, suppressed: false },
});
const NODE_MANUAL = row("node:7", "node-ws", {
  label: "无线节点 7",
  link: { state: "manual", holders: 1, readers: 2, suppressed: false },
});
const ALL = [USB_IDLE, USB_SUPPRESSED, UART_HELD, NODE_MANUAL];

const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness(options = {}) {
  const calls = [];
  const results = {
    loadLinks: async () => ({ links: options.links ?? ALL }),
    connectLink: async (_gw, ep) => ({ gateway_id: GW, ep, ok: true, answered: true, reply: "INFO fw=0.6-dev" }),
    disconnectLink: async (_gw, ep) => ({ gateway_id: GW, ep, ok: true, suppressed: true, closed: true }),
    createRelay: async () => ({ relay_id: 88, name: "新位置" }),
    createGateway: async () => ({ gateway_id: 77, name: "桥 B" }),
    selectGateway: async () => undefined,
    closeConnect: async () => undefined,
    ...(options.results || {}),
  };
  const actions = new Proxy({}, {
    get(_target, name) {
      if (typeof name !== "string") return undefined;
      return async (...args) => {
        calls.push({ name, args });
        return results[name] ? results[name](...args) : undefined;
      };
    },
  });
  const store = {
    describe: (error) => ({
      reason: error.reason || "unknown",
      message: error.message || error.reason || String(error),
    }),
  };
  const context = {
    state: {
      gatewayId: options.gatewayId === undefined ? GW : options.gatewayId,
      relayId: options.relayId === undefined ? 20 : options.relayId,
      siteId: options.siteId ?? 1,
      nodes: options.nodes ?? [],
    },
  };
  let bumps = 0;
  const signal = { tick: { value: 0 }, bump: () => { bumps += 1; } };
  // 碰它就抛：这条判据靠这个 Proxy 自证，不靠人读代码。
  const api = new Proxy({}, {
    get(_target, name) {
      throw new Error(`向导不许直接碰 api.${String(name)}：写侧一律走 actions`);
    },
  });
  const deps = { store, context, live: {}, actions, signal, registry: {}, api };
  const rt = fakeRt();
  const component = create(rt, deps);
  const tree = component.setup({ open: options.open ?? true, links: options.links ?? ALL });
  return {
    rt, deps, calls, results, context, tree,
    bumps: () => bumps,
    node: tree(),
  };
}

/** 在一棵（子）树里按 `data-ep` 找那一行。 */
const rowOf = (root, ep) => {
  const found = walk(root).filter((node) => node.props && node.props["data-ep"] === ep);
  assert.equal(found.length, 1, `行 ${ep} 应该恰好出现一次，实际 ${found.length} 次`);
  return found[0];
};

const wayCard = (root, way) => {
  const found = walk(root).filter((node) => node.props && node.props["data-way"] === way && node.tag === "button");
  assert.equal(found.length, 1, `方式卡 ${way} 应该恰好一张`);
  return found[0];
};

/** 输入框没有 onClick，`clickNode` 用不上：直接喂 onInput。 */
function typeInto(root, placeholder, value) {
  const input = walk(root).find((node) => node.tag === "input" && node.props.placeholder === placeholder);
  assert.ok(input, `没找到占位符为「${placeholder}」的输入框`);
  input.props.onInput({ target: { value } });
}

async function pick(view, way) {
  wayCard(view.tree(), way).props.onClick({ target: {}, stopPropagation() {}, preventDefault() {} });
  await settle();
  await settle();
  return view.tree();
}

// --- 判据 ---------------------------------------------------------------------

test("没打开就什么都不画：模态不许在关着的时候占一棵树", () => {
  const view = harness({ open: false });
  assert.equal(view.node, null);
});

test("四张方式卡都在，UART 那张自己说清会停计时", async () => {
  const view = harness();
  const ways = findByClass(view.node, "way-card").map((node) => node.props["data-way"]);
  assert.deepEqual(ways, ["usb", "uart", "relay", "manual"]);
  assert.match(textOf(wayCard(view.node, "uart")), /会停 RotorHazard 计时/);
  assert.match(textOf(wayCard(view.node, "relay")), /另一台机器上的板/);
  // 还没选方式时不许先把端点表拉一遍：那是"点开向导就发请求"，窄网下白等一次。
  assert.deepEqual(view.calls, []);
});

test("选一张卡就拉一次端点表，并且只列这一类介质的行", async () => {
  const view = harness({ links: ALL });
  const node = await pick(view, "usb");
  assert.deepEqual(view.calls[0], { name: "loadLinks", args: [GW] });
  const eps = findByClass(node, "link-row").map((item) => item.props["data-ep"]);
  assert.deepEqual(eps, [USB_IDLE.ep, USB_SUPPRESSED.ep], "uart-pl011 与 node-ws 的行不许混进 USB 页");
  assert.equal(wayCard(node, "usb").props.class.includes("is-current"), true);
});

test("每一行说的是链路状态的人话，并带上持有者/读者数", async () => {
  const view = harness({ links: ALL });
  let node = await pick(view, "usb");
  assert.match(textOf(rowOf(node, USB_IDLE.ep)), /未连接 · 0 持有 · 0 读者/);
  // 手动断开过的板子要看得出"是人断的"，否则运营者会以为板子掉了。
  assert.match(textOf(rowOf(node, USB_SUPPRESSED.ep)), /未连接（已手动断开）/);
  assert.equal(rowOf(node, USB_SUPPRESSED.ep).props["data-state"], "idle");

  node = await pick(view, "uart");
  assert.match(textOf(rowOf(node, UART_HELD.ep)), /后台持有 · 1 持有 · 0 读者/);

  node = await pick(view, "relay");
  assert.match(textOf(rowOf(node, NODE_MANUAL.ep)), /手动连接 · 1 持有 · 2 读者/);
});

test("不停计时的行直接连，第三参是 false", async () => {
  const view = harness({ links: ALL });
  const node = await pick(view, "usb");
  clickNode(rowOf(node, USB_IDLE.ep), (item) => item.tag === "button" && textOf(item) === "连接");
  await settle();
  await settle();
  assert.deepEqual(view.calls.at(-1), { name: "connectLink", args: [GW, USB_IDLE.ep, false] });
  assert.equal(view.bumps() > 0, true, "改完要 bump：不 bump 页面就停在旧状态上");
  // 连上之后把后端那句话显示出来，操作员才知道板子答没答
  assert.match(textOf(view.tree()), /板子答了：INFO fw=0\.6-dev/);
});

test("会停计时的行先出确认块，确认之后才带 allow_stops_rh=true", async () => {
  const view = harness({ links: [row("uart:/dev/ttyAMA0", "uart-pl011", { label: "计时板" })] });
  const node = await pick(view, "uart");
  const target = rowOf(node, "uart:/dev/ttyAMA0");
  assert.match(textOf(target), /连它会停掉这台接入机的 RotorHazard 计时/);

  clickNode(target, (item) => item.tag === "button" && textOf(item) === "连接");
  await settle();
  // 硬判据：确认之前**一次都没调** connectLink。先连再问等于先停计时再道歉（R21）。
  assert.deepEqual(view.calls.filter((call) => call.name === "connectLink"), []);
  const confirming = view.tree();
  const block = findByClass(confirming, "confirm-block");
  assert.equal(block.length, 1);
  assert.equal(block[0].props["data-confirm"], "uart:/dev/ttyAMA0");

  clickNode(block[0], (item) => item.tag === "button" && textOf(item) === "我已知道会停计时，继续连接");
  await settle();
  await settle();
  assert.deepEqual(view.calls.at(-1), { name: "connectLink", args: [GW, "uart:/dev/ttyAMA0", true] });
});

test("确认块可以「算了」：撤回之后不发任何写请求", async () => {
  const view = harness({ links: [row("uart:/dev/ttyAMA0", "uart-pl011")] });
  let node = await pick(view, "uart");
  // 一律带 `tag === "button"`：包着按钮的 `link-actions` 容器 textOf 与按钮一模一样，
  // 不加这一条会点到容器上（它没有 onClick），报出来的却是"点不动"。
  clickNode(rowOf(node, "uart:/dev/ttyAMA0"), (item) => item.tag === "button" && textOf(item) === "连接");
  await settle();
  node = view.tree();
  clickNode(findByClass(node, "confirm-block")[0], (item) => item.tag === "button" && textOf(item) === "算了");
  await settle();
  assert.equal(findByClass(view.tree(), "confirm-block").length, 0);
  assert.deepEqual(view.calls.filter((call) => call.name === "connectLink"), []);
});

test("断开按钮只在有链路时出现，点了调 disconnectLink", async () => {
  const view = harness({ links: ALL });
  let node = await pick(view, "uart");
  const held = rowOf(node, UART_HELD.ep);
  const buttons = (root, text) => walk(root).filter((item) => item.tag === "button" && textOf(item) === text);
  assert.equal(buttons(held, "断开").length, 1);
  assert.equal(buttons(held, "连接").length, 0, "已经握着就不该再给一颗「连接」");
  clickNode(held, (item) => item.tag === "button" && textOf(item) === "断开");
  await settle();
  await settle();
  assert.deepEqual(view.calls.at(-1), { name: "disconnectLink", args: [GW, UART_HELD.ep] });
  assert.match(textOf(view.tree()), /已断开 · 上游关掉了，串口交还给了桥 · 自动收养已暂停/);

  node = await pick(view, "usb");
  const idle = rowOf(node, USB_IDLE.ep);
  assert.equal(walk(idle).filter((item) => textOf(item) === "断开").length, 0, "未连接没有可断的东西");
  // 手动断开过的行，按钮文案是「重新连接」——它做的事一样，但说清了这是第二次
  assert.equal(textOf(walk(rowOf(node, USB_SUPPRESSED.ep)).find((item) => item.tag === "button")), "重新连接");
});

test("动作抛错就地显示 describe() 的人话与 reason，不借 notice", async () => {
  const view = harness({
    links: ALL,
    results: {
      connectLink: async () => {
        const error = new Error("这块板走串口三线，连上会停计时");
        error.reason = "stops_rh_unconfirmed";
        throw error;
      },
    },
  });
  const node = await pick(view, "usb");
  clickNode(rowOf(node, USB_IDLE.ep), (item) => item.tag === "button" && textOf(item) === "连接");
  await settle();
  await settle();
  const lines = findByClass(view.tree(), "probe-line--bad");
  assert.equal(lines.length, 1);
  assert.equal(lines[0].props["data-reason"], "stops_rh_unconfirmed");
  assert.match(textOf(lines[0]), /连上会停计时/);
});

test("手动登记接入机：建完就切过去列它的端点，不用人再去找", async () => {
  const view = harness({ links: ALL, relayId: 20 });
  let node = await pick(view, "manual");
  assert.equal(findByClass(node, "wizard-block").length, 1);
  assert.equal(view.calls.filter((call) => call.name === "createGateway").length, 0);

  typeInto(node, "接入机名，如 桥 B", "桥 B");
  typeInto(node, "base_url，如 http://192.168.99.50:8080", "http://127.0.0.1:8011");
  node = view.tree();
  clickNode(node, (item) => item.tag === "button" && textOf(item) === "登记并列端点");
  await settle();
  await settle();
  await settle();
  const names = view.calls.map((call) => call.name);
  assert.deepEqual(names, ["createGateway", "selectGateway", "loadLinks"]);
  assert.deepEqual(view.calls[0].args, [{ relay_id: 20, name: "桥 B", base_url: "http://127.0.0.1:8011" }]);
  assert.deepEqual(view.calls[1].args, [77]);
  assert.deepEqual(view.calls[2].args, [77]);
  // 登记完自动落到 USB 那一类：向导的下一步是"接着连"
  assert.equal(wayCard(view.tree(), "usb").props.class.includes("is-current"), true);
});

test("没选位置时，手动登记会先建位置（顺序不能倒：后端会 404）", async () => {
  const view = harness({ links: [], relayId: null });
  const node = await pick(view, "manual");
  typeInto(node, "位置名（当前没选位置，会顺手建一个）", "新看台");
  typeInto(node, "接入机名，如 桥 B", "桥 C");
  clickNode(view.tree(), (item) => item.tag === "button" && textOf(item) === "登记并列端点");
  await settle();
  await settle();
  await settle();
  assert.deepEqual(view.calls.map((call) => call.name), ["createRelay", "createGateway", "selectGateway", "loadLinks"]);
  assert.deepEqual(view.calls[0].args, [{ site_id: 1, name: "新看台" }]);
  assert.deepEqual(view.calls[1].args, [{ relay_id: 88, name: "桥 C", base_url: null }]);
});

test("接入机名空着就就地拦下，不发请求", async () => {
  const view = harness({ links: [] });
  const node = await pick(view, "manual");
  clickNode(node, (item) => item.tag === "button" && textOf(item) === "登记并列端点");
  await settle();
  assert.deepEqual(view.calls.filter((call) => call.name === "createGateway"), []);
  const lines = findByClass(view.tree(), "probe-line--bad");
  assert.equal(lines[0].props["data-reason"], "local");
  assert.match(textOf(lines[0]), /接入机名先填上/);
});

test("没选接入机时不装死：说清要先选一台，也不发请求", async () => {
  const view = harness({ gatewayId: null, links: ALL });
  const node = await pick(view, "usb");
  assert.match(textOf(node), /还没有选中的接入机/);
  assert.deepEqual(view.calls, [], "没有 gateway 就没有可问的桥：一次请求都不该发");
  assert.equal(findByClass(node, "link-row").length, 0);
});

test("桥说端点不在线：连接按钮禁用，但行还在（拔走的板也要看得见）", async () => {
  const offline = row("serial:/dev/gone", "usb-native", { label: "拔走的板", online: false });
  const view = harness({ links: [offline] });
  const node = await pick(view, "usb");
  const target = rowOf(node, offline.ep);
  assert.match(textOf(target), /桥说它不在线/);
  const button = walk(target).find((item) => item.tag === "button" && textOf(item) === "连接");
  assert.equal(button.props.disabled, true);
});

test("桥离线仍列出当前接入机已知 USB，并标明暂不可连", async () => {
  const known = {
    node_id: 91,
    gateway_id: GW,
    display_name: "cu.usbmodem1101",
    transport: { kind: "usb-native", addr: "/dev/cu.usbmodem1101" },
    status: "lost",
  };
  const view = harness({
    links: [],
    nodes: [known],
    results: {
      loadLinks: async () => {
        const error = new Error("接入机桥不可达");
        error.reason = "refused";
        throw error;
      },
    },
  });
  const node = await pick(view, "usb");
  const target = rowOf(node, "serial:/dev/cu.usbmodem1101");
  assert.match(textOf(target), /cu\.usbmodem1101/);
  assert.match(textOf(target), /已知设备/);
  assert.match(textOf(target), /暂不可连/);
  const button = walk(target).find((item) => item.tag === "button" && textOf(item) === "连接");
  assert.equal(button.props.disabled, true);
});

test("桥实时端点优先，同一 USB 不再重复显示已知行", async () => {
  const known = {
    node_id: 91,
    gateway_id: GW,
    display_name: "旧名字",
    transport: { kind: "usb-native", addr: "/dev/widscan58-1" },
    status: "active",
  };
  const view = harness({ links: [USB_IDLE], nodes: [known] });
  const node = await pick(view, "usb");
  const rows = findByClass(node, "link-row");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].props["data-ep"], USB_IDLE.ep);
  assert.doesNotMatch(textOf(rows[0]), /已知设备/);
});

test("手动输入设备路径后生成 serial 候选，并仍走 connectLink", async () => {
  const view = harness({ links: [] });
  let node = await pick(view, "usb");
  typeInto(node, "设备路径，如 /dev/cu.usbmodem1101", "/dev/cu.usbmanual");
  node = view.tree();
  clickNode(node, (item) => item.tag === "button" && textOf(item) === "加入列表");
  await settle();
  node = view.tree();
  const target = rowOf(node, "serial:/dev/cu.usbmanual");
  assert.match(textOf(target), /手动路径/);
  clickNode(target, (item) => item.tag === "button" && textOf(item) === "连接");
  await settle();
  await settle();
  assert.deepEqual(view.calls.at(-1), {
    name: "connectLink",
    args: [GW, "serial:/dev/cu.usbmanual", false],
  });
});

test("手动路径不是 /dev 绝对路径时就地拦下", async () => {
  const view = harness({ links: [] });
  let node = await pick(view, "usb");
  typeInto(node, "设备路径，如 /dev/cu.usbmodem1101", "cu.usbmodem1101");
  node = view.tree();
  clickNode(node, (item) => item.tag === "button" && textOf(item) === "加入列表");
  await settle();
  assert.equal(findByClass(view.tree(), "link-row").length, 0);
  const lines = findByClass(view.tree(), "probe-line--bad");
  assert.equal(lines[0].props["data-reason"], "local");
  assert.match(textOf(lines[0]), /完整设备路径/);
  assert.deepEqual(view.calls.filter((call) => call.name === "connectLink"), []);
});

test("手动路径与已有端点重复时不生成第二行", async () => {
  const view = harness({ links: [USB_IDLE] });
  let node = await pick(view, "usb");
  typeInto(node, "设备路径，如 /dev/cu.usbmodem1101", "/dev/widscan58-1");
  node = view.tree();
  clickNode(node, (item) => item.tag === "button" && textOf(item) === "加入列表");
  await settle();
  assert.equal(findByClass(view.tree(), "link-row").length, 1);
  const lines = findByClass(view.tree(), "probe-line--bad");
  assert.equal(lines[0].props["data-reason"], "local");
  assert.match(textOf(lines[0]), /已经在列表里/);
});

test("关闭按钮走 actions.closeConnect：模态的开合是 app.js 的状态，不是组件自己的", async () => {
  const view = harness();
  clickNode(view.node, (item) => item.tag === "button" && textOf(item) === "关闭");
  await settle();
  assert.deepEqual(view.calls, [{ name: "closeConnect", args: [] }]);
});

test("deps.api 是那个「碰了就抛」的 Proxy：以上所有用例绿着，就等于写侧一次没绕过 actions", () => {
  const view = harness();
  assert.throws(() => view.deps.api.gatewayLinks, /不许直接碰 api/);
});
