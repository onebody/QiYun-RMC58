/**
 * 拼接几何的账：**期望值全部手算**，不拿实现算一份期望出来。
 *
 * 两段 LO 的摆放（kHz）：A `lo=1000`、`startOff=-30`、`bin=20`、4 bin → 覆盖 [970, 1050]；
 * B `lo=1060`、`startOff=-30`、`bin=20`、4 bin → 覆盖 [1030, 1110]。两段在 1030..1050 重叠。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { STALE_MS, bandOf, composite, fresh } from "../spectrum.js";

const row = (loKhz, db, extra = {}) => ({
  loKhz,
  startOffHz: -30000,
  binHz: 20000,
  detector: 1,
  db,
  at: 0,
  ...extra,
});
const A = row(1000, [-100, -90, -80, -70]);
const B = row(1060, [-60, -50, -40, -30]);

test("bandOf：起止来自帧本身，不是配置", () => {
  assert.deepEqual(bandOf([A, B]), [970, 1110]);
  assert.equal(bandOf([]), null);
  // 缺 binHz 的段拼不出宽度：跳过它，而不是拿 0 宽去圈一个频段。
  assert.equal(bandOf([row(1000, [-1], { binHz: 0 })]), null);
});

test("fresh：超过窗口的段不再参与拼接；窗口就是 3 秒", () => {
  const rows = new Map([
    [1000, row(1000, [-1], { at: 90_000 })],
    [1060, row(1060, [-1], { at: 84_000 })],
  ]);
  assert.deepEqual(fresh(rows, 90_000).map((entry) => entry.loKhz), [1000]);
  assert.deepEqual(fresh(rows, 93_000).map((entry) => entry.loKhz), [1000], "正好 3 秒还算新鲜");
  assert.deepEqual(fresh(rows, 93_001), [], "过了 3 秒一段不留");
  assert.deepEqual(fresh(rows, 89_000).map((entry) => entry.loKhz), [1000], "帧比本机时钟略早不算过期");
  const same = new Map([
    [1060, row(1060, [-1], { at: 90_000 })],
    [1000, row(1000, [-1], { at: 90_000 })],
  ]);
  assert.deepEqual(fresh(same, 90_000).map((entry) => entry.loKhz), [1000, 1060], "按 LO 升序，与插入顺序无关");
  assert.deepEqual(fresh(null, 0), []);
  assert.equal(STALE_MS, 3000);
});

test("composite：重叠区取 LO 最近的那一段，取不到 bin 就是 NaN", () => {
  // 窗口 1010..1070、3 像素：中心 1020 / 1040 / 1060。
  // 1020：A 的 bin round((1020-970)/20)=3 → -70（LO 距 20）；B 的 bin round(-0.5)=-0 → -60（LO 距 40）→ A。
  // 1040：A 的 bin round(3.5)=4 越界；B 的 bin round(0.5)=1 → -50 → B。
  // 1060：A 越界；B 的 bin round(1.5)=2 → -40 → B。
  assert.deepEqual([...composite([A, B], 1010, 1070, 3)], [-70, -50, -40]);
  // 入参顺序不影响结果：平局与重叠都由 LO 距离定。
  assert.deepEqual([...composite([B, A], 1010, 1070, 3)], [-70, -50, -40]);
});

test("composite：project 换成最大保持数组，窗口外仍是 NaN", () => {
  const hold = new Map([[1000, new Float32Array([-70, -60, -50, -40])]]);
  // 窗口 970..1010、2 像素：中心 980 / 1000 → 最大保持的 bin 1 / bin 2。
  assert.deepEqual([...composite([A], 970, 1010, 2, (entry) => hold.get(entry.loKhz))], [-60, -50]);
  const gap = composite([A], 1200, 1240, 2);
  assert.equal(gap.every((value) => Number.isNaN(value)), true);
  assert.equal(composite([], 0, 1, 2).every((value) => Number.isNaN(value)), true);
});