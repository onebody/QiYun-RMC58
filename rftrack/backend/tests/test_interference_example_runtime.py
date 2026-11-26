"""示例干扰插件的真实运行契约：配置层、FrameBatch/Finding 与 PluginRuntime。"""

from __future__ import annotations

import json
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import select

from app.config import Settings
from app.models import PluginFinding, PluginRegistry, PluginState, to_utc, utcnow
from app.plugins.base import Finding, FrameBatch, SlotPoint
from app.services import config_layer, registry
from app.services.plugin_runtime import PluginRuntime
from plugin_host import loader
from plugin_host.spec import PluginManifest
from test_samples import add_site

ROOT = Path(__file__).resolve().parents[3]
PLUGIN_DIR = ROOT / "widscan_plugins" / "com.fpv.interference-overlay"
PLUGIN_ID = "com.fpv.interference-overlay"
CONFIG = {"interference_threshold_db": 30.0, "min_span_slots": 2}
RSSI = {0: -90.0, 1: -90.0, 2: -35.0, 3: -35.0, 4: -90.0, 5: -90.0}
AT = datetime(2026, 11, 27, 12, 0, 0, tzinfo=timezone.utc)


@pytest.fixture
def example():
    manifest = PluginManifest.from_dict(
        json.loads((PLUGIN_DIR / "manifest.json").read_text(encoding="utf-8"))
    )
    loaded = loader.load(PLUGIN_DIR, manifest)
    try:
        yield loaded
    finally:
        loader.unload(loaded)


def frame_batch(*, site_id: int = 1, gateway_id: int = 1, node_id: int = 1) -> FrameBatch:
    return FrameBatch(
        site_id=site_id,
        gateway_id=gateway_id,
        node_id=node_id,
        source="mock",
        ts=AT,
        seq=1,
        points=tuple(SlotPoint(slot=slot, rssi=rssi, ema=rssi) for slot, rssi in RSSI.items()),
    )


def test_example_config_keys_are_registered_with_effective_defaults(example):
    assert example.instance.CONFIG_KEYS == ("interference_threshold_db", "min_span_slots")
    settings = Settings()

    threshold = config_layer.spec_for("interference_threshold_db")
    assert threshold is not None
    assert threshold.kind == "float"
    assert threshold.layers == ("global", "site")
    assert config_layer.platform_default(settings, threshold) == 30
    assert threshold.minimum is not None and threshold.minimum < 30
    assert threshold.maximum is not None and threshold.maximum > 30
    assert config_layer.validate(settings, threshold.name, 30) is None
    assert config_layer.validate(settings, threshold.name, threshold.minimum - 1) == "out_of_range"
    assert config_layer.validate(settings, threshold.name, threshold.maximum + 1) == "out_of_range"

    span = config_layer.spec_for("min_span_slots")
    assert span is not None
    assert span.kind == "int"
    assert span.layers == ("global", "site")
    assert config_layer.platform_default(settings, span) == 2
    declared = next(row for row in config_layer.schema_document(settings) if row["key"] == span.name)
    assert declared["minimum"] is not None and 1 <= declared["minimum"] < 2
    assert declared["maximum"] is not None and declared["maximum"] > 2
    assert config_layer.validate(settings, span.name, 2) is None
    assert config_layer.validate(settings, span.name, declared["minimum"] - 1) == "out_of_range"
    assert config_layer.validate(settings, span.name, declared["maximum"] + 1) == "out_of_range"
    assert config_layer.validate(settings, span.name, 2.5) == "wrong_type"


def test_example_manifest_matches_registered_config_keys_and_defaults(example):
    settings = Settings()
    assert set(example.manifest.config_schema) == set(example.instance.CONFIG_KEYS)
    for key in example.instance.CONFIG_KEYS:
        spec = config_layer.spec_for(key)
        assert spec is not None
        assert example.manifest.config_schema[key]["default"] == config_layer.platform_default(settings, spec)


def test_example_reads_real_framebatch_points_and_returns_findings(example):
    findings = example.instance.feed(frame_batch(), CONFIG)

    assert len(findings) == 1
    finding = findings[0]
    assert isinstance(finding, Finding)
    assert finding.kind == "interference"
    assert finding.slot == 2
    assert finding.metric == "rssi"
    assert finding.value == -35.0
    assert finding.threshold == 30.0
    baseline = sum(RSSI.values()) / len(RSSI)
    assert finding.evidence == {
        "start": 2,
        "end": 3,
        "span": 2,
        "max_rssi_db": -35.0,
        "baseline_db": pytest.approx(baseline),
        "excess_db": pytest.approx(-35.0 - baseline),
        "at": AT.isoformat(),
    }
    assert not hasattr(finding, "plugin_id")
    assert {"site_id", "gateway_id", "node_id", "source", "plugin_id"}.isdisjoint(finding.evidence)


@pytest.mark.parametrize(
    "batch",
    [
        {"channels": {str(slot): {"rssi": rssi} for slot, rssi in RSSI.items()}},
        [{"samples": [{"tick": slot, "rssi_db": rssi} for slot, rssi in RSSI.items()]}],
    ],
    ids=["live-frame-dict", "list-of-frame-dicts"],
)
def test_example_keeps_dict_and_list_input_compatibility(example, batch):
    findings = example.instance.feed(batch, CONFIG)
    assert len(findings) == 1
    assert isinstance(findings[0], Finding)
    assert (findings[0].slot, findings[0].evidence["start"], findings[0].evidence["end"]) == (
        2,
        2,
        3,
    )


@pytest.mark.parametrize("config", [{}, {"interference_threshold_db": 30.0}, {"min_span_slots": 2}])
def test_example_has_no_literal_config_fallback(example, config):
    with pytest.raises(KeyError):
        example.instance.feed(frame_batch(), config)


def test_example_stats_history_is_bounded(example):
    for _ in range(505):
        assert len(example.instance.feed(frame_batch(), CONFIG)) == 1

    stats = example.instance.stats()
    assert stats["total_events"] == 505
    assert stats["active_segments"] == 500
    assert stats["last_at"] == AT.isoformat()
    assert stats["active"]["start"] == 2


def test_example_runs_through_real_plugin_runtime_and_persists_finding(client, example):
    where = add_site(client, "example", "示例场地", 6)
    with client.app.state.db.scope() as session:
        registry.sync(session, installed=[example.manifest])
        session.get(PluginRegistry, PLUGIN_ID).enabled = True

    runtime = PluginRuntime(
        client.app.state.db,
        replace(client.app.state.settings, plugins_enabled=True),
        implementations={PLUGIN_ID: type(example.instance)},
    )
    runtime.refresh()
    batch = frame_batch(
        site_id=where["site"], gateway_id=where["gateway"], node_id=where["node"]
    )
    assert runtime.offer(batch) == "queued"
    result = runtime.run_once(now=AT)

    assert result == {"written": 1, "batches": 1, "errors": 0, "plugins": 1}
    assert runtime.batches_lost == 0
    assert runtime.last_error is None
    with client.app.state.db.scope() as session:
        [row] = session.execute(select(PluginFinding)).scalars().all()
        state = session.get(PluginState, PLUGIN_ID)
        assert state.status == "running"

    assert to_utc(row.ts) == AT
    assert (row.site_id, row.gateway_id, row.node_id) == (
        where["site"],
        where["gateway"],
        where["node"],
    )
    assert row.source == "mock"
    assert row.plugin_id == PLUGIN_ID
    assert row.kind == "interference"
    assert row.slot == 2
    assert row.metric == "rssi"
    assert row.value == -35.0
    assert row.threshold == 30.0
    evidence = json.loads(row.evidence_json)
    assert evidence["start"] == 2 and evidence["end"] == 3 and evidence["span"] == 2
    assert evidence["at"] == AT.isoformat()
    assert {"site_id", "gateway_id", "node_id", "source", "plugin_id"}.isdisjoint(evidence)


def test_example_findings_endpoint_is_site_scoped_and_uses_effective_threshold(client, example):
    first = add_site(client, "first", "第一场地", 6)
    second = add_site(client, "second", "第二场地", 6)
    response = client.put(
        f"/api/settings/site/{second['site']}",
        json={"settings": {"interference_threshold_db": 34}},
    )
    assert response.status_code == 200, response.text
    with client.app.state.db.scope() as session:
        registry.sync(session, installed=[example.manifest])
        session.get(PluginRegistry, PLUGIN_ID).enabled = True

    runtime = PluginRuntime(
        client.app.state.db,
        replace(client.app.state.settings, plugins_enabled=True),
        implementations={PLUGIN_ID: type(example.instance)},
    )
    runtime.refresh()
    moment = utcnow() - timedelta(seconds=1)
    for offset, where in enumerate((first, second)):
        batch = replace(
            frame_batch(site_id=where["site"], gateway_id=where["gateway"], node_id=where["node"]),
            ts=moment + timedelta(milliseconds=offset),
        )
        assert runtime.offer(batch) == "queued"
    assert runtime.run_once(now=moment + timedelta(seconds=1))["written"] == 2

    for where, threshold in ((first, 30.0), (second, 34.0)):
        response = client.get(
            f"/api/plugins/{PLUGIN_ID}/findings",
            params={"site": where["site"], "seconds": 30},
        )
        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["site_id"] == where["site"]
        assert payload["plugin_id"] == PLUGIN_ID
        [finding] = payload["findings"]
        assert finding["site_id"] == where["site"]
        assert finding["gateway_id"] == where["gateway"]
        assert finding["node_id"] == where["node"]
        assert finding["kind"] == "interference"
        assert finding["threshold"] == threshold
        assert finding["source"] == "mock"
        assert finding["evidence"]["start"] == 2
        assert finding["evidence"]["end"] == 3
        assert finding["evidence"]["excess_db"] == pytest.approx(
            max(RSSI.values()) - sum(RSSI.values()) / len(RSSI)
        )
        assert finding["producer"].startswith(f"rule:{PLUGIN_ID}@")

    response = client.get(
        f"/api/plugins/{PLUGIN_ID}/findings",
        params={"site": first["site"], "seconds": 30, "limit": 1},
    )
    assert response.status_code == 200
    assert len(response.json()["findings"]) == 1
    assert client.get(
        f"/api/plugins/{PLUGIN_ID}/findings", params={"site": 999999}
    ).status_code == 404
    assert client.get(
        f"/api/plugins/{PLUGIN_ID}/findings",
        params={"site": first["site"], "seconds": 0},
    ).status_code == 422
