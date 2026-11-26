import assert from "node:assert/strict";
import test from "node:test";

import {
  BANDS,
  FRAME,
  StreamParser,
  channelsCommand,
  channelMhz,
  crc32,
  encodeFrame,
  createBoardLink,
  parseLevels,
  parseMetrics,
} from "../serial-link.js";

/** 照固件 METRICS 帧体拼一份：34 字节头 + 每频道 26 字节。 */
function metricsPayload() {
  const nch = 2;
  const out = new Uint8Array(34 + nch * 26);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 7, true); // seq
  dv.setUint32(4, 12345, true); // tMs
  dv.setUint32(8, 5732000, true); // loKhz
  dv.setUint32(12, 410, true); // tuneUs
  dv.setUint32(16, 260, true); // captureUs
  dv.setUint32(20, 1300, true); // dspUs
  dv.setUint16(24, 0, true); // saturated
  dv.setInt16(26, -4550, true); // floorBin -45.50
  dv.setInt16(28, 12, true); // dc
  dv.setUint8(30, 45); // gain
  dv.setUint8(31, 1); // hopIndex
  dv.setUint8(32, 4); // hops
  dv.setUint8(33, nch);
  // 频道 0
  dv.setUint8(34, 0);
  dv.setUint8(35, 0);
  dv.setInt16(36, -4200, true); // rssi -42.00
  dv.setInt16(38, -4300, true); // rssiEma
  dv.setInt16(40, -7800, true); // floor
  dv.setInt16(42, 3500, true); // snr 35.00
  dv.setInt16(44, -32768, true); // clearFloor 无
  dv.setInt16(46, -3100, true); // peak
  dv.setInt32(48, 125000, true); // peakOffHz
  dv.setInt32(52, 8000, true); // centroidOffHz
  dv.setInt16(56, -1900, true); // obwLo -1900 kHz
  dv.setInt16(58, 1900, true); // obwHi 1900 kHz
  // 频道 1
  dv.setUint8(60, 1);
  dv.setUint8(61, 0);
  dv.setInt16(62, -6500, true);
  dv.setInt16(64, -6600, true);
  dv.setInt16(66, -7800, true);
  dv.setInt16(68, 1300, true);
  dv.setInt16(70, -7500, true);
  dv.setInt16(72, -6400, true);
  dv.setInt32(74, -2000, true);
  dv.setInt32(78, -1000, true);
  dv.setInt16(82, -1900, true);
  dv.setInt16(84, 1900, true);
  return out;
}

test("CRC32 与 zlib 同口径", () => {
  const data = new TextEncoder().encode("123456789");
  assert.equal(crc32(data), 0xcbf43926);
});

test("流解析：拆包 + 粘包都能切回同一帧，坏 CRC 被丢弃", () => {
  const payload = metricsPayload();
  const frame = encodeFrame(FRAME.METRICS, payload);
  // 拼上两行文本、再拼一帧坏的
  const text = new TextEncoder().encode("INFO widscan58|s3|widscan|1.2.3|2026-11-20|real\n");
  const bad = encodeFrame(FRAME.METRICS, payload);
  bad[bad.length - 1] ^= 0xff; // 打坏 CRC
  const stream = new Uint8Array(text.length + frame.length * 2 + bad.length + 8);
  stream.set(text, 0);
  stream.set(frame, text.length);
  // 中间插入 8 个噪声字节，验证重同步
  const noiseAt = text.length + frame.length;
  for (let i = 0; i < 8; i++) stream[noiseAt + i] = 0x7a;
  stream.set(frame, noiseAt + 8);
  stream.set(bad, noiseAt + 8 + frame.length);

  const parser = new StreamParser();
  const items = [];
  // 按 7 字节一切，模拟串口零碎到达
  for (let i = 0; i < stream.length; i += 7) items.push(...parser.push(stream.subarray(i, Math.min(i + 7, stream.length))));

  const texts = items.filter((item) => item.kind === "text").map((item) => item.line);
  assert.deepEqual(texts, ["INFO widscan58|s3|widscan|1.2.3|2026-11-20|real"]);

  const frames = items.filter((item) => item.kind === "frame");
  assert.equal(frames.length, 2, "坏帧被丢掉，好帧一帧不少");
  assert.equal(parser.crcErrors, 1);

  const metrics = parseMetrics(frames[0].payload);
  assert.equal(metrics.seq, 7);
  assert.equal(metrics.loKhz, 5732000);
  assert.equal(metrics.floorBin, -45.5);
  assert.equal(metrics.hops, 4);
  assert.equal(metrics.channels.length, 2);
  assert.deepEqual(metrics.channels[0], {
    id: 0,
    flags: 0,
    rssi: -42,
    rssiEma: -43,
    floor: -78,
    snr: 35,
    clearFloor: null,
    peak: -31,
    peakOffHz: 125000,
    centroidOffHz: 8000,
    obwLoHz: -1900000,
    obwHiHz: 1900000,
  });
  assert.equal(metrics.channels[1].snr, 13);
});

test("INFO 按固件八字段契约映射协议版本、固件、PHY、MAC 与运行时间", async () => {
  const previousNavigator = globalThis.navigator;
  const writes = [];
  const reply = "INFO widscan58|esp32c5|7|1.2.3|2026-11-20|109,edb400d6,Mar 10 2026,10:22:11|a1:b2:c3:d4:e5:f6|123456\n";
  let reads = 0;
  const reader = {
    read: async () => {
      reads += 1;
      return reads === 1
        ? { done: false, value: new TextEncoder().encode(reply) }
        : { done: true };
    },
    releaseLock() {},
    cancel() {},
  };
  const writer = {
    releaseLock() {},
    write: async (bytes) => writes.push(new TextDecoder().decode(bytes)),
  };
  const port = {
    readable: { getReader: () => reader },
    writable: { getWriter: () => writer },
    getInfo: () => ({ usbVendorId: 0x303a }),
    open: async () => {},
    close: async () => {},
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { serial: { requestPort: async () => port } },
  });
  const link = createBoardLink();
  try {
    await link.connect();
    assert.deepEqual(link.state.info, {
      model: "widscan58",
      target: "esp32c5",
      protocolVersion: "7",
      firmware: "1.2.3",
      version: "1.2.3",
      built: "2026-11-20",
      phy: "109,edb400d6,Mar 10 2026,10:22:11",
      mac: "a1:b2:c3:d4:e5:f6",
      uptimeMs: 123456,
    });
  } finally {
    await link.disconnect();
    if (previousNavigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", { configurable: true, value: previousNavigator });
  }
});

test("LEVELS 帧：SNR 模式换算的 floor 与读数对得上", () => {
  const nch = 1;
  const out = new Uint8Array(32 + nch * 4);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 3, true);
  dv.setUint32(4, 999, true);
  dv.setUint32(8, 5658000, true);
  dv.setUint16(24, 0, true);
  dv.setUint8(26, 40);
  dv.setUint8(27, 0);
  dv.setUint8(28, 1);
  dv.setUint8(29, 2); // SNR
  dv.setUint8(30, 200); // specDb(200) = -27.5
  dv.setUint8(31, nch);
  // 码值 192 -> -15.75 dBFS；SNR 码 96 -> 24 dB
  dv.setUint8(32, 0);
  dv.setUint8(33, 0);
  dv.setUint8(34, 192);
  dv.setUint8(35, 96);

  const levels = parseLevels(new DataView(out.buffer));
  assert.equal(levels.mode, "SNR");
  assert.equal(levels.floorBin, -27.5);
  assert.equal(levels.channels[0].rssi, -15.75);
  assert.equal(levels.channels[0].snr, 24);
  assert.equal(levels.channels[0].floor, -39.75);
});

test("频道命令：按频率排、去重、最多 8 档；未知名整条不发", () => {
  assert.equal(channelMhz("R1"), 5658);
  assert.equal(channelMhz("A8"), 5725);
  assert.equal(channelMhz("Z9"), undefined);
  assert.equal(channelsCommand(["R1", "A1", "R1"]), "CHANNELS R1=5658 A1=5865");
  assert.equal(channelsCommand(["X1", "Y2"]), null);
  assert.equal(BANDS.length, 6);
});
