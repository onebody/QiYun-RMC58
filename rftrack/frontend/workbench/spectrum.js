/**
 * 频谱拼接几何：只做数，不碰 DOM，两张图共用。口径照旧控制台
 * （`web/src/views/panorama.ts` 的 composite）：每像素取 LO 最近那一段的最近 bin，
 * 取不到就是 NaN 空隙——不插值，不拿 0 冒充"这里有读数"。
 */

/** 一段频谱超过多久没更新就不再参与拼接（换 LO 计划时旧段自然退出）。 */
export const STALE_MS = 3000;

/** 新鲜段，按 LO 升序。`spectra` 是 `live.js` 节点行里的 Map。 */
export function fresh(spectra, nowMs, staleMs = STALE_MS) {
  const out = [];
  if (!spectra) return out;
  for (const row of spectra.values()) {
    if (nowMs - row.at <= staleMs) out.push(row);
  }
  return out.sort((a, b) => a.loKhz - b.loKhz);
}

/** 拼接后的频段 [f0, f1] kHz；没有可用段回 null。 */
export function bandOf(segments) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const row of segments) {
    if (!row.db.length || !row.binHz) continue;
    const start = row.loKhz + row.startOffHz / 1000;
    const end = start + (row.db.length * row.binHz) / 1000;
    if (start < lo) lo = start;
    if (end > hi) hi = end;
  }
  return lo === Infinity ? null : [lo, hi];
}

/**
 * 频段 → 像素序列。`project(row)` 取哪组值（实时 `db` 或最大保持数组），
 * 返回值与 `row.db.length` 对齐。窗口外/没有段覆盖的像素是 NaN。
 *
 * 平局（两段 LO 一样近）归 LO 更小的那一段：先按 LO 排序再比，结果与入参顺序无关。
 */
export function composite(segments, f0Khz, f1Khz, width, project = (row) => row.db) {
  const out = new Float32Array(width).fill(NaN);
  if (!segments.length || width <= 0 || !(f1Khz > f0Khz)) return out;
  const best = new Float32Array(width).fill(Infinity);
  const ordered = [...segments].sort((a, b) => a.loKhz - b.loKhz);
  for (const row of ordered) {
    const values = project(row);
    if (!values || !values.length || !row.binHz) continue;
    const start = row.loKhz + row.startOffHz / 1000; // bin 0 的中心
    const binKhz = row.binHz / 1000;
    for (let x = 0; x < width; x += 1) {
      const f = f0Khz + ((x + 0.5) / width) * (f1Khz - f0Khz);
      const k = Math.round((f - start) / binKhz);
      if (k < 0 || k >= values.length) continue;
      const distance = Math.abs(f - row.loKhz);
      if (distance >= best[x]) continue;
      best[x] = distance;
      out[x] = values[k];
    }
  }
  return out;
}