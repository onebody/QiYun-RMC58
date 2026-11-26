from __future__ import annotations

import asyncio
import importlib
import io
import json
import os
import shutil
import subprocess
import sys
import threading
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import select
from starlette.requests import Request

import _bootstrap_plugin_host as bootstrap
from app.config import Settings
from app.main import create_app
from app.models import PluginLog, PluginRegistry, PluginState
from app.plugins import IMPLEMENTATIONS
from plugin_host import loader
from plugin_host.capabilities import DataSourcePlugin, EventHandlerPlugin, RulePlugin
from plugin_host.loader import LoadedPlugin
from plugin_host.manager import HookSlots, PluginEntry, PluginManager, PluginStatus
from plugin_host.spec import PluginManifest
plugin_router = importlib.import_module("plugin_host.router")

ROOT = Path(__file__).resolve().parents[3]


def isolated_app(db_path: Path, plugin_dir: Path):
    return create_app(
        Settings(
            db_path=db_path,
            plugin_dir=plugin_dir,
            dialer_enabled=False,
            retention_purge_enabled=False,
            capture_enabled=False,
            plugins_enabled=False,
            alert_engine_enabled=False,
            target_engine_enabled=False,
        )
    )


def plugin_zip(
    plugin_id: str,
    *,
    extra: dict[str, bytes] | None = None,
    caps: list[str] | None = None,
    entry: str = "plugin:create",
    version: str = "1.0.0",
) -> bytes:
    manifest = {
        "id": plugin_id,
        "version": version,
        "entry": entry,
        "caps": ["web-panel"] if caps is None else caps,
    }
    files = {
        "manifest.json": json.dumps(manifest).encode(),
        "plugin.py": b"def create():\n    return object()\n",
        "panel/index.html": b"<p>panel</p>\n",
    }
    files.update(extra or {})
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return buffer.getvalue()


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/api/v1/ext/plugins/install"),
        ("DELETE", "/api/v1/ext/plugins/com.example.missing"),
        ("POST", "/api/v1/ext/plugins/com.example.missing/enable"),
        ("POST", "/api/v1/ext/plugins/com.example.missing/disable"),
        ("POST", "/api/v1/ext/plugins/com.example.missing/reload"),
    ],
)
def test_remote_plugin_writes_require_admin(db_path, tmp_path, method, path):
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("192.0.2.10", 50000)) as client:
        response = client.request(method, path)
    assert response.status_code == 403
    assert response.json()["detail"] == "plugin admin authorization required"


def test_remote_upload_cannot_execute_plugin_code(db_path, tmp_path):
    marker = tmp_path / "executed"
    code = f"from pathlib import Path\ndef create():\n    Path({str(marker)!r}).write_text('executed')\n    return object()\n"
    archive = plugin_zip("com.example.remote", extra={"plugin.py": code.encode()})
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("192.0.2.10", 50000)) as client:
        response = client.post(
            "/api/v1/ext/plugins/install",
            files={"file": ("remote.zip", archive, "application/zip")},
        )
    assert response.status_code == 403
    assert not marker.exists()
    assert not (tmp_path / "plugins" / "com.example.remote").exists()


def test_configured_admin_token_denies_missing_or_wrong_credentials(db_path, tmp_path):
    app = isolated_app(db_path, tmp_path / "plugins")
    object.__setattr__(app.state.settings, "plugin_admin_token", "test-admin-token")
    with TestClient(app, client=("192.0.2.10", 50000)) as client:
        for headers in ({}, {"Authorization": "Bearer wrong-token"}):
            response = client.post(
                "/api/v1/ext/plugins/com.example.missing/enable", headers=headers
            )
            assert response.status_code == 403
        response = client.post(
            "/api/v1/ext/plugins/com.example.missing/enable",
            headers={"Authorization": "Bearer test-admin-token"},
        )
        assert response.status_code == 404


def test_loopback_plugin_writes_do_not_need_a_token_by_default(db_path, tmp_path):
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post("/api/v1/ext/plugins/com.example.missing/enable")
    assert response.status_code == 404


def test_plugin_admin_token_is_loaded_from_environment():
    settings = Settings.from_env({"RFTRACK_PLUGIN_ADMIN_TOKEN": "environment-token"})
    assert settings.plugin_admin_token == "environment-token"
    assert Settings.from_env({"RFTRACK_PLUGIN_ADMIN_TOKEN": ""}).plugin_admin_token is None


def test_bootstrap_points_at_the_repository_root(monkeypatch):
    assert bootstrap._PLUGIN_HOST == ROOT / "plugin_host"
    assert bootstrap.default_plugin_dir() == ROOT / "widscan_plugins"
    monkeypatch.setattr(sys, "path", [entry for entry in sys.path if entry != str(ROOT)])
    bootstrap.ensure_plugin_host_on_path()
    assert sys.path[0] == str(ROOT)


def test_main_fallback_points_at_the_repository_root(tmp_path):
    root = tmp_path / "repo"
    backend = root / "rftrack" / "backend"
    shutil.copytree(ROOT / "rftrack" / "backend" / "app", backend / "app")
    shutil.copytree(ROOT / "plugin_host", root / "plugin_host")
    env = os.environ.copy()
    env["PYTHONPATH"] = os.pathsep.join((str(backend), str(root), str(ROOT / "rftrack" / "backend")))
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "from app.main import _plugin_host_default_dir; print(_plugin_host_default_dir)",
        ],
        env=env,
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=True,
    )
    assert Path(result.stdout.strip()) == root / "widscan_plugins"


def test_app_fixture_does_not_load_the_shipped_plugin_directory(client, tmp_path):
    assert client.app.state.plugin_manager._plugin_dir == tmp_path / "plugins"


def test_docker_build_uses_the_repository_as_context():
    compose = (ROOT / "rftrack/deploy/docker-compose.yml").read_text()
    dockerfile = (ROOT / "rftrack/deploy/Dockerfile").read_text()
    assert "context: ../.." in compose
    assert "RFTRACK_PLUGIN_DIR: /data/plugins" in compose
    assert "COPY repo/" not in dockerfile
    assert "COPY widscan_plugins /data/plugins" in dockerfile
    assert "RFTRACK_PLUGIN_DIR=/data/plugins" in dockerfile
    dockerignore = (ROOT / ".dockerignore").read_text()
    assert "**/__pycache__" in dockerignore
    assert "**/*.py[cod]" in dockerignore
    for source in ("rftrack/backend", "rftrack/frontend", "plugin_host", "widscan_plugins"):
        assert (ROOT / source).is_dir()


def test_systemd_plugin_directory_is_writable():
    service = (ROOT / "rftrack/deploy/rftrack.service").read_text()
    env_example = (ROOT / "rftrack/deploy/rftrack.env.example").read_text()
    assert "Environment=RFTRACK_PLUGIN_DIR=/opt/rftrack/data/plugins" in service
    assert "ReadWritePaths=/opt/rftrack/data" in service
    assert "RFTRACK_PLUGIN_DIR=/opt/rftrack/data/plugins" in env_example


def test_shipped_example_plugins_load():
    errors = []
    loaded = []
    try:
        for package, manifest in loader.scan(ROOT / "widscan_plugins"):
            try:
                loaded.append(loader.load(package, manifest))
            except loader.PluginLoadError as exc:
                errors.append(f"{manifest.id}: {exc}")
    finally:
        for item in loaded:
            loader.unload(item)
    assert errors == []


@pytest.mark.parametrize("mode", ["zip", "path"])
def test_install_heavy_work_does_not_block_the_event_loop(tmp_path, monkeypatch, mode):
    manifest = SimpleNamespace(id="com.example.async-install")
    manager = SimpleNamespace(
        _plugin_dir=tmp_path / "plugins",
        entries={},
        get=lambda _plugin_id: {"plugin_id": manifest.id},
    )
    manager._plugin_dir.mkdir()
    app = SimpleNamespace(state=SimpleNamespace(
        settings=SimpleNamespace(plugin_admin_token=None),
        plugin_manager=manager,
    ))
    if mode == "zip":
        boundary = "----fixture-boundary"
        payload = (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="file"; filename="fixture.zip"\r\n'
            "Content-Type: application/zip\r\n\r\n"
        ).encode() + plugin_zip(manifest.id) + f"\r\n--{boundary}--\r\n".encode()
        content_type = f"multipart/form-data; boundary={boundary}"
    else:
        incoming = tmp_path / "incoming"
        incoming.mkdir()
        payload = json.dumps({"source_path": str(incoming)}).encode()
        content_type = "application/json"

    heavy_started = threading.Event()

    def slow_unzip(_content):
        heavy_started.set()
        threading.Event().wait(0.12)
        return tmp_path, tmp_path

    def slow_path(_manager, _source, *, force):
        heavy_started.set()
        threading.Event().wait(0.12)
        return manifest

    monkeypatch.setattr(plugin_router, "_unzip_to_temp", slow_unzip)
    monkeypatch.setattr(plugin_router, "_install_path", slow_path)
    monkeypatch.setattr(plugin_router, "_install_extracted", lambda *_args, **_kwargs: manifest)
    sent = False

    async def receive():
        nonlocal sent
        if sent:
            return {"type": "http.disconnect"}
        sent = True
        return {"type": "http.request", "body": payload, "more_body": False}

    request = Request({
        "type": "http",
        "method": "POST",
        "path": "/api/v1/ext/plugins/install",
        "headers": [(b"content-type", content_type.encode())],
        "client": ("127.0.0.1", 50000),
        "app": app,
    }, receive)

    async def exercise():
        ticks = 0
        done = False

        async def heartbeat():
            nonlocal ticks
            while not done:
                await asyncio.sleep(0.01)
                ticks += 1

        beat = asyncio.create_task(heartbeat())
        result = await plugin_router.install_plugin(request)
        done = True
        await beat
        assert heavy_started.is_set()
        return ticks, result

    ticks, result = asyncio.run(exercise())
    assert ticks >= 3, "解压或目录安装阻塞事件循环时，其他协程会一起停摆"
    assert result["plugin"]["plugin_id"] == manifest.id


def test_chunked_upload_limit_is_enforced_before_multipart_parsing(db_path, tmp_path, monkeypatch):
    monkeypatch.setattr(plugin_router, "MAX_UPLOAD_BYTES", 64)
    monkeypatch.setattr(plugin_router, "MAX_REQUEST_OVERHEAD_BYTES", 32)

    async def forbidden_form(*_args, **_kwargs):
        raise AssertionError("超限请求不应进入 multipart 解析或磁盘 spool")

    monkeypatch.setattr(Request, "form", forbidden_form)
    app = isolated_app(db_path, tmp_path / "plugins")
    boundary = "----chunked-limit"
    payload = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="file"; filename="large.zip"\r\n'
        "Content-Type: application/zip\r\n\r\n"
    ).encode() + b"x" * 200 + f"\r\n--{boundary}--\r\n".encode()

    def chunks():
        for offset in range(0, len(payload), 17):
            yield payload[offset:offset + 17]

    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post(
            "/api/v1/ext/plugins/install",
            content=chunks(),
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        )
    assert response.status_code == 413
    assert response.json()["detail"] == "上传请求超过大小限制"


def test_zip_upload_rejects_path_traversal(db_path, tmp_path, monkeypatch):
    unpack = tmp_path / "unpack"
    monkeypatch.setattr(plugin_router.tempfile, "mkdtemp", lambda **_: str(unpack))
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post(
            "/api/v1/ext/plugins/install",
            files={"file": ("evil.zip", plugin_zip("com.example.evil", extra={"../escaped.txt": b"bad"}), "application/zip")},
        )
    assert response.status_code == 400
    assert not (tmp_path / "escaped.txt").exists()
    assert not unpack.exists()


@pytest.mark.parametrize("use_symlink", [False, True])
def test_path_install_cannot_read_outside_the_managed_plugin_directory(
    db_path, tmp_path, use_symlink
):
    plugin_dir = tmp_path / "plugins"
    plugin_dir.mkdir()
    source = tmp_path / "outside"
    source.mkdir()
    marker = tmp_path / "path-executed"
    (source / "manifest.json").write_text(json.dumps({
        "id": "com.example.outside",
        "version": "1.0.0",
        "entry": "plugin:create",
        "caps": [],
    }))
    (source / "plugin.py").write_text(
        f"from pathlib import Path\ndef create():\n    Path({str(marker)!r}).write_text('executed')\n    return object()\n"
    )
    supplied = plugin_dir / "incoming"
    if use_symlink:
        supplied.symlink_to(source, target_is_directory=True)
    else:
        supplied = source
    app = isolated_app(db_path, plugin_dir)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post(
            "/api/v1/ext/plugins/install", json={"source_path": str(supplied)}
        )
    assert response.status_code == 403
    assert not marker.exists()
    assert not (plugin_dir / "com.example.outside").exists()


def test_path_install_accepts_a_package_inside_the_managed_plugin_directory(db_path, tmp_path):
    plugin_dir = tmp_path / "plugins"
    source = plugin_dir / "incoming" / "com.example.inside"
    source.mkdir(parents=True)
    (source / "manifest.json").write_text(json.dumps({
        "id": "com.example.inside",
        "version": "1.0.0",
        "entry": "plugin:create",
        "caps": [],
    }))
    (source / "plugin.py").write_text("def create():\n    return object()\n")
    app = isolated_app(db_path, plugin_dir)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post(
            "/api/v1/ext/plugins/install", json={"source_path": str(source)}
        )
    assert response.status_code == 200
    assert (plugin_dir / "com.example.inside" / "plugin.py").is_file()


@pytest.mark.parametrize("entry_kind", ["relative", "absolute"])
def test_loader_rejects_entry_modules_outside_the_plugin_directory(tmp_path, entry_kind):
    plugin_dir = tmp_path / "plugin"
    plugin_dir.mkdir()
    outside = tmp_path / "outside.py"
    marker = tmp_path / "entry-executed"
    outside.write_text(
        f"from pathlib import Path\ndef create():\n    Path({str(marker)!r}).write_text('executed')\n    return object()\n"
    )
    module_path = "../outside" if entry_kind == "relative" else str(outside.with_suffix(""))
    manifest = PluginManifest.from_dict({
        "id": "com.example.entry",
        "version": "1.0.0",
        "entry": f"{module_path}:create",
        "caps": [],
    })
    with pytest.raises(loader.PluginLoadError, match="entry"):
        loader.load(plugin_dir, manifest)
    assert not marker.exists()


def test_loader_rejects_entry_module_symlink_outside_the_plugin_directory(tmp_path):
    plugin_dir = tmp_path / "plugin"
    plugin_dir.mkdir()
    outside = tmp_path / "outside.py"
    outside.write_text("def create():\n    return object()\n")
    (plugin_dir / "plugin.py").symlink_to(outside)
    manifest = PluginManifest.from_dict({
        "id": "com.example.entry",
        "version": "1.0.0",
        "entry": "plugin:create",
        "caps": [],
    })
    with pytest.raises(loader.PluginLoadError, match="entry"):
        loader.load(plugin_dir, manifest)


def test_zip_upload_rejects_oversized_content_before_opening_archive(tmp_path, monkeypatch):
    unpack = tmp_path / "unpack"
    monkeypatch.setattr(plugin_router.tempfile, "mkdtemp", lambda **_: str(unpack))
    monkeypatch.setattr(plugin_router, "MAX_UPLOAD_BYTES", 128, raising=False)
    with pytest.raises(HTTPException) as caught:
        plugin_router._unzip_to_temp(b"x" * 129)
    assert caught.value.status_code == 413
    assert not unpack.exists()


def test_zip_upload_rejects_too_many_files_and_cleans_temp_directory(tmp_path, monkeypatch):
    unpack = tmp_path / "unpack"
    monkeypatch.setattr(plugin_router.tempfile, "mkdtemp", lambda **_: str(unpack))
    monkeypatch.setattr(plugin_router, "MAX_ARCHIVE_FILES", 2, raising=False)
    archive = plugin_zip("com.example.files", extra={"one.txt": b"1", "two.txt": b"2"})
    with pytest.raises(HTTPException) as caught:
        plugin_router._unzip_to_temp(archive)
    assert caught.value.status_code == 413
    assert not unpack.exists()


def test_zip_upload_rejects_excessive_extracted_size_and_cleans_temp_directory(
    tmp_path, monkeypatch
):
    unpack = tmp_path / "unpack"
    monkeypatch.setattr(plugin_router.tempfile, "mkdtemp", lambda **_: str(unpack))
    monkeypatch.setattr(plugin_router, "MAX_EXTRACTED_BYTES", 128, raising=False)
    archive = plugin_zip("com.example.large", extra={"large.txt": b"x" * 129})
    with pytest.raises(HTTPException) as caught:
        plugin_router._unzip_to_temp(archive)
    assert caught.value.status_code == 413
    assert not unpack.exists()


def test_zip_without_manifest_cleans_its_temp_directory(tmp_path, monkeypatch):
    unpack = tmp_path / "unpack"
    monkeypatch.setattr(plugin_router.tempfile, "mkdtemp", lambda **_: str(unpack))
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("package/plugin.py", "def create():\n    return object()\n")
    with pytest.raises(HTTPException) as caught:
        plugin_router._unzip_to_temp(buffer.getvalue())
    assert caught.value.status_code == 400
    assert not unpack.exists()


def test_nested_zip_upload_cleans_the_entire_temp_directory(db_path, tmp_path, monkeypatch):
    unpack = tmp_path / "unpack"
    monkeypatch.setattr(plugin_router.tempfile, "mkdtemp", lambda **_: str(unpack))
    archive = plugin_zip("com.example.nested")
    nested = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(archive), "r") as source:
        with zipfile.ZipFile(nested, "w") as outer:
            for name in source.namelist():
                outer.writestr(f"package/{name}", source.read(name))
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post(
            "/api/v1/ext/plugins/install",
            files={"file": ("nested.zip", nested.getvalue(), "application/zip")},
        )
    assert response.status_code == 200
    assert not unpack.exists()


def test_loader_turns_factory_system_exit_into_a_plugin_load_error(tmp_path):
    plugin_dir = tmp_path / "plugin"
    plugin_dir.mkdir()
    (plugin_dir / "plugin.py").write_text("def create():\n    raise SystemExit(9)\n")
    manifest = PluginManifest.from_dict({
        "id": "com.example.exit",
        "version": "1.0.0",
        "entry": "plugin:create",
        "caps": [],
    })
    with pytest.raises(loader.PluginLoadError, match="SystemExit"):
        loader.load(plugin_dir, manifest)


@pytest.mark.parametrize("limit_name", ["MAX_UPLOAD_BYTES", "MAX_ARCHIVE_FILES", "MAX_EXTRACTED_BYTES"])
def test_directory_scan_enforces_zip_resource_limits(tmp_path, monkeypatch, limit_name):
    plugin_dir = tmp_path / "plugins"
    plugin_dir.mkdir()
    if limit_name == "MAX_ARCHIVE_FILES":
        archive = plugin_zip("com.example.scan", extra={"one.txt": b"1", "two.txt": b"2"})
        monkeypatch.setattr(loader, limit_name, 2, raising=False)
    elif limit_name == "MAX_EXTRACTED_BYTES":
        archive = plugin_zip("com.example.scan", extra={"large.txt": b"x" * 129})
        monkeypatch.setattr(loader, limit_name, 128, raising=False)
    else:
        archive = plugin_zip("com.example.scan")
        monkeypatch.setattr(loader, limit_name, 128, raising=False)
    (plugin_dir / "scan.zip").write_bytes(archive)
    assert loader.scan(plugin_dir) == []
    assert not (plugin_dir / ".unzipped" / "scan").exists()


def test_directory_scan_rejects_zip_path_traversal(tmp_path):
    plugin_dir = tmp_path / "plugins"
    plugin_dir.mkdir()
    (plugin_dir / "evil.zip").write_bytes(
        plugin_zip("com.example.evil", extra={"../escaped.txt": b"bad"})
    )
    assert loader.scan(plugin_dir) == []
    assert not (plugin_dir / "escaped.txt").exists()


def test_manifest_id_cannot_escape_the_plugin_directory(db_path, tmp_path):
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post(
            "/api/v1/ext/plugins/install",
            files={"file": ("evil.zip", plugin_zip("../../escaped-plugin"), "application/zip")},
        )
    assert response.status_code == 400
    assert not (tmp_path / "escaped-plugin").exists()


def test_panel_route_cannot_escape_the_plugin_directory(db_path, tmp_path):
    plugin_dir = tmp_path / "plugins"
    package = plugin_dir / "com.example.panel"
    package.mkdir(parents=True)
    manifest = {
        "id": "com.example.panel",
        "version": "1.0.0",
        "entry": "plugin:create",
        "caps": ["web-panel"],
        "panel_path": "../../outside",
    }
    (package / "manifest.json").write_text(json.dumps(manifest))
    (package / "plugin.py").write_text("def create():\n    return object()\n")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "index.html").write_text("secret")
    app = isolated_app(db_path, plugin_dir)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.get("/api/v1/ext/plugins/com.example.panel/panel/index.html")
    assert response.status_code == 403
    assert response.text != "secret"


class MultiCapabilityPlugin:
    CONFIG_KEYS = ()
    subscribes = ("sample",)

    def feed(self, batch, config):
        return []

    def stats(self):
        return {}

    def handle(self, ctx, event_type, data):
        return None

    def start(self, ctx):
        return None

    def stop(self):
        return None


def manager_with_loaded_plugin(tmp_path, hooks):
    manager = PluginManager(tmp_path / "plugins", hooks)
    manifest = PluginManifest.from_dict({
        "id": "com.example.lifecycle",
        "version": "1.0.0",
        "entry": "plugin:create",
        "caps": ["rule", "event-handler", "data-source", "web-panel"],
    })
    entry = PluginEntry(
        manifest=manifest,
        plugin_dir=tmp_path / "plugins" / manifest.id,
        status=PluginStatus.LOADED,
        loaded=LoadedPlugin(manifest, tmp_path, MultiCapabilityPlugin(), "test_lifecycle"),
    )
    manager._entries[manifest.id] = entry
    return manager, entry


def test_enable_rolls_back_registered_hooks_in_reverse_order(tmp_path):
    calls = []

    def fail_panel(*_args):
        calls.append("mount")
        raise RuntimeError("mount failed")

    hooks = HookSlots(
        rule_enable=lambda *_: calls.append("rule"),
        rule_disable=lambda *_: calls.append("undo-rule"),
        event_subscribe=lambda *_: calls.append("event"),
        event_unsubscribe=lambda *_: calls.append("undo-event"),
        datasource_start=lambda *_: calls.append("datasource"),
        datasource_stop=lambda *_: calls.append("undo-datasource"),
        panel_mount=fail_panel,
    )
    manager, entry = manager_with_loaded_plugin(tmp_path, hooks)
    (entry.plugin_dir / "panel").mkdir(parents=True)
    with pytest.raises(RuntimeError, match="mount failed"):
        manager.enable(entry.manifest.id)
    assert calls == ["rule", "event", "datasource", "mount", "undo-datasource", "undo-event", "undo-rule"]
    assert entry.status == PluginStatus.LOADED
    assert entry.hooks_registered == []
    assert entry.extra == {}
    assert manager.enabled_ids == set()


def test_concurrent_enable_is_idempotent_and_registers_once(tmp_path):
    entered = threading.Event()
    release = threading.Event()
    second_started = threading.Event()
    calls = []

    def slow_rule(*_args):
        calls.append("rule")
        entered.set()
        assert release.wait(5)

    manager, entry = manager_with_loaded_plugin(
        tmp_path, HookSlots(rule_enable=slow_rule)
    )

    def enable():
        return manager.enable(entry.manifest.id)

    def enable_after_first_started():
        second_started.set()
        return manager.enable(entry.manifest.id)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(enable)
        assert entered.wait(5)
        second = pool.submit(enable_after_first_started)
        assert second_started.wait(5)
        release.set()
        assert first.result(timeout=5).status == PluginStatus.ENABLED
        assert second.result(timeout=5).status == PluginStatus.ENABLED
    assert calls == ["rule"]
    assert entry.hooks_registered == ["rule:com.example.lifecycle"]


def rule_plugin_archive(
    plugin_id: str, *, version: str = "1.0.0", extra: dict[str, bytes] | None = None
) -> bytes:
    files = {
        "plugin.py": (
            "class Rule:\n"
            "    CONFIG_KEYS = ()\n"
            "    def feed(self, batch, config):\n"
            "        return []\n"
            "    def stats(self):\n"
            "        return {}\n"
            "def create_plugin():\n"
            "    return Rule()\n"
        ).encode()
    }
    files.update(extra or {})
    return plugin_zip(
        plugin_id,
        caps=["rule"],
        entry="plugin:create_plugin",
        version=version,
        extra=files,
    )


def test_third_party_rule_enabled_state_survives_restart_and_toggles(db_path, tmp_path):
    from app.database import Database

    plugin_id = "com.example.persistent-rule"
    plugin_dir = tmp_path / "plugins"
    package = plugin_dir / plugin_id
    package.mkdir(parents=True)
    archive = rule_plugin_archive(plugin_id)
    with zipfile.ZipFile(io.BytesIO(archive)) as source:
        source.extractall(package)
    seed = Database(db_path)
    with seed.scope() as session:
        session.add(PluginRegistry(
            plugin_id=plugin_id, name="旧名称", version="0.0.1", enabled=True,
        ))
    seed.dispose()

    app = isolated_app(db_path, plugin_dir)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        assert plugin_id in client.app.state.plugin_manager.enabled_ids
        assert plugin_id in IMPLEMENTATIONS
        assert plugin_id in client.app.state.plugins._runs
        response = client.post(f"/api/v1/ext/plugins/{plugin_id}/disable")
        assert response.status_code == 200
        assert plugin_id not in IMPLEMENTATIONS
        assert plugin_id not in client.app.state.plugins._runs
        response = client.post(f"/api/v1/ext/plugins/{plugin_id}/enable")
        assert response.status_code == 200
        assert plugin_id in IMPLEMENTATIONS
        assert plugin_id in client.app.state.plugins._runs

    with app.state.db.scope() as session:
        row = session.get(PluginRegistry, plugin_id)
        assert row.enabled is True
        assert row.name == plugin_id
        assert row.version == "1.0.0"
        assert session.get(PluginState, plugin_id) is not None

    restarted = isolated_app(db_path, plugin_dir)
    with TestClient(restarted, client=("127.0.0.1", 50000)) as client:
        assert plugin_id in client.app.state.plugin_manager.enabled_ids
        assert plugin_id in client.app.state.plugins._runs
    with restarted.state.db.scope() as session:
        assert session.get(PluginRegistry, plugin_id).enabled is True


def test_force_install_load_failure_keeps_the_old_enabled_plugin(db_path, tmp_path):
    plugin_id = "com.example.atomic-rule"
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        installed = client.post(
            "/api/v1/ext/plugins/install",
            files={"file": ("rule.zip", rule_plugin_archive(plugin_id), "application/zip")},
        )
        assert installed.status_code == 200
        assert client.post(f"/api/v1/ext/plugins/{plugin_id}/enable").status_code == 200
        old_code = (tmp_path / "plugins" / plugin_id / "plugin.py").read_bytes()
        broken = plugin_zip(
            plugin_id,
            caps=["rule"],
            entry="plugin:create_plugin",
            version="2.0.0",
            extra={"plugin.py": b"def create_plugin():\n    raise RuntimeError('broken update')\n"},
        )

        response = client.post(
            "/api/v1/ext/plugins/install",
            data={"force": "true"},
            files={"file": ("broken.zip", broken, "application/zip")},
        )

        assert response.status_code == 400
        entry = client.app.state.plugin_manager.entries[plugin_id]
        assert entry.status == PluginStatus.ENABLED
        assert entry.manifest.version == "1.0.0"
        assert (entry.plugin_dir / "plugin.py").read_bytes() == old_code
        with app.state.db.scope() as session:
            row = session.get(PluginRegistry, plugin_id)
            assert row.enabled is True
            assert row.version == "1.0.0"


def test_force_install_success_replaces_files_and_preserves_enabled_state(db_path, tmp_path):
    plugin_id = "com.example.atomic-rule"
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        assert client.post(
            "/api/v1/ext/plugins/install",
            files={"file": ("rule.zip", rule_plugin_archive(plugin_id), "application/zip")},
        ).status_code == 200
        package = tmp_path / "plugins" / plugin_id
        (package / "old-only.txt").write_text("old")
        assert client.post(f"/api/v1/ext/plugins/{plugin_id}/enable").status_code == 200
        replacement = rule_plugin_archive(
            plugin_id, version="2.0.0", extra={"new-only.txt": b"new"}
        )

        response = client.post(
            "/api/v1/ext/plugins/install",
            data={"force": "true"},
            files={"file": ("rule.zip", replacement, "application/zip")},
        )

        assert response.status_code == 200
        assert response.json()["plugin"]["status"] == "enabled"
        assert response.json()["plugin"]["manifest"]["version"] == "2.0.0"
        assert not (package / "old-only.txt").exists()
        assert (package / "new-only.txt").read_bytes() == b"new"
        with app.state.db.scope() as session:
            row = session.get(PluginRegistry, plugin_id)
            assert row.enabled is True
            assert row.version == "2.0.0"


def test_force_install_from_the_managed_path_uses_the_new_manifest(db_path, tmp_path):
    plugin_id = "com.example.same-path"
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        assert client.post(
            "/api/v1/ext/plugins/install",
            files={"file": ("rule.zip", rule_plugin_archive(plugin_id), "application/zip")},
        ).status_code == 200
        package = tmp_path / "plugins" / plugin_id
        assert client.post(f"/api/v1/ext/plugins/{plugin_id}/enable").status_code == 200
        replacement = rule_plugin_archive(
            plugin_id,
            version="2.0.0",
            extra={
                "manifest.json": json.dumps({
                    "id": plugin_id,
                    "version": "2.0.0",
                    "entry": "plugin:create_plugin",
                    "caps": ["rule", "data-source"],
                }).encode(),
                "plugin.py": (
                    "class Rule:\n"
                    "    CONFIG_KEYS = ()\n"
                    "    def feed(self, batch, config):\n"
                    "        return []\n"
                    "    def stats(self):\n"
                    "        return {'version': '2.0.0'}\n"
                    "def create_plugin():\n"
                    "    return Rule()\n"
                ).encode(),
            },
        )
        with zipfile.ZipFile(io.BytesIO(replacement)) as archive:
            archive.extractall(package)

        response = client.post(
            "/api/v1/ext/plugins/install",
            json={"source_path": str(package), "force": True},
        )

        assert response.status_code == 200
        plugin = response.json()["plugin"]
        assert plugin["status"] == "enabled"
        assert plugin["manifest"]["version"] == "2.0.0"
        assert plugin["manifest"]["caps"] == ["rule", "data-source"]
        detail = client.get(f"/api/v1/ext/plugins/{plugin_id}").json()
        assert detail["stats"] == {"version": "2.0.0"}
        with app.state.db.scope() as session:
            row = session.get(PluginRegistry, plugin_id)
            assert row.enabled is True
            assert row.version == "2.0.0"


def test_replace_rolls_back_enabled_hooks_when_after_toggle_raises_system_exit(tmp_path):
    plugin_id = "com.example.replace-system-exit"
    calls = []
    fail = False

    def after_toggle(_plugin_id, enabled):
        calls.append(enabled)
        if fail and enabled:
            raise SystemExit(7)

    manager = PluginManager(
        tmp_path / "plugins",
        HookSlots(
            rule_enable=lambda *_: calls.append("enable"),
            rule_disable=lambda *_: calls.append("disable"),
            after_toggle=after_toggle,
        ),
    )
    for version in ("1.0.0", "2.0.0"):
        source = tmp_path / f"source-{version}"
        source.mkdir()
        with zipfile.ZipFile(io.BytesIO(rule_plugin_archive(plugin_id, version=version))) as archive:
            archive.extractall(source)
        if version == "1.0.0":
            manager.install(source)
            manager.enable(plugin_id)
        else:
            replacement = source
    fail = True

    with pytest.raises(SystemExit, match="7"):
        manager.replace(replacement)

    entry = manager.entries[plugin_id]
    assert entry.status == PluginStatus.ENABLED
    assert entry.manifest.version == "1.0.0"
    assert entry.hooks_registered == [f"rule:{plugin_id}"]
    assert "2.0.0" not in (entry.plugin_dir / "plugin.py").read_text()
    assert calls.count("enable") == 3
    assert calls.count("disable") == 2
    assert not list((tmp_path / "plugins").glob(f".{plugin_id}-backup-*"))


def test_replace_rolls_back_registry_and_package_when_after_install_fails(tmp_path):
    plugin_id = "com.example.replace-register"
    registered = []

    def after_install(manifest):
        registered.append(manifest.version)
        if manifest.version == "2.0.0":
            raise RuntimeError("register v2 failed")

    manager = PluginManager(tmp_path / "plugins", HookSlots(after_install=after_install))
    for version in ("1.0.0", "2.0.0"):
        source = tmp_path / f"source-{version}"
        source.mkdir()
        with zipfile.ZipFile(io.BytesIO(rule_plugin_archive(plugin_id, version=version))) as archive:
            archive.extractall(source)
        if version == "1.0.0":
            manager.install(source)
            manager.enable(plugin_id)
        else:
            replacement = source

    with pytest.raises(RuntimeError, match="register v2 failed"):
        manager.replace(replacement)

    entry = manager.entries[plugin_id]
    assert entry.status == PluginStatus.ENABLED
    assert entry.manifest.version == "1.0.0"
    assert registered == ["1.0.0", "2.0.0", "1.0.0"]
    assert not list((tmp_path / "plugins").glob(f".{plugin_id}-backup-*"))


def test_replace_keeps_backup_when_restoring_the_old_directory_fails(tmp_path, monkeypatch):
    plugin_id = "com.example.replace-backup"
    fail_register = False

    def after_install(manifest):
        if fail_register and manifest.version == "2.0.0":
            raise RuntimeError("register v2 failed")

    manager = PluginManager(tmp_path / "plugins", HookSlots(after_install=after_install))
    for version in ("1.0.0", "2.0.0"):
        source = tmp_path / f"source-{version}"
        source.mkdir()
        with zipfile.ZipFile(io.BytesIO(rule_plugin_archive(plugin_id, version=version))) as archive:
            archive.extractall(source)
        if version == "1.0.0":
            manager.install(source)
            manager.enable(plugin_id)
        else:
            replacement = source
    target = tmp_path / "plugins" / plugin_id
    original_rename = Path.rename

    def fail_backup_restore(self, destination):
        if self.name.startswith(f".{plugin_id}-backup-") and Path(destination) == target:
            raise OSError("restore rename failed")
        return original_rename(self, destination)

    monkeypatch.setattr(Path, "rename", fail_backup_restore)
    fail_register = True

    with pytest.raises(RuntimeError, match="register v2 failed"):
        manager.replace(replacement)

    entry = manager.entries[plugin_id]
    assert entry.status == PluginStatus.ENABLED
    assert entry.manifest.version == "1.0.0"
    assert entry.plugin_dir.name.startswith(f".{plugin_id}-backup-")
    assert (entry.plugin_dir / "plugin.py").is_file()
    assert not target.exists()


def test_directory_scan_upgrade_does_not_leave_old_zip_files(tmp_path):
    plugin_dir = tmp_path / "plugins"
    plugin_dir.mkdir()
    archive_path = plugin_dir / "scan.zip"
    archive_path.write_bytes(plugin_zip("com.example.scan", extra={"old-only.txt": b"old"}))
    assert len(loader.scan(plugin_dir)) == 1
    assert (plugin_dir / ".unzipped" / "scan" / "old-only.txt").is_file()

    archive_path.write_bytes(plugin_zip("com.example.scan", version="2.0.0"))
    packages = loader.scan(plugin_dir)

    assert len(packages) == 1
    assert packages[0][1].version == "2.0.0"
    assert not (plugin_dir / ".unzipped" / "scan" / "old-only.txt").exists()


def test_directory_scan_keeps_the_old_unzip_when_directory_swap_fails(tmp_path, monkeypatch):
    plugin_dir = tmp_path / "plugins"
    target = plugin_dir / ".unzipped" / "scan"
    target.mkdir(parents=True)
    (target / "old-only.txt").write_text("old")
    (plugin_dir / "scan.zip").write_bytes(plugin_zip("com.example.scan", version="2.0.0"))
    original_rename = Path.rename

    def fail_new_directory(self, destination):
        if self.parent == plugin_dir and self.name.startswith(".scan-") and Path(destination) == target:
            raise OSError("directory swap failed")
        return original_rename(self, destination)

    monkeypatch.setattr(Path, "rename", fail_new_directory)

    assert loader.scan(plugin_dir) == []
    assert (target / "old-only.txt").read_text() == "old"
    assert not list(plugin_dir.glob(".scan-*"))


def test_directory_scan_rejects_a_symlinked_unzip_target(tmp_path):
    plugin_dir = tmp_path / "plugins"
    outside = tmp_path / "outside"
    outside.mkdir()
    (plugin_dir / ".unzipped").mkdir(parents=True)
    (plugin_dir / ".unzipped" / "scan").symlink_to(outside, target_is_directory=True)
    (plugin_dir / "scan.zip").write_bytes(plugin_zip("com.example.scan"))

    assert loader.scan(plugin_dir) == []
    assert not (outside / "manifest.json").exists()
    assert not (outside / "plugin.py").exists()


def test_multipart_uses_the_request_limit_instead_of_starlettes_one_mib_part_default(
    db_path, tmp_path, monkeypatch
):
    monkeypatch.setattr(plugin_router, "MAX_UPLOAD_BYTES", 2 * 1024 * 1024)
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post(
            "/api/v1/ext/plugins/install",
            files=[
                ("file", ("panel.zip", plugin_zip("com.example.large-form"), "application/zip")),
                ("source_path", (None, b"x" * (1024 * 1024 + 1))),
            ],
        )
    assert response.status_code == 200
    assert response.json()["plugin"]["plugin_id"] == "com.example.large-form"


def test_bootstrap_isolates_a_broken_enabled_plugin_and_persists_it_disabled(db_path, tmp_path):
    from app.database import Database

    good_id = "com.example.bootstrap-good"
    broken_id = "com.example.bootstrap-broken"
    plugin_dir = tmp_path / "plugins"
    for plugin_id, archive in (
        (good_id, rule_plugin_archive(good_id)),
        (broken_id, plugin_zip(
            broken_id,
            caps=["rule"],
            entry="plugin:create_plugin",
            extra={"plugin.py": b"def create_plugin():\n    raise RuntimeError('broken')\n"},
        )),
    ):
        package = plugin_dir / plugin_id
        package.mkdir(parents=True)
        with zipfile.ZipFile(io.BytesIO(archive)) as source:
            source.extractall(package)
    seed = Database(db_path)
    with seed.scope() as session:
        session.add(PluginRegistry(plugin_id=good_id, name=good_id, version="1.0.0", enabled=True))
        session.add(PluginRegistry(plugin_id=broken_id, name=broken_id, version="1.0.0", enabled=True))
    seed.dispose()

    app = isolated_app(db_path, plugin_dir)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        manager = client.app.state.plugin_manager
        assert manager.entries[good_id].status == PluginStatus.ENABLED
        assert manager.entries[broken_id].status == PluginStatus.BROKEN
        assert good_id in IMPLEMENTATIONS
        assert broken_id not in IMPLEMENTATIONS
        with app.state.db.scope() as session:
            assert session.get(PluginRegistry, good_id).enabled is True
            assert session.get(PluginRegistry, broken_id).enabled is False


def test_reload_load_failure_returns_error_and_disables_the_broken_rule(db_path, tmp_path):
    plugin_id = "com.example.reload-broken"
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        assert client.post(
            "/api/v1/ext/plugins/install",
            files={"file": ("rule.zip", rule_plugin_archive(plugin_id), "application/zip")},
        ).status_code == 200
        assert client.post(f"/api/v1/ext/plugins/{plugin_id}/enable").status_code == 200
        (tmp_path / "plugins" / plugin_id / "plugin.py").write_text(
            "def create_plugin():\n    raise RuntimeError('broken reload')\n"
        )

        response = client.post(f"/api/v1/ext/plugins/{plugin_id}/reload")

        assert response.status_code == 400
        assert client.app.state.plugin_manager.entries[plugin_id].status == PluginStatus.BROKEN
        assert plugin_id not in IMPLEMENTATIONS
        with app.state.db.scope() as session:
            assert session.get(PluginRegistry, plugin_id).enabled is False


def test_enable_persistence_failure_rolls_back_hooks_and_raises(tmp_path):
    calls = []

    def fail_persistence(*_args):
        calls.append("persist")
        raise RuntimeError("persist enabled failed")

    hooks = HookSlots(
        rule_enable=lambda *_: calls.append("rule"),
        rule_disable=lambda *_: calls.append("undo-rule"),
        after_toggle=fail_persistence,
    )
    manager, entry = manager_with_loaded_plugin(tmp_path, hooks)

    with pytest.raises(RuntimeError, match="persist enabled failed"):
        manager.enable(entry.manifest.id)

    assert calls == ["rule", "persist", "undo-rule"]
    assert entry.status == PluginStatus.LOADED
    assert entry.hooks_registered == []
    assert manager.enabled_ids == set()


@pytest.mark.parametrize("failure_type", [RuntimeError, SystemExit])
def test_disable_persistence_failure_restores_the_enabled_hooks(tmp_path, failure_type):
    calls = []

    def after_toggle(_plugin_id, enabled):
        calls.append("persist-enabled" if enabled else "persist-disabled")
        if not enabled:
            raise failure_type("persist disabled failed")

    hooks = HookSlots(
        rule_enable=lambda *_: calls.append("rule"),
        rule_disable=lambda *_: calls.append("undo-rule"),
        after_toggle=after_toggle,
    )
    manager, entry = manager_with_loaded_plugin(tmp_path, hooks)
    manager.enable(entry.manifest.id)

    with pytest.raises(failure_type, match="persist disabled failed"):
        manager.disable(entry.manifest.id)

    assert calls == ["rule", "persist-enabled", "undo-rule", "persist-disabled", "rule"]
    assert entry.status == PluginStatus.ENABLED
    assert entry.hooks_registered == ["rule:com.example.lifecycle"]
    assert manager.enabled_ids == {entry.manifest.id}


def test_install_registers_third_party_plugin_and_uninstall_keeps_history(db_path, tmp_path):
    plugin_id = "com.example.registered-panel"
    app = isolated_app(db_path, tmp_path / "plugins")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post(
            "/api/v1/ext/plugins/install",
            files={"file": ("panel.zip", plugin_zip(plugin_id), "application/zip")},
        )
        assert response.status_code == 200
        with app.state.db.scope() as session:
            row = session.get(PluginRegistry, plugin_id)
            assert row is not None and row.enabled is False
            assert session.get(PluginState, plugin_id) is not None
        response = client.delete(f"/api/v1/ext/plugins/{plugin_id}")
        assert response.status_code == 200
        with app.state.db.scope() as session:
            row = session.get(PluginRegistry, plugin_id)
            assert row is not None and row.enabled is False
            assert not any(
                log.event == "missing_implementation"
                for log in session.execute(select(PluginLog)).scalars().all()
            )
