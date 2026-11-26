"""干扰信号检测规则插件。

后端做两件事：
1. feed()：从 /ws/live 帧里找"连续多档电平显著高出邻档"的干扰段，产出 events。
2. stats()：返回检测到的干扰段计数、最近一次事件摘要。

前端 hook（frontend_hooks: ["interference-detector"]）在 canvas 上叠加悬浮标记，
跟 channel-matrix / combined-spectrum / channel-detail 三个窗口联动。
"""

from __future__ import annotations

from collections import deque
from typing import Any, Mapping

from app.plugins.base import Finding, FrameBatch

CONFIG_KEYS = ("interference_threshold_db", "min_span_slots")


def create_plugin():
    class InterferenceOverlayPlugin:
        CONFIG_KEYS = CONFIG_KEYS

        def __init__(self) -> None:
            self._interference_segments: deque[dict[str, Any]] = deque(maxlen=500)
            self._total_events = 0
            self._last_event_at: str | None = None

        def feed(self, batch: Any, config: Mapping[str, Any]) -> list[Finding]:
            """对 incoming batch 跑干扰检测，命中就返回宿主可直接写库的 Finding。"""
            threshold = config["interference_threshold_db"]
            min_span = config["min_span_slots"]

            findings: list[Finding] = []
            try:
                samples = self._extract_samples(batch)
            except Exception:
                return findings

            segments = self._find_interference_segments(samples, threshold, min_span)
            observed_at = self._observed_at(batch)
            for seg in segments:
                evidence = {
                    "start": seg["start"],
                    "end": seg["end"],
                    "span": seg["end"] - seg["start"] + 1,
                    "max_rssi_db": seg["max_rssi"],
                    "baseline_db": seg["baseline"],
                    "excess_db": seg["excess"],
                    "at": observed_at,
                }
                findings.append(
                    Finding(
                        kind="interference",
                        slot=seg["start"],
                        metric="rssi",
                        value=seg["max_rssi"],
                        threshold=threshold,
                        evidence=evidence,
                    )
                )
                self._interference_segments.append(dict(evidence))
                self._total_events += 1
                self._last_event_at = observed_at
            return findings

        def stats(self) -> dict[str, Any]:
            active = self._interference_segments[-1] if self._interference_segments else None
            return {
                "total_events": self._total_events,
                "active_segments": len(self._interference_segments),
                "last_at": self._last_event_at,
                "active": active,
            }

        # ---- helpers --------------------------------------------------------

        @staticmethod
        def _observed_at(batch: Any) -> str | None:
            if isinstance(batch, FrameBatch):
                return batch.ts.isoformat()
            if isinstance(batch, dict):
                value = batch.get("ts", batch.get("at"))
                return value.isoformat() if hasattr(value, "isoformat") else value
            if isinstance(batch, list):
                for row in batch:
                    value = InterferenceOverlayPlugin._observed_at(row)
                    if value is not None:
                        return value
            return None

        @staticmethod
        def _extract_samples(batch: Any) -> dict[int, float]:
            """抽 {slot: rssi_db}；真实宿主走 FrameBatch，同时保留帧 dict/list 兼容。"""
            out: dict[int, float] = {}
            if isinstance(batch, FrameBatch):
                for point in batch.points:
                    out[point.slot] = point.rssi
            elif isinstance(batch, dict):
                # /ws/live 单帧：{"channels": {slot: {rssi: ...}}}
                if "channels" in batch and isinstance(batch["channels"], dict):
                    for slot, ch in batch["channels"].items():
                        if isinstance(ch, dict) and "rssi" in ch:
                            out[int(slot)] = float(ch["rssi"])
                elif "samples" in batch and isinstance(batch["samples"], list):
                    for pt in batch["samples"]:
                        if isinstance(pt, dict) and "tick" in pt and "rssi_db" in pt:
                            out[int(pt["tick"])] = float(pt["rssi_db"])
            elif isinstance(batch, list):
                for row in batch:
                    if isinstance(row, dict):
                        out.update(InterferenceOverlayPlugin._extract_samples(row))
            return out

        @staticmethod
        def _find_interference_segments(
            samples: dict[int, float],
            threshold_db: float,
            min_span: int,
        ) -> list[dict[str, Any]]:
            """在槽位轴上扫一遍，找"连续 N 档电平都比均值高出 threshold"的段。"""
            if len(samples) < min_span + 2:
                return []
            sorted_slots = sorted(samples.keys())
            baseline = sum(samples.values()) / len(samples)
            segments: list[dict[str, Any]] = []
            run_start: int | None = None
            run_samples: list[float] = []

            for slot in sorted_slots:
                rssi = samples[slot]
                if rssi - baseline >= threshold_db:
                    if run_start is None:
                        run_start = slot
                        run_samples = []
                    run_samples.append(rssi)
                else:
                    if run_start is not None and len(run_samples) >= min_span:
                        segments.append({
                            "start": run_start,
                            "end": slot - 1,
                            "max_rssi": max(run_samples),
                            "baseline": baseline,
                            "excess": max(run_samples) - baseline,
                        })
                    run_start = None
                    run_samples = []
            # 收尾
            if run_start is not None and len(run_samples) >= min_span:
                segments.append({
                    "start": run_start,
                    "end": sorted_slots[-1],
                    "max_rssi": max(run_samples),
                    "baseline": baseline,
                    "excess": max(run_samples) - baseline,
                })
            return segments

    return InterferenceOverlayPlugin()
