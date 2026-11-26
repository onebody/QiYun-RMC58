/**
 * 接收机直连（Web Serial）：把 widscan58 板子当作工作台里的一块「本地板」。
 *
 * 为什么需要这一层：工作台原本只有一条数据路——接入机（gateway）经 `/ws/live` 把帧推上来。
 * 单机场景里板子就插在这台电脑上，没有接入机可拨，于是工作台上一个「板」都没有。这个模块
 * 用浏览器原生 Web Serial 直接打开串口，把同一套帧解析后交给 `live`，于是「多频道矩阵」
 * 「单频道详情」「综合电平分线」这些已有的实时组件不需要任何改动就能读它。
 *
 * 三条纪律：
 * 1. **协议照抄固件**（`firmware/src/proto/frames.h`，与 `repo/web/src/proto/frames.ts` 同一版）：
 *    帧头 `0xA5 'R' type version | u16 len | payload | u32 crc32(zlib)`，CRC 不过就丢。
 * 2. **未连接时一个数都不编**。`channels` 只在真帧进来时才更新；断开后保留最后一次读数并把
 *    状态说成断开，由组件那套四态判据决定显示成「过期/断线」，而不是这里补一个 0。
 * 3. **不碰写端点**。直连只发设备命令，工作台布局与配置仍由 `store.js` 走 REST。
 *
 * 浏览器形态限制：Web Serial 只在 Chrome/Edge/Opera 的 https 或 localhost 下可用；
 * 不支持时 `supported()` 回 false，面板把那句话原样说出来，不装作能用。
 */

export const FRAME = { METRICS: 1, SPECTRUM: 2, TELEMETRY: 3, RAWIQ: 4, LOG: 5, LEVELS: 6 };

// --- CRC32（zlib）与流解析 ----------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data, start = 0, end = data.length) {
  let c = 0xffffffff;
  for (let j = start; j < end; j++) c = CRC_TABLE[(c ^ data[j]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const SYNC0 = 0xa5;
const SYNC1 = 0x52; // 'R'
const MAX_PAYLOAD = 65535;

/** 把设备字节流切成文本行与 CRC 校验过的二进制帧（与 repo/web 的 StreamParser 同源）。 */
export class StreamParser {
  constructor() {
    this.buf = new Uint8Array(1 << 16);
    this.len = 0;
    this.crcErrors = 0;
    this.resyncBytes = 0;
    this.bytes = 0;
    this.decoder = new TextDecoder();
  }

  push(chunk) {
    this.bytes += chunk.length;
    if (this.len + chunk.length > this.buf.length) {
      const next = new Uint8Array(Math.max(this.buf.length * 2, this.len + chunk.length));
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    this.buf.set(chunk, this.len);
    this.len += chunk.length;
    const out = [];
    let pos = 0;
    while (pos < this.len) {
      const b = this.buf[pos];
      if (b === SYNC0) {
        if (this.len - pos < 6) break;
        if (this.buf[pos + 1] !== SYNC1) {
          pos++;
          this.resyncBytes++;
          continue;
        }
        const length = this.buf[pos + 4] | (this.buf[pos + 5] << 8);
        const total = 6 + length + 4;
        if (length > MAX_PAYLOAD) {
          pos++;
          continue;
        }
        if (this.len - pos < total) break;
        const want =
          (this.buf[pos + 6 + length] |
            (this.buf[pos + 7 + length] << 8) |
            (this.buf[pos + 8 + length] << 16) |
            (this.buf[pos + 9 + length] << 24)) >>>
          0;
        if (crc32(this.buf, pos, pos + 6 + length) !== want) {
          this.crcErrors++;
          this.resyncBytes++;
          pos++;
          continue;
        }
        const payload = this.buf.slice(pos + 6, pos + 6 + length);
        out.push({ kind: "frame", type: this.buf[pos + 2], payload: new DataView(payload.buffer) });
        pos += total;
        continue;
      }
      // 文本行：固件回的行都以大写命令词开头；其余是中断帧的尾巴，丢掉。
      let end = pos;
      while (end < this.len && this.buf[end] !== 0x0a && this.buf[end] !== SYNC0) end++;
      if (end >= this.len) {
        if (this.len - pos > 4096) {
          this.resyncBytes += this.len - pos;
          pos = this.len;
        }
        break;
      }
      const text = this.decoder.decode(this.buf.subarray(pos, end)).replace(/\r$/, "");
      if (this.buf[end] === 0x0a) end++;
      if (/^[A-Z][A-Z0-9_?]*( |$)/.test(text)) out.push({ kind: "text", line: text });
      else if (text.length) this.resyncBytes += text.length;
      pos = end;
    }
    this.buf.copyWithin(0, pos, this.len);
    this.len -= pos;
    return out;
  }
}

/** 编码一帧（测试与将来回放用）。 */
export function encodeFrame(type, payload) {
  const out = new Uint8Array(6 + payload.length + 4);
  out[0] = SYNC0;
  out[1] = SYNC1;
  out[2] = type;
  out[3] = 1;
  out[4] = payload.length & 0xff;
  out[5] = payload.length >> 8;
  out.set(payload, 6);
  new DataView(out.buffer).setUint32(6 + payload.length, crc32(out, 0, 6 + payload.length), true);
  return out;
}

// --- 帧体解析（字段与 frames.ts 一一对应）-------------------------------------

const METRICS_HDR = 34;
const CHANNEL_SIZE = 26;

export function parseMetrics(p) {
  const m = {
    seq: p.getUint32(0, true),
    tMs: p.getUint32(4, true),
    loKhz: p.getUint32(8, true),
    tuneUs: p.getUint32(12, true),
    captureUs: p.getUint32(16, true),
    dspUs: p.getUint32(20, true),
    saturated: p.getUint16(24, true),
    mode: "FULL",
    floorBin: p.getInt16(26, true) / 100,
    dc: p.getInt16(28, true) / 100,
    gain: p.getUint8(30),
    hopIndex: p.getUint8(31),
    hops: p.getUint8(32),
    channels: [],
  };
  const nch = p.getUint8(METRICS_HDR - 1);
  for (let j = 0; j < nch; j++) {
    const o = METRICS_HDR + j * CHANNEL_SIZE;
    if (o + CHANNEL_SIZE > p.byteLength) break;
    const clear = p.getInt16(o + 10, true);
    m.channels.push({
      id: p.getUint8(o),
      flags: p.getUint8(o + 1),
      rssi: p.getInt16(o + 2, true) / 100,
      rssiEma: p.getInt16(o + 4, true) / 100,
      floor: p.getInt16(o + 6, true) / 100,
      snr: p.getInt16(o + 8, true) / 100,
      clearFloor: clear === -32768 ? null : clear / 100,
      peak: p.getInt16(o + 12, true) / 100,
      peakOffHz: p.getInt32(o + 14, true),
      centroidOffHz: p.getInt32(o + 18, true),
      obwLoHz: p.getInt16(o + 22, true) * 1000,
      obwHiHz: p.getInt16(o + 24, true) * 1000,
    });
  }
  return m;
}

const LEVELS_HDR = 32;
const LEVEL_SIZE = 4;
const LEVELS_MODES = ["FULL", "RSSI", "SNR"];
const levelDb = (code) => code / 4 - 63.75;
const specDb = (code) => code / 2 - 127.5;

export function parseLevels(p) {
  const mode = LEVELS_MODES[p.getUint8(29)] ?? "RSSI";
  const snrMode = mode === "SNR";
  const m = {
    seq: p.getUint32(0, true),
    tMs: p.getUint32(4, true),
    loKhz: p.getUint32(8, true),
    tuneUs: p.getUint32(12, true),
    captureUs: p.getUint32(16, true),
    dspUs: p.getUint32(20, true),
    saturated: p.getUint16(24, true),
    gain: p.getUint8(26),
    hopIndex: p.getUint8(27),
    hops: p.getUint8(28),
    mode,
    floorBin: snrMode ? specDb(p.getUint8(30)) : null,
    dc: null,
    channels: [],
  };
  const nch = p.getUint8(LEVELS_HDR - 1);
  for (let j = 0; j < nch; j++) {
    const o = LEVELS_HDR + j * LEVEL_SIZE;
    if (o + LEVEL_SIZE > p.byteLength) break;
    const rssi = levelDb(p.getUint8(o + 2));
    const snr = snrMode ? p.getUint8(o + 3) / 4 : null;
    m.channels.push({
      id: p.getUint8(o),
      flags: p.getUint8(o + 1),
      rssi,
      rssiEma: null,
      floor: snr === null ? null : rssi - snr,
      snr,
      clearFloor: null,
      peak: null,
      peakOffHz: null,
      centroidOffHz: null,
      obwLoHz: null,
      obwHiHz: null,
    });
  }
  return m;
}

export function parseSpectrum(p) {
  const n = p.getUint16(16, true);
  const db = new Float32Array(n);
  for (let j = 0; j < n; j++) db[j] = p.getUint8(20 + j) / 2 - 127.5;
  return {
    seq: p.getUint32(0, true),
    loKhz: p.getUint32(4, true),
    startOffHz: p.getInt32(8, true),
    binHz: p.getUint32(12, true),
    detector: p.getUint8(18),
    db,
  };
}

export function parseTelemetry(p) {
  return {
    tMs: p.getUint32(0, true),
    rotations: p.getUint32(4, true),
    hopsTotal: p.getUint32(8, true),
    rotationHz: p.getUint32(12, true) / 1000,
    hopUsAvg: p.getUint32(16, true),
    hopUsMax: p.getUint32(20, true),
    tuneUsAvg: p.getUint32(24, true),
    tuneUsMax: p.getUint32(28, true),
    captureUsAvg: p.getUint32(32, true),
    dspUsAvg: p.getUint32(36, true),
    dspUsMax: p.getUint32(40, true),
    linkFill: p.getUint16(44, true) / 1000,
    heapFree: p.getUint32(46, true),
    drops: p.getUint32(50, true),
    captureErrors: p.getUint32(54, true),
    running: p.getUint8(58) !== 0,
  };
}

// --- 5.8 GHz 频道表（与原 Web 平台同一份）------------------------------------

export const BANDS = [
  { letter: "R", name: "Raceband", mhz: [5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917] },
  { letter: "A", name: "Boscam A", mhz: [5865, 5845, 5825, 5805, 5785, 5765, 5745, 5725] },
  { letter: "B", name: "Boscam B", mhz: [5733, 5752, 5771, 5790, 5809, 5828, 5847, 5866] },
  { letter: "E", name: "Boscam E", mhz: [5705, 5685, 5665, 5645, 5885, 5905, 5925, 5945] },
  { letter: "F", name: "Fatshark", mhz: [5740, 5760, 5780, 5800, 5820, 5840, 5860, 5880] },
  { letter: "L", name: "Low band", mhz: [5362, 5399, 5436, 5473, 5510, 5547, 5584, 5621] },
];

export function channelMhz(name) {
  const band = BANDS.find((b) => b.letter === String(name)[0]);
  const n = Number(String(name).slice(1));
  return band && Number.isInteger(n) && n >= 1 && n <= 8 ? band.mhz[n - 1] : undefined;
}

/** `CHANNELS R1=5658 …`：按频率排好、最多 8 档。 */
export function channelsCommand(names) {
  const known = [...new Set((names || []).filter((n) => channelMhz(n) !== undefined))].slice(0, 8);
  if (!known.length) return null;
  return `CHANNELS ${known.map((n) => `${n}=${channelMhz(n)}`).join(" ")}`;
}

// --- 连接本体 -----------------------------------------------------------------

/** Web Serial 只在安全上下文（https / localhost）且 Chromium 系浏览器里有。 */
export function supported() {
  return typeof navigator !== "undefined" && "serial" in navigator;
}

const ESPRESSIF_VID = 0x303a;
const RECOVERABLE = new Set(["BreakError", "FramingError", "ParityError", "BufferOverrunError"]);
const LOG_CAP = 80;

/**
 * 建立一条到板子的直连。`onSample(metrics)` 每来一帧就调一次（调用方自己节流），
 * `onMeta()` 在设备信息/频道方案/状态变化时调一次，`onUpdate()` 每次状态变化都调。
 */
export function createBoardLink({ onSample = null, onMeta = null, onUpdate = null } = {}) {
  const state = {
    supported: supported(),
    status: "idle", // idle | connecting | open | error
    error: null,
    portLabel: "",
    info: null, // { model, target, protocolVersion, firmware, version, built, phy, mac, uptimeMs }
    profile: null,
    statusReply: null,
    protocol: null, // MONITOR | RH
    metricsMode: null,
    channels: new Map(),
    spectrum: null,
    telemetry: null,
    log: [],
    frames: 0,
    crcErrors: 0,
    bytes: 0,
    lastFrameAt: null,
  };

  let port = null;
  let reader = null;
  let writer = null;
  let parser = null;
  let closing = false;
  let readDone = null;
  let lastBumpAt = 0;

  const bump = () => {
    if (onUpdate) onUpdate();
  };
  const meta = () => {
    // 宿主回调（登记本地板之类）抛错不能把串口读取带走：这里兜住并记账，读循环继续。
    try {
      if (onMeta) onMeta();
    } catch (e) {
      pushLog(`元信息回调异常：${e && e.message ? e.message : e}`, "error");
    }
    bump();
  };

  function pushLog(text, tone = "info") {
    state.log.push({ text, tone, at: Date.now() });
    while (state.log.length > LOG_CAP) state.log.shift();
    bump();
  }

  const displayName = () => {
    const model = state.info && state.info.model ? state.info.model : "widscan58";
    const profile = state.profile && state.profile.name ? ` · ${state.profile.name}` : "";
    return `本地接收机（${model}${profile}）`;
  };

  function describePort(p) {
    try {
      const info = p.getInfo ? p.getInfo() : null;
      if (info && (info.usbVendorId !== undefined)) {
        const vid = info.usbVendorId.toString(16).padStart(4, "0");
        const pid = info.usbProductId !== undefined ? info.usbProductId.toString(16).padStart(4, "0") : "????";
        return `USB ${vid}:${pid}`;
      }
    } catch {
      // getInfo 不是所有实现都有；拿不到就退回一个中性说法。
    }
    return "USB 串口";
  }

  function handleLine(line) {
    if (line.startsWith("INFO ")) {
      // INFO <model>|<target>|<protocol_version>|<firmware>|<built>|<phy>|<mac>|<uptime_ms>
      const parts = line.slice(5).split("|");
      state.info = {
        model: parts[0] || "widscan58",
        target: parts[1] || "",
        protocolVersion: parts[2] || "",
        firmware: parts[3] || "",
        version: parts[3] || "",
        built: parts[4] || "",
        phy: parts[5] || "",
        mac: parts[6] || "",
        uptimeMs: /^\d+$/.test(parts[7] || "") ? Number(parts[7]) : null,
      };
      meta();
      return;
    }
    if (line.startsWith("PROFILE ")) {
      try {
        state.profile = JSON.parse(line.slice(8));
        meta();
      } catch (e) {
        pushLog(`PROFILE 解析失败：${e.message}`, "warn");
      }
      return;
    }
    if (line.startsWith("STATUS ") || line.startsWith("CONFIG ")) {
      try {
        state.statusReply = JSON.parse(line.slice(line.indexOf(" ") + 1));
        if (state.statusReply.protocol) state.protocol = state.statusReply.protocol;
        if (state.statusReply.metrics) state.metricsMode = state.statusReply.metrics;
        meta();
      } catch (e) {
        pushLog(`${line.split(" ")[0]} 解析失败：${e.message}`, "warn");
      }
      return;
    }
    if (line.startsWith("PROTOCOL ")) {
      state.protocol = line.slice(9).trim();
      meta();
      return;
    }
    if (line === "OK") return;
    if (line.startsWith("ERR")) {
      pushLog(line, "warn");
      return;
    }
    pushLog(line);
  }

  function handleFrame(item) {
    state.frames += 1;
    state.lastFrameAt = Date.now();
    let metrics = null;
    try {
      if (item.type === FRAME.METRICS) metrics = parseMetrics(item.payload);
      else if (item.type === FRAME.LEVELS) metrics = parseLevels(item.payload);
      else if (item.type === FRAME.SPECTRUM) state.spectrum = parseSpectrum(item.payload);
      else if (item.type === FRAME.TELEMETRY) state.telemetry = parseTelemetry(item.payload);
      else if (item.type === FRAME.LOG) {
        const bytes = new Uint8Array(item.payload.buffer, item.payload.byteOffset, item.payload.byteLength);
        pushLog(new TextDecoder().decode(bytes).trim() || "设备日志帧");
        return;
      } else return; // RAWIQ 等工作台暂时不用
    } catch (e) {
      pushLog(`帧解析失败（type=${item.type}）：${e.message}`, "warn");
      return;
    }
    if (!metrics) return;
    state.metricsMode = metrics.mode;
    const at = Date.now();
    for (const point of metrics.channels) state.channels.set(point.id, { ...point, at });
    // 同理：喂数据那一路出错（比如宿主还没准备好）不该当成"串口断了"。
    try {
      if (onSample) onSample(metrics);
    } catch (e) {
      pushLog(`数据回调异常：${e && e.message ? e.message : e}`, "error");
    }
    // 面板要跟着读数走，但 50 帧/秒重画整块面板没必要：5 Hz 足够看出"在跳"。
    if (at - lastBumpAt >= 200) {
      lastBumpAt = at;
      bump();
    }
  }

  function ingest(chunk) {
    if (!parser) return;
    state.bytes += chunk.length;
    for (const item of parser.push(chunk)) {
      if (item.kind === "frame") handleFrame(item);
      else handleLine(item.line);
    }
  }

  async function send(line) {
    if (!writer) throw new Error("串口未打开");
    await writer.write(new TextEncoder().encode(`${line}\n`));
    pushLog(`tx ${line}`, "tx");
    return line;
  }

  async function readLoop(target) {
    while (target.readable && !closing) {
      reader = target.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) ingest(value);
        }
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        if (!RECOVERABLE.has(err.name)) {
          if (!closing) {
            state.status = "error";
            state.error = `串口读取中断：${err.name}: ${err.message}`;
            pushLog(state.error, "error");
          }
          break;
        }
        pushLog(`${err.name}（继续读取）`, "warn");
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // 已经释放过了
        }
        reader = null;
      }
    }
    if (closing) {
      state.status = "idle";
    } else {
      state.status = "error";
      if (!state.error) state.error = "串口已断开（板子被拔掉或复位？）";
    }
    readDone = null;
    bump();
  }

  async function connect() {
    if (state.status === "open" || state.status === "connecting") return state.status;
    if (!supported()) {
      state.status = "error";
      state.error = "此浏览器不支持 Web Serial：请用 Chrome/Edge/Opera，并通过 https 或 localhost 打开";
      bump();
      return state.status;
    }
    state.status = "connecting";
    state.error = null;
    bump();
    try {
      // 同一次页面里上一轮没关干净时，浏览器会把同一个设备的同一个 SerialPort 对象还回来。
      // 先收尸，免得下面 open() 撞上 "The port is already open"。
      if (port) await cleanup();
      // 优先让用户挑 Espressif 的串口；面板里也说明了这一点。
      const selected = await navigator.serial.requestPort({ filters: [{ usbVendorId: ESPRESSIF_VID }] });
      await openPort(selected);
      port = selected;
      writer = port.writable.getWriter();
      state.portLabel = describePort(port);
      parser = new StreamParser();
      closing = false;
      state.status = "open";
      bump();
      readDone = readLoop(port);
      await send("INFO");
      await send("PROFILE?");
      await send("STATUS?");
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      state.status = "error";
      state.error =
        err.name === "NotFoundError"
          ? "没有选择串口（或没有找到 ESP32 串口）"
          : err.name === "Error"
          ? err.message
          : `打开串口失败：${err.name}: ${err.message}`;
      pushLog(state.error, "error");
      await cleanup();
      bump();
    }
    return state.status;
  }

  /**
   * 打开串口。`navigator.serial` 对同一设备返回同一个对象，上一轮关闭失败时它可能仍是 open
   * （`readable`/`writable` 不为 null）。先关一次再开；真被别处占着，就给一句能照着办的
   * 提示，而不是把 "The port is already open" 原样丢出去。
   */
  async function openPort(selected) {
    if (selected.readable !== null || selected.writable !== null) {
      try {
        await selected.close();
      } catch {
        // 锁在别处：下面 open 还会再报一次，由这里统一成可读的提示
      }
    }
    try {
      await selected.open({ baudRate: 115200, bufferSize: 1 << 20 });
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (err.name === "InvalidStateError") {
        throw new Error("串口已被占用（上一轮可能没断开）：请先点断开、拔插一次板子，或关掉占用该串口的页面再试");
      }
      throw err;
    }
  }

  async function cleanup() {
    closing = true;
    try {
      if (reader) await reader.cancel();
    } catch {
      // 已经断开
    }
    try {
      if (writer) writer.releaseLock();
    } catch {
      // 已经释放
    }
    writer = null;
    parser = null;
    // 必须先等读循环退干净、把 reader 的锁还掉，再 close()：否则 close 会因为还锁着而失败，
    // 端口就停在"打开"状态，下一次连接立刻撞上 "The port is already open"。
    const done = readDone;
    readDone = null;
    if (done) {
      try {
        await done;
      } catch {
        // readLoop 自己吞掉异常
      }
    }
    try {
      if (port) await port.close();
    } catch (e) {
      pushLog(`关闭串口失败：${e && e.message ? e.message : e}`, "warn");
    }
    port = null;
  }

  async function disconnect() {
    if (state.status === "open") {
      // 与原平台一致：走之前把射频交回 RH 空闲态，别让板子继续扫。
      try {
        await send("PROTOCOL RH");
      } catch {
        // 板子已经掉了就跳过
      }
    }
    await cleanup();
    state.status = "idle";
    state.error = null;
    state.portLabel = "";
    bump();
  }

  /** 断开时不保留最后一帧的"新鲜"错觉：把这批读数标成已停止。 */
  function resetReadings() {
    state.channels.clear();
    state.spectrum = null;
    state.telemetry = null;
  }

  return {
    state,
    displayName,
    connect,
    disconnect,
    send,
    resetReadings,
    requestStatus: () => send("STATUS?"),
    requestProfile: () => send("PROFILE?"),
    async setProtocol(protocol) {
      const p = protocol === "RH" ? "RH" : "MONITOR";
      await send(`PROTOCOL ${p}`);
      state.protocol = p;
      meta();
    },
    async setMetrics(mode) {
      const m = ["FULL", "RSSI", "SNR"].includes(mode) ? mode : "FULL";
      await send(`METRICS ${m}`);
      state.metricsMode = m;
      meta();
    },
    async setMode(mode) {
      const g = mode === "SINGLE" ? "SINGLE" : "GROUP";
      await send(`MODE ${g}`);
      meta();
    },
    async setChannels(names) {
      const cmd = channelsCommand(names);
      if (!cmd) throw new Error("没有可用的频道名");
      await send(cmd);
      meta();
    },
    async requestBand(letter) {
      const band = BANDS.find((b) => b.letter === letter);
      if (!band) throw new Error(`没有这个频段：${letter}`);
      await this.setChannels(band.mhz.map((_, j) => `${band.letter}${j + 1}`));
    },
  };
}
