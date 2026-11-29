// Serves the built page (dist/) over http on the LAN, so a phone or laptop can
// open it from a plain http address. This is what lets the page read an
// http:// RotorHazard server: an https page (GitHub Pages) is blocked by the
// browser's mixed-content rules before the request leaves the tab.
// It can also bridge boards to connected pages over a WebSocket, for browsers
// without Web Serial, and switch the board between scanning and RotorHazard by
// starting/stopping the RH server (the firmware gives the radio back to
// whoever speaks first; the RH server's first UART byte always reclaims it).
//
// Endpoints: every tty whose name starts with --serial (/dev/widscan58 and the
// per-board udev aliases /dev/widscan58-<serial>), plus remote nodes that
// connect in over ws://host/node?id=<name> (an ESP32-S3 relaying a C5). A page
// lists them at /api/endpoints and connects to one at ws://host/serial?ep=<id>.
// Zero dependencies for the http+WS serving: node serve.mjs [--port 8080]
//   [--host 0.0.0.0] [--dir dist] [--serial /dev/widscan58] [--baud 115200]
//   [--rh-stop-cmd "sudo systemctl stop rotorhazard"]
//   [--rh-start-cmd "sudo systemctl start rotorhazard"]
//   [--rh-serial /dev/serial0]  (RotorHazard's own board, listed but not bridged)
// (the serial bridge additionally needs the serialport package installed).
import { createReadStream, existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { exec } from "node:child_process";
import { createHash } from "node:crypto";
import dgram from "node:dgram";
import { networkInterfaces } from "node:os";
import { basename, dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createSerialCleanup } from "./serial-cleanup.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const port = Number(arg("port", "8080"));
const host = arg("host", "0.0.0.0");
const root = resolve(here, arg("dir", "dist"));
// A prefix, not one device: the udev rule also creates widscan58-<serial>
// aliases so several boards can be bridged at once.
const serialPrefix = arg("serial", null);
const baud = Number(arg("baud", "115200"));
const rhStopCmd = arg("rh-stop-cmd", null);
const rhStartCmd = arg("rh-start-cmd", null);
// Optional: prints the RH service state ("active" / "inactive"), so a restarted
// server reports the truth instead of guessing until the first switch.
const rhStateCmd = arg("rh-state-cmd", null);
// The board on the host's own UART pins (the one RotorHazard drives). It can
// be bridged like a USB board: the firmware carries monitor frames over the
// UART too, as long as the RotorHazard server releases the port first.
const rhSerial = arg("rh-serial", null);
// Who the radio currently belongs to, as far as we last made it so. The board
// itself cannot be asked (it answers in whatever protocol it is in); the RH
// server taking it back on its own keeps this honest in the RH direction, and
// the page switches only through this API.
let boardLink = "unknown"; // "rh" | "scan" | "unknown"
if (rhStateCmd) {
  runCmd(rhStateCmd).then(
    (out) => (boardLink = String(out ?? "").trim() === "active" ? "rh" : "scan"),
    (e) => console.log(`board link: cannot read the RH state (${e.message})`),
  );
}

const TYPES = new Map(
  Object.entries({
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".bin": "application/octet-stream",
    ".wasm": "application/wasm",
    ".txt": "text/plain; charset=utf-8",
  }),
);

if (!existsSync(join(root, "index.html"))) {
  console.error(`No ${join(root, "index.html")} — build the page first: npm run build`);
  process.exit(1);
}

/** Runs one of the configured shell commands, with a hard timeout. */
function runCmd(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, { timeout: 15000 }, (e, stdout, stderr) => (e ? reject(new Error(stderr.trim() || e.message)) : resolve(stdout)));
  });
}

function sendJson(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache" });
  res.end(JSON.stringify(body));
}

const server = createServer((req, res) => {
  // Board link switch: the page starts/stops the RotorHazard server, which
  // frees the UART for 2 s so its PROTOCOL MONITOR can take the radio, and
  // hands it back (the RH server's first byte reclaims the radio itself).
  // What the page can connect to: local boards bridged by this server plus
  // relay nodes that connected in. Anonymous LAN callers get no more than this.
  if (req.url === "/api/endpoints") return sendJson(res, 200, { endpoints: listEndpoints() });
  if (req.url === "/api/nodes") return sendJson(res, 200, listNodes());
  if (req.url === "/api/mode") {
    if (req.method === "GET")
      return sendJson(res, 200, { state: boardLink, stop: !!rhStopCmd, start: !!rhStartCmd, bridged: pages.size > 0 });
    if (req.method === "POST") {
      let body = "";
      req.on("data", (c) => {
        body += c;
        if (body.length > 1024) req.destroy();
      });
      req.on("end", async () => {
        let mode;
        try {
          mode = JSON.parse(body).mode;
        } catch {
          return sendJson(res, 400, { error: "bad JSON" });
        }
        if (mode !== "scan" && mode !== "rh") return sendJson(res, 400, { error: "mode must be scan or rh" });
        const cmd = mode === "scan" ? rhStopCmd : rhStartCmd;
        if (!cmd) return sendJson(res, 409, { error: `no --rh-${mode === "scan" ? "stop" : "start"}-cmd configured` });
        try {
          await runCmd(cmd);
        } catch (e) {
          return sendJson(res, 500, { error: String(e.message).slice(0, 300) });
        }
        boardLink = mode;
        console.log(`board link: ${mode === "scan" ? "RH stopped" : "RH started"} (${cmd})`);
        sendJson(res, 200, { state: boardLink });
      });
      return;
    }
    res.writeHead(405).end();
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end();
    return;
  }
  let path;
  try {
    path = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (path.endsWith("/")) path += "index.html";
  const file = normalize(join(root, path));
  if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
    return;
  }
  res.writeHead(200, {
    "Content-Type": TYPES.get(extname(file)) ?? "application/octet-stream",
    // Every reload should see the build that is on disk; the service worker
    // updates its own cache when the file list changes.
    "Cache-Control": "no-cache",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
});

server.on("error", (e) => {
  console.error(`Cannot listen on ${host}:${port}: ${e.message}`);
  process.exit(1);
});

// ---- Endpoints: local serial ports and remote relay nodes -----------------------
// One page per endpoint: the radio has a single owner, so a second page asking
// for the same endpoint is refused with "busy" instead of interleaving frames.
const pages = new Map(); // endpoint id -> page socket
const serialCleanups = new WeakMap(); // serial page socket -> cleanup Promise
const nodes = new Map(); // node id -> { socket, id, page }

/* ---------- LAN discovery: Serves UDP beacons on port 45124 that both
 * other serve.mjs instances and (later) the relay firmware use to announce
 * themselves, so a page can show every relay it has ever heard about, even
 * ones that have not connected to THIS server yet. Each beacon is a short
 * JSON object; servers refresh every 5 s, entries expire after 30 s of
 * silence. This is NOT a security boundary — it is discovery only; the
 * page still needs a live bridge to actually scan through a node. -------- */
const DISCOVERY_PORT = 45124;
const discoveredNodes = new Map(); // nodeId -> { bridge, lastSeen, discovered: true }
const discoveredServers = new Map(); // "host:port" -> { lastSeen }
let discoverySock = null;

function nowMs() { return Date.now(); }

/* Expire stale entries, called before we serve them. */
function expireDiscovered(maxAgeMs = 30_000) {
  const cut = nowMs() - maxAgeMs;
  for (const [id, info] of discoveredNodes) if (info.lastSeen < cut) discoveredNodes.delete(id);
  for (const [k, info] of discoveredServers) if (info.lastSeen < cut) discoveredServers.delete(k);
}

/* ---------- LAN host selection for /api/nodes bridge URLs.
 *
 * macOS/Linux 多网卡机器上，networkInterfaces() 返回顺序不稳定：可能先到
 * utun/VPN/tunnel 的 IP（对 relay 不可达），再到真实局域网 IP（relay 实际
 * 拨进来的那个）。我们要告诉面板「relay 是从哪块网卡进来的」，不是让 JS
 * 猜哪张网卡。所以：
 *   1. attachNode 把 relay 的 socket.remoteAddress 记下来；
 *   2. pickLanHost() 里用 relay 的来源 IP 反查本机哪块网卡在同一网段
 *      （/16 近似：前两段相等，够 LAN 多网段常见场景）；
 *   3. 没 relay 在线时才回落到枚举非 internal 网卡里最像样的一张。
 * 这比 255.255.255.255 UDP 广播的 beacon 还要准——beacon 每 5 s 才发一次，
 * relay 刚连上还没发过 beacon，但 socket.remoteAddress 当场就有。
 */
function pickLanHost(relayPeers, discoveredNodesExtraHosts = []) {
  // relay 正在连的网段优先级最高（最准的实时信号）
  const localIfs = [];
  for (const addrs of Object.values(networkInterfaces()) ?? []) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal && a.address !== "127.0.0.1")
        localIfs.push(a.address);
    }
  }
  for (const peer of relayPeers) {
    for (const local of localIfs) {
      if (sameLan(local, peer)) return local;
    }
  }
  // relay 离线时，参考 beacon 发现的节点所在网段（discoveredNodes 里每个 entry 有 host）
  for (const peer of discoveredNodesExtraHosts) {
    for (const local of localIfs) {
      if (sameLan(local, peer)) return local;
    }
  }
  // 回落：排除隧道/虚拟网卡网段，优先典型家庭/办公网段。
  // 100.64.0.0/10 = Tailscale/CGNAT，172.15-31.0.0/16 部分是隧道，utun5 常 192.168.0.100 这种。
  // 关键启发式：一台机器同时有 192.168.0.x 和 100.*（Tailscale）时，192.168.0.x 大概率
  // 也是隧道 WireGuard（utun5），而 Wi-Fi 通常占 192.168.31.x 这类不相邻的段；
  // 两个 192.168.x 同时存在时，挑网段号较大的那个（更像真实 LAN）。
  const remaining = localIfs.filter(a => !a.startsWith("100."));
  const hasVpn = localIfs.some(a => a.startsWith("100.") || a.startsWith("10."));
  const scored = remaining.map(a => ({ a, score: lanScore(a) }));
  if (hasVpn) {
    // 把 utun 风格的 192.168.0.x 再降一档
    for (const item of scored)
      if (item.a.split(".")[1] === "168" && item.a.split(".")[2] === "0") item.score -= 40;
  }
  scored.sort((x, y) => y.score - x.score);
  return scored[0]?.a ?? localIfs[0] ?? "localhost";
}
function lanScore(ip) {
  const parts = ip.split(".").map(Number);
  if (parts[0] === 192 && parts[1] === 168 && parts[2] === 1) return 100;      // 192.168.1.x
  if (parts[0] === 192 && parts[1] === 168) return 80;                        // 192.168.0/31.x
  if (parts[0] === 10) return 60;                                             // 10.x.x.x
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return 20;       // 172.16-31.x.x
  return 10;
}
function sameLan(a, b) {
  const ia = a.split("."); const ib = b.split(".");
  // /24 掩码：前三段必须完全相等，才能确保 relay 所在网段与 host 网段一致。
  // 之前比 /16 会把 192.168.0.x（WireGuard utun5）和 192.168.31.x（真实 Wi-Fi）
  // 当成同网段，选错 bridge host 导致 relay 连不上。
  return ia.length === 4 && ib.length === 4 && ia[0] === ib[0] && ia[1] === ib[1] && ia[2] === ib[2];
}

function listNodes() {
  expireDiscovered();
  const relayPeers = [...nodes.values()].map(n => n.peer).filter(Boolean);
  const discoveredHosts = [...discoveredNodes.values()]
    .map(e => e.host).filter(Boolean);
  const hostPart = pickLanHost(relayPeers, discoveredHosts);
  console.log(`[listNodes] relayPeers=${relayPeers.join(",") || "-"} picked hostPart=${hostPart}`);
  const nodeList = [];
  for (const [id, info] of nodes) {
    nodeList.push({
      id,
      kind: "relay",
      online: true,
      bridge: `ws://${hostPart}:${port}/serial?ep=node%3A${encodeURIComponent(id)}`,
      discovered: false,
    });
  }
  for (const [id, info] of discoveredNodes) {
    if (nodes.has(id)) continue; // already listed above
    nodeList.push({ id, kind: info.kind ?? "relay", online: false, bridge: info.bridge ?? null, discovered: true });
  }
  const serverList = [];
  for (const [k, info] of discoveredServers) {
    if (info.host === "0.0.0.0" || info.host === "localhost") continue;
    serverList.push({ ...info, key: k });
  }
  return { nodes: nodeList, servers: serverList };
}

function startDiscovery() {
  discoverySock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  discoverySock.on("error", (e) => console.warn("discovery UDP err:", e.message));
  discoverySock.on("message", (buf, rinfo) => {
    let msg;
    try { msg = JSON.parse(buf.toString()); } catch { return; }
    if (!msg || msg.type !== "widscan-relay") return;
    const ts = nowMs();
    if (msg.id) discoveredNodes.set(msg.id, {
      kind: msg.kind ?? "relay",
      bridge: msg.bridge,
      host: rinfo.address,
      lastSeen: ts,
    });
    if (msg.servers) {
      for (const s of msg.servers) {
        const key = `${s.host}:${s.port}`;
        discoveredServers.set(key, { ...s, lastSeen: ts });
      }
    }
  });
  discoverySock.bind(DISCOVERY_PORT, () => {
    discoverySock.setBroadcast(true);
    // Broadcast this server every 5 s.
    setInterval(() => {
      const hosts = [];
      for (const addrs of Object.values(networkInterfaces())) {
        for (const a of addrs ?? [])
          if (a.family === "IPv4" && !a.internal) hosts.push({ host: a.address, port });
      }
      const nodeIds = [...nodes.keys()];
      const msg = JSON.stringify({
        type: "widscan-relay",
        servers: hosts,
        nodes: nodeIds,
      });
      if (!discoverySock) return;
      discoverySock.send(msg, 0, msg.length, DISCOVERY_PORT, "255.255.255.255");
    }, 5000);
  });
  console.log(`Discovery: UDP port ${DISCOVERY_PORT} (relay LAN beacon)`);
}

/** The ttys this server may bridge: /dev/widscan58 plus widscan58-<serial>. */
function listSerials() {
  if (!serialPrefix) return [];
  const dir = dirname(serialPrefix);
  const base = basename(serialPrefix);
  let names;
  try {
    names = readdirSync(dir).filter((name) => name.startsWith(base)).sort();
  } catch {
    return [];
  }
  // udev gives every board a serial-suffixed alias and the last one the bare
  // name too; both are the same tty, so keep the specific alias only.
  const byTty = new Map();
  for (const name of names) {
    const path = join(dir, name);
    let tty = path;
    try {
      tty = realpathSync(path);
    } catch {
      /* a stale alias: keep the name as its own key */
    }
    const known = byTty.get(tty);
    if (!known || name.length > basename(known).length) byTty.set(tty, path);
  }
  return [...byTty.values()].sort();
}

/** Auto-discover USB CDC ACM devices across platforms:
 *  - macOS: /dev/cu.usbmodem*  (ESP32-S3/C5 native USB)
 *  - Linux: /dev/ttyACM*       (ESP32 via USB CDC)
 *  - Linux: /dev/ttyUSB*       (FTDI/CH340 USB→UART bridges)
 *  Returns an array of { path, label } sorted by most recently plugged in
 *  (highest numeric suffix wins when both cu.usbmodem1201 and 1301 present).
 */
function listUsbDevices() {
  const dirs = ["/dev"];
  const patterns = [
    { dir: "/dev", prefix: "cu.usbmodem" },   // macOS
    { dir: "/dev", prefix: "cu.usbserial" },  // macOS (FTDI)
    { dir: "/dev", prefix: "ttyACM" },        // Linux ESP32-S3/C5
    { dir: "/dev", prefix: "ttyUSB" },        // Linux USB→UART
  ];
  const found = [];
  for (const p of patterns) {
    let names;
    try {
      names = readdirSync(p.dir).filter((n) => n.startsWith(p.prefix));
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(p.dir, name);
      if (statSync(path).isCharacterDevice()) {
        found.push({ path, label: name });
      }
    }
  }
  // Deduplicate by realpath
  const byTty = new Map();
  for (const d of found) {
    let tty;
    try { tty = realpathSync(d.path); } catch { tty = d.path; }
    if (!byTty.has(tty)) byTty.set(tty, d);
  }
  // Sort: highest numeric suffix first (most recently plugged in often wins)
  const sorted = [...byTty.values()].sort((a, b) => {
    const na = parseInt(a.label.match(/(\d+)$/)?.[1] ?? "0", 10);
    const nb = parseInt(b.label.match(/(\d+)$/)?.[1] ?? "0", 10);
    return nb - na;
  });
  return sorted;
}

function listEndpoints() {
  const out = [];
  // USB 串口设备（auto-discover），去重逻辑：如果 serialPrefix 匹配到了
  // 同一个 realpath，跳过 auto-discover 版本
  const serialPaths = new Set(listSerials().map((p) => { try { return realpathSync(p); } catch { return p; } }));
  for (const usb of listUsbDevices()) {
    let tty;
    try { tty = realpathSync(usb.path); } catch { tty = usb.path; }
    if (serialPaths.has(tty)) continue; // already covered by serialPrefix
    const id = `serial:${usb.path}`;
    out.push({
      id,
      kind: "serial",
      label: usb.label,
      path: usb.path,
      online: true,
      busy: pages.has(id),
      auto: true, // discovered by auto-scan vs udev alias
    });
  }
  for (const path of listSerials()) {
    const id = `serial:${path}`;
    out.push({ id, kind: "serial", label: basename(path), path, online: true, busy: pages.has(id) });
  }
  if (rhSerial) {
    let path = rhSerial;
    try {
      path = realpathSync(rhSerial); // /dev/serial0 -> ttyAMA0
    } catch {
      /* not there right now */
    }
    out.push({
      id: `uart:${rhSerial}`,
      kind: "uart",
      label: basename(path),
      path,
      online: existsSync(rhSerial),
      busy: pages.has(`uart:${rhSerial}`),
      scannable: !!rhStopCmd, // without a stop command RotorHazard keeps the tty
    });
  }
  for (const node of [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)))
    out.push({
      id: `node:${node.id}`,
      kind: "remote",
      label: node.id,
      online: true,
      busy: pages.has(`node:${node.id}`),
    });
  return out;
}

/** The endpoint a bare /serial should use: first board, else first remote node. */
function defaultEndpoint() {
  const all = listEndpoints().filter((e) => e.kind !== "uart");
  return (all.find((e) => e.kind === "serial") ?? all[0])?.id ?? null;
}

// ---- WebSocket bridge (ws://host/serial?ep=<id>, ws://host/node?id=<name>) ------
// A hand-rolled RFC6455 server keeps this file dependency-free: pages and nodes
// only ever exchange binary frames, so a small subset is enough.
const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function wsFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function wsCloseFrame(reason) {
  const why = Buffer.from(reason.slice(0, 100), "utf8");
  return wsFrame(8, Buffer.concat([Buffer.from([0x10, 0x00]), why])); // 1008: policy
}

const sendBinary = (socket, chunk) => socket.write(wsFrame(2, chunk));

/** Reads RFC6455 frames from a client; ping/close are answered here. */
function readFrames(socket, head, onBinary, onClose) {
  let buf = head.length ? Buffer.from(head) : Buffer.alloc(0);
  let frag = null; // {chunks} while a binary message spans several frames
  let done = false;
  // A vanished client (killed process, pulled cable) ends the stream without a
  // close frame: the socket then sits in CLOSE_WAIT and only "end" fires, so
  // the endpoint would stay locked forever if this waited for "close".
  let beat = null;
  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(beat);
    socket.destroy();
    onClose();
  };
  // A client that vanishes without FIN (laptop asleep, Wi-Fi gone) leaves the
  // connection established and the board locked. Browsers answer protocol
  // pings on their own, so silence is the signal that nobody is there.
  let lastSeen = Date.now();
  beat = setInterval(() => {
    if (done) return;
    if (Date.now() - lastSeen > 45000) return finish();
    if (socket.writable) socket.write(wsFrame(9, Buffer.alloc(0)));
  }, 15000);
  beat.unref?.();
  const feed = (opcode, fin, payload) => {
    if (opcode === 8) {
      socket.write(wsFrame(8, payload.subarray(0, 2)));
      socket.end();
      return;
    }
    if (opcode === 9) return void socket.write(wsFrame(10, payload));
    if (opcode === 2) {
      if (fin) return void onBinary(payload);
      frag = { chunks: [payload] };
      return;
    }
    if (opcode === 0 && frag) {
      frag.chunks.push(payload);
      if (fin) {
        const full = Buffer.concat(frag.chunks);
        frag = null;
        onBinary(full);
      }
    }
    // 1 text / 10 pong: unused
  };
  socket.on("data", (chunk) => {
    if (done) return;
    lastSeen = Date.now();
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const fin = (buf[0] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > 64n * 1024n * 1024n) return socket.destroy(); // absurd frame
        len = Number(big);
        off = 10;
      }
      if (buf[1] & 0x80) off += 4; // clients must mask; the mask is skipped, not verified
      if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len));
      if (buf[1] & 0x80) {
        const mask = buf.subarray(off - 4, off);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(off + len);
      feed(opcode, fin, payload);
      if (socket.destroyed) return;
    }
  });
  socket.on("close", finish);
  socket.on("end", finish);
  socket.on("error", finish);
}

server.on("upgrade", async (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const deny = (code, msg) => {
    socket.write(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: ${msg.length}\r\n\r\n${msg}`);
    socket.destroy();
  };
  if (path !== "/serial" && path !== "/node") return deny("404 Not Found", "no such socket");
  if (req.headers.upgrade?.toLowerCase() !== "websocket" || !req.headers["sec-websocket-key"])
    return deny("400 Bad Request", "not a websocket");
  // Accept the handshake even when the bridge cannot be served, then close
  // with the reason: a refused handshake reaches the page only as a generic
  // "cannot reach bridge", while a close reason is shown as-is.
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${createHash("sha1").update(req.headers["sec-websocket-key"] + WS_MAGIC).digest("base64")}\r\n\r\n`,
  );
  socket.setNoDelay(true);
  if (path === "/node") return attachNode(socket, head, url.searchParams.get("id"));
  const ep = url.searchParams.get("ep") ?? defaultEndpoint();
  if (!ep) return void socket.end(wsCloseFrame("no-serial"));
  const force = url.searchParams.get("force") === "1";
  const old = pages.get(ep);
  if (old) {
    if (!force) return void socket.end(wsCloseFrame("busy"));
    console.log(`bridge: evicting old holder of ${ep}`);
    old.end(wsCloseFrame("taken over"));
    // Give the old socket a tick to flush the close frame before we take over.
    await new Promise((r) => setImmediate(r));
    if (ep.startsWith("serial:") || ep.startsWith("uart:")) {
      // bridgeSerial/bridgeUart already registered close handlers via
      // readFrames's onClose; they fire on socket "close", not "end", so
      // force-close the socket and wait until the tty is actually released.
      old.destroy();
      await serialCleanups.get(old);
    } else {
      pages.delete(ep);
    }
  }
  const remote = /^node:(.+)$/.exec(ep);
  if (remote) return bridgeRemote(socket, head, ep, remote[1]);
  const local = /^serial:(.+)$/.exec(ep);
  if (local) return void bridgeSerial(socket, head, ep, local[1]);
  const uart = /^uart:(.+)$/.exec(ep);
  if (uart) return void bridgeUart(socket, head, ep, uart[1]);
  void socket.end(wsCloseFrame(`unknown endpoint ${ep}`));
});

/** A relay node (ESP32-S3) connects in and waits for a page to attach. */
function attachNode(socket, head, rawId) {
  const id = (rawId ?? "").trim();
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(id)) return void socket.end(wsCloseFrame("bad-id"));
  const old = nodes.get(id);
  if (old) {
    nodes.delete(id);
    old.socket.end(wsCloseFrame("replaced"));
    if (old.page) {
      old.page.end(wsCloseFrame("node reconnected"));
      pages.delete(`node:${id}`);
      old.page = null;
    }
  }
  // peer 是 relay 从哪块网卡进来的 remoteAddress，用它挑 bridge URL 的 host。
  // socket.remoteAddress 在 upgrade 路径下通常是 IPv4 "192.168.x.x"；
  // 偶尔是 IPv6 映射（"::ffff:192.168.x.x"），剥掉前缀以免比较出偏差。
  let peer = socket.remoteAddress ?? "";
  if (peer.startsWith("::ffff:")) peer = peer.slice(7);
  console.log(`node: ${id} peer=${peer} local=${socket.localAddress}:${socket.localPort}`);
  const node = { id, socket, peer, page: null };
  nodes.set(id, node);
  console.log(`node: ${id} connected`);
  readFrames(
    socket,
    head,
    (payload) => {
      console.log(`DBG node→page ${payload.length}B page=${!!node.page}`);
      if (node.page?.writable) sendBinary(node.page, payload);
    },
    () => {
      if (nodes.get(id) === node) nodes.delete(id);
      if (node.page) {
        node.page.end(wsCloseFrame("node offline"));
        pages.delete(`node:${id}`);
        node.page = null;
      }
      console.log(`node: ${id} gone`);
    },
  );
}

function bridgeRemote(socket, head, ep, id) {
  const node = nodes.get(id);
  if (!node) return void socket.end(wsCloseFrame("node offline"));
  node.page = socket;
  pages.set(ep, socket);
  console.log(`node: bridging ${id} to a page`);
  readFrames(socket, head, (payload) => {
    console.log(`DBG page→node ${payload.length}B head=${head}`);
    if (node.socket.writable) sendBinary(node.socket, payload);
  }, () => {
    if (node.page === socket) node.page = null;
    if (pages.get(ep) === socket) pages.delete(ep);
  });
}

async function bridgeSerial(socket, head, ep, path, afterClose) {
  let serial;
  try {
    const { SerialPort } = await import("serialport");
    serial = new SerialPort({ path, baudRate: baud });
    await new Promise((resolve, reject) => {
      serial.once("open", resolve);
      serial.once("error", reject);
    });
  } catch (e) {
    console.error(`serial: cannot open ${path}: ${e.message}`);
    // The RH server owning the same tty (single-board setups) is a common
    // cause; the page turns this into "RotorHazard is holding the port".
    const busy = /resource temporarily unavailable|cannot lock|access denied|permission denied/i.test(e.message);
    socket.end(wsCloseFrame(busy ? "busyport" : `cannot open ${path}: ${e.message}`));
    return;
  }
  console.log(`serial: bridging ${path} to a page`);
  pages.set(ep, socket);

  const onData = (chunk) => socket.write(wsFrame(2, chunk));
  const onErr = (e) => {
    console.error(`serial: ${path}: ${e.message}`);
    socket.end(wsCloseFrame(`serial error: ${e.message}`));
  };
  serial.on("data", onData);
  serial.on("error", onErr);
  const { cleanup, release } = createSerialCleanup({
    socket,
    endpoint: ep,
    serial,
    pages,
    onData,
    onError: onErr,
    afterClose,
    onReleased: () => console.log(`serial: ${path} released`),
  });
  serialCleanups.set(socket, cleanup);

  readFrames(
    socket,
    head,
    (payload) => serial.write(payload),
    release,
  );
}

/** Bridging the UART board: the RotorHazard server owns the tty, so stop it
 * first and start it again once the page leaves. */
async function bridgeUart(socket, head, ep, path) {
  if (!rhStopCmd) return void bridgeSerial(socket, head, ep, path); // open fails with busyport while RH runs
  let stopped = false;
  if (boardLink !== "scan") {
    try {
      await runCmd(rhStopCmd);
      boardLink = "scan";
      stopped = true;
      console.log(`serial: RH stopped for ${path}`);
      // The firmware refuses PROTOCOL MONITOR until 2 s have passed without
      // RotorHazard traffic; wait that out before the page starts talking.
      await new Promise((r) => setTimeout(r, 2500));
    } catch (e) {
      socket.end(wsCloseFrame(`cannot stop RotorHazard: ${e.message}`));
      return;
    }
  }
  bridgeSerial(socket, head, ep, path, stopped ? resumeRh : undefined);
}

function resumeRh() {
  if (!rhStartCmd) return;
  runCmd(rhStartCmd)
    .then(() => {
      boardLink = "rh";
      console.log("serial: RH restarted");
    })
    .catch((e) => console.error(`serial: RH restart failed: ${e.message}`));
}

server.listen(port, host, () => {
  console.log(`Serving ${root}`);
  // http://localhost is a secure context (the board link needs one); a LAN
  // address over http is not, but it can still read an http RotorHazard.
  console.log(`  board and RotorHazard:  http://localhost:${port}/`);
  if (host === "0.0.0.0") {
    for (const addresses of Object.values(networkInterfaces())) {
      for (const a of addresses ?? []) {
        if (a.family === "IPv4" && !a.internal) console.log(`  other devices (no board link):  http://${a.address}:${port}/`);
      }
    }
  }
  console.log("Enter the RotorHazard address as http://<its-ip>:5000.");
  if (serialPrefix) {
    console.log(`Serial bridge: ws://<this-host>:${port}/serial?ep=serial:<path>  (${serialPrefix}* @ ${baud})`);
    const found = listSerials();
    console.log(found.length ? `  boards now: ${found.join(", ")}` : `  no ${serialPrefix}* device right now`);
  } else console.log("Serial bridge: off (start with --serial <port> to enable)");
  console.log(`Relay nodes: ws://<this-host>:${port}/node?id=<name>`);
  if (rhStopCmd || rhStartCmd) console.log("Board link switch: on (POST /api/mode {mode:scan|rh})");
  else console.log("Board link switch: off (start with --rh-stop-cmd/--rh-start-cmd to enable)");
  try { startDiscovery(); } catch (e) { console.warn("Discovery disabled:", e.message); }
});
