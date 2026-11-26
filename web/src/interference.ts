// 干扰信号检测 + 标记。GPL-3.0-or-later.
//
// 算法（per channel）：
//   1. peak 比 floor 高出 interferencePeakDB（默认 25 dB）→ 明显能量堆积
//   2. obw 宽度比 nominal 带宽宽 interferenceObwRatio（默认 1.5x）→ 宽带干扰
//   3. 同一 frequency 上有多个频道同时满足条件 → 互扰
//   任一命中即判为干扰。返回 { level, reasons } 供 UI 决定标记轻重。

import type { Store } from "./model/store";
import { CHF } from "./proto/frames";

export interface InterferenceResult {
  channelId: number;
  freqKhz: number;
  level: "info" | "warn" | "critical";
  reasons: string[];  // 可读原因：["peak+31dB above floor", "OBW 1.6x nominal"]
  peakAboveFloor?: number;
  obwRatio?: number;
}

export interface InterferenceOptions {
  /** peak - floor 超过此 dB 判干扰（默认 25 dB）*/
  peakDb: number;
  /** obw / nominalObw 超过此倍数判宽带干扰（默认 1.5）*/
  obwRatio: number;
}

const DEFAULTS: InterferenceOptions = { peakDb: 25, obwRatio: 1.5 };

/** 返回每个频道的干扰检测结果；无干扰则该频道不在返回 Map 里。*/
export function detectInterference(store: Store, opts: Partial<InterferenceOptions> = {}): Map<number, InterferenceResult> {
  const o = { ...DEFAULTS, ...opts };
  const map = new Map<number, InterferenceResult>();
  const p = store.profile;
  if (!p) return map;

  // 默认 5 MHz nominal bandwidth（race band）
  const nominalObwHz = 5e6;

  p.channels.forEach((ch, id) => {
    const cs = store.channels[id];
    const m = cs?.latest;
    if (!m || !(m.flags & CHF.SIGNAL)) return;
    const occupied = (m.flags & CHF.SIGNAL) !== 0 && !(m.flags & CHF.NO_CENTROID);
    const reasons: string[] = [];
    let worstLevel: InterferenceResult["level"] = "info";

    // Check 1: peak above floor
    if (m.peak !== null && m.floor !== null) {
      const above = m.peak - m.floor;
      if (above >= o.peakDb) {
        reasons.push(`peak+${above.toFixed(0)}dB above floor`);
        worstLevel = above >= o.peakDb + 8 ? "critical" : "warn";
      }
    }

    // Check 2: OBW wider than nominal
    if (occupied && m.obwLoHz !== null && m.obwHiHz !== null) {
      const obw = m.obwHiHz - m.obwLoHz;
      const ratio = obw / nominalObwHz;
      if (ratio >= o.obwRatio) {
        reasons.push(`OBW ${ratio.toFixed(1)}× nominal`);
        if (worstLevel === "info") worstLevel = "warn";
      }
    }

    // Check 3: excessive centroid offset (signal drifted more than 400 kHz from nominal)
    if (occupied && m.centroidOffHz !== null && Math.abs(m.centroidOffHz) > 400e3) {
      reasons.push(`centroid ${(m.centroidOffHz/1e3).toFixed(0)} kHz off nominal`);
    }

    if (reasons.length) {
      map.set(id, {
        channelId: id,
        freqKhz: ch.khz,
        level: worstLevel,
        reasons,
        peakAboveFloor: m.peak !== null && m.floor !== null ? m.peak - m.floor : undefined,
        obwRatio: m.obwLoHz !== null && m.obwHiHz !== null ? (m.obwHiHz - m.obwLoHz) / nominalObwHz : undefined,
      });
    }
  });

  // Cross-check: if multiple channels in the band (±8 MHz) all flagged → mutual interference upgrade
  const flagged = [...map.values()];
  for (const a of flagged) {
    const near = flagged.filter(b => b.channelId !== a.channelId && Math.abs(b.freqKhz - a.freqKhz) <= 8_000);
    if (near.length >= 1 && a.level !== "critical") {
      a.reasons.push(`mutual with ch${near.map(b => b.channelId).join(",")}`);
      if (a.level === "info") a.level = "warn";
    }
  }

  return map;
}
