"""FastAPI 应用工厂：一个进程一套库，测试各自建实例，不起全局单例。

后台拨号循环跟着应用一起起合（lifespan），所以"进程活着节点表就在更新"这句话
不需要任何人再手动点一次。保留清理（S6）同理跟着起合：`retention_*` 那两个键在 S4
只是"算得出生效值"，从这里开始才真的有人按它删行。采集层（S6）也在这条链上，但它
不起自己的循环线程去碰串口——它挂在 `/ws/bridge` 的观察者位上，节拍由自己的任务跑。
回放（S6）排在采集之后起、之前停：它只往采集的口里喂字节，采集要是没在跑，喂进去的
只会是一条没人搬的队列。内置插件注册表（S7）在这条链最前面同步一次；库里连那四张表都
没有时整段跳过——未迁移的库仍然要能起来回答健康检查。插件运行时（S7）起在最后、停在最前：
它消费的是采集层交出来的批，而它自己那一拍读的是注册表，缺表时不起而不是炸掉 lifespan。
测试实例默认把后台都关掉（`dialer_enabled=false` + `retention_purge_enabled=false`
+ `capture_enabled=false` + `plugins_enabled=false`，见 tests/conftest.py），免得后台动作
混进断言；回放没配目录时压根不起。

工作台页面挂在**同一个 origin** 的 `/workbench/` 下：同源就不必开 CORS，也不必让页面
去猜后端在哪台机器的哪个端口（方案 §6「运行时探测子路径前缀」说的正是这件事）。
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select

import migrate

from . import APP_VERSION
from .config import Settings
from .database import Database
from .models import PluginRegistry
from .routers import (
    archive,
    bridge,
    entry,
    events,
    gateways,
    health,
    layouts,
    nodes,
    plugins,
    relays,
    samples,
    sites,
    ws,
)
# `settings` 这个名字在本函数里是 `Settings` 实例，模块只能带着别名进来。
from .routers import settings as settings_routes
from .routers import live as live_routes
# 路由模块与服务模块同名（`alerts`），各自带别名进来。
from .routers import alerts as alert_routes
from .routers import targets as target_routes
from .services import registry
from .services.alerts import AlertEngine
from .services.capture import CapturePipeline
from .services.dialer import DialCoordinator, HttpTransport
from .services.live import LiveHub
from .services.node_control import NodeControl
from .services.plugin_runtime import PluginRuntime
from .services.replay import ReplayRunner
from .services.retention import RetentionRunner
from .services.targets import TargetEngine
from .services.ws_bridge import BridgeHub, WebsocketFactory
# 顶层 plugin_host：在 backend 目录下找 _bootstrap_plugin_host，把 workspace 根插进 sys.path
import sys as _sys
from pathlib import Path as _Path
_bootstrap = _Path(__file__).resolve().parent.parent / "_bootstrap_plugin_host.py"
if _bootstrap.is_file():
    import importlib.util as _ilu
    _spec = _ilu.spec_from_file_location("_bootstrap_plugin_host", _bootstrap)
    _mod = _ilu.module_from_spec(_spec); _spec.loader.exec_module(_mod)
    _mod.ensure_plugin_host_on_path()
    _plugin_host_default_dir = _mod.default_plugin_dir()
else:
    _plugin_host_default_dir = _Path(__file__).resolve().parents[3] / "widscan_plugins"
from plugin_host import PluginManager, HookSlots, loader as plugin_loader, router as ext_plugin_router
from .plugins import IMPLEMENTATIONS


class WorkbenchStaticFiles(StaticFiles):
    """工作台是无构建的 ES 模块，浏览器会按 Last-Modified 做启发式缓存。

    只给入口 `app.js?v=…` 改版本号时，它 import 的 `context.js` 等仍是老 URL，浏览器可能
    直接拿缓存里的旧模块，页面于是报 "xxx is not a function" 这种假故障（直连接收机那轮
    就踩过）。这里统一让浏览器回源校验：未改动仍是 304，代价只有一次条件请求。
    """

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


def mount_workbench(app: FastAPI, settings: Settings) -> dict:
    """挂静态工作台，并把"挂没挂、为什么没挂"留在 `app.state` 上给健康检查说。

    没挂**不算故障**：`RFTRACK_WORKBENCH_DIR=` 是"这台实例只提供 API，页面由 serve.mjs
    那边发"的合法部署形态。所以这一节只如实呈现，不进 `problems`——把可选件缺失报成
    degraded，运营者就会开始忽略 degraded，那才是真代价。
    """
    directory = settings.workbench_dir
    if directory is None:
        return {"mounted": False, "reason": "disabled", "dir": None, "index": False}
    exists = directory.is_dir()
    index = (directory / "index.html").is_file()
    if not index:
        return {"mounted": False, "reason": "no_index_html", "dir": str(directory), "index": False}
    app.mount(
        "/workbench", WorkbenchStaticFiles(directory=str(Path(directory)), html=True), name="workbench"
    )
    return {"mounted": True, "reason": None, "dir": str(directory), "index": True}


def mount_console(app: FastAPI, settings: Settings) -> dict:
    """把原 Console（`web/dist/`）挂在 `/app/`，形状与 `mount_workbench` 完全同构。

    同一套"没挂不算故障"的判据：`web/dist/` 在 `.gitignore` 里，一个只跑 API、或还没出前端包
    的实例挂不上这一页是合法形态。把它报成 `degraded` 的代价与工作台那条一样——运营者会开始
    忽略 `degraded`。

    这一节**不改变单机口径**：Web Serial 直连、`serve.mjs` 的 `serial:`/`uart:` 与 RotorHazard
    路径一行没碰，页面离线也能用（约束 9、10）。构建用 `base: "./"`（`web/vite.config.ts:60`），
    所以挂在 `/app/` 这个前缀下引用仍然指得回来。
    """
    directory = settings.console_dir
    if directory is None:
        return {"mounted": False, "reason": "disabled", "dir": None, "index": False}
    index = (directory / "index.html").is_file()
    if not index:
        return {"mounted": False, "reason": "no_index_html", "dir": str(directory), "index": False}
    app.mount("/app", StaticFiles(directory=str(Path(directory)), html=True), name="console")
    return {"mounted": True, "reason": None, "dir": str(directory), "index": True}


def create_app(
    settings: Settings | None = None,
    transport: HttpTransport | None = None,
    upstream_factory=None,
) -> FastAPI:
    """`upstream_factory` 是 `/ws/bridge` 连 serve.mjs 的那只手：测试交假的进来，
    真部署用 `websockets`。与 `transport` 同一个理由——不想起临时桥也能测透传。"""
    settings = settings or Settings.from_env()
    db = Database(settings.db_path)
    owns_transport = transport is None
    app_transport = transport or HttpTransport()
    dialer = DialCoordinator(db, settings, app_transport)
    #: `/ws/live` 的扇出口：先建它，采集层才有地方"发一条"。它不认识场地以外的任何维度。
    live = LiveHub(settings)
    #: 插件运行时先于采集层建：采集侧每帧要问它"现在值不值得建批"。
    #: 建在这里、起在 lifespan 最后（`plugins_enabled` 关掉或库里缺表都不起）：不起循环时它一次
    #: `refresh()` 都没做过，`armed` 是 False，投喂进来的每一批都被原样拒回——与"全部停用"是同一个
    #: 形态，S7 的回滚判据因此不依赖开关本身。
    #: 挂到 `app.state.plugins` 而不是让端点各自 new 一个：`/state` 里的队列必须与采集侧投喂的是
    #: 同一个对象，否则页面看到的永远是空队列。
    plugin_runtime = PluginRuntime(db, settings)
    #: 采集层挂在透传的观察者位上：它自己不开上游，只在"有页正连着这块板"时看到字节。
    #: 顺序是先建采集、再把它的钩子交给桥——桥那边只认 `tap`/`untap` 两个方法名。
    capture = CapturePipeline(
        db, settings, transport=app_transport, publisher=live, plugins=plugin_runtime
    )
    hub = BridgeHub(upstream_factory or WebsocketFactory(), observer=capture)
    #: 节点级命令下发（站点工作台的控制格子）：它**不开第二条上游**，走桥的 `acquire`/`release`
    #: 与页面共用一条会话、一把写锁，所以采集层照样看得见这些字节。建在桥之后是因为它要问桥
    #: "这条端点现在有没有人握着"——会停 RotorHazard 的板只有那时才允许再搭一个使用者（R21）。
    control = NodeControl(db, settings, hub, app_transport)
    #: 保留清理：`retention_*` 那两个键从 S4 起就有生效值，这个 runner 是它们第一次真的删数据。
    retention = RetentionRunner(db, settings)
    #: 告警引擎：读 `plugin_finding` 按规则落 `alert`。它不自己起上游，判定有没有新货由
    #: 游标说了算；建在这里、起在 lifespan 最后（缺 `alert_rule` 表就不起，判据与
    #: `registry.sync` 同一条——未迁移的库必须还能起来回答 `/api/health`）。
    alert_engine = AlertEngine(db, settings)
    #: 目标聚合引擎：读 `plugin_finding` 按观测身份聚成 `candidate_target` 时间线。与告警
    #: 引擎同族同判据：建在这里、起在 lifespan 最后（缺 `candidate_target` 表就不起）。
    target_engine = TargetEngine(db, settings)
    #: 回放：唯一一条"没有板子也能把采集整条链跑通"的数据源，来源一律 `mock`（见 replay.py）。
    replay = ReplayRunner(db, settings, capture)
    #: 第三方插件管理器 — 跨宿主共享 PluginManager，HookSlots 告诉它 enable/disable 时
    #: 宿主要做什么：RulePlugin → 注入 IMPLEMENTATIONS dict；toggle 之后 → 通知 PluginRuntime.refresh()。
    #: 插件目录默认共享 workspace/widscan_plugins/（三个宿主同一目录），可 env 覆盖 RFTRACK_PLUGIN_DIR。
    plugin_dir = Path(settings.plugin_dir) if settings.plugin_dir else _plugin_host_default_dir
    def _sync_installed() -> None:
        if not db.has_table("plugin_registry"):
            return
        with db.scope() as session:
            registry.sync(
                session,
                (entry.manifest for entry in plugin_manager.entries.values()),
            )

    def _after_install(_manifest) -> None:
        _sync_installed()

    def _after_uninstall(plugin_id: str) -> None:
        if db.has_table("plugin_registry"):
            with db.scope() as session:
                registry.mark_uninstalled(session, plugin_id)

    def _after_toggle(plugin_id: str, enabled: bool) -> None:
        if db.has_table("plugin_registry"):
            with db.scope() as session:
                if not registry.set_enabled(session, plugin_id, enabled):
                    registry.sync(
                        session,
                        (entry.manifest for entry in plugin_manager.entries.values()),
                    )
                    registry.set_enabled(session, plugin_id, enabled)
        plugin_runtime.refresh()

    plugin_manager = PluginManager(
        plugin_dir,
        hooks=HookSlots(
            rule_enable=lambda pid, factory, extra: IMPLEMENTATIONS.__setitem__(pid, factory),
            rule_disable=lambda pid: IMPLEMENTATIONS.pop(pid, None),
            after_toggle=_after_toggle,
            after_install=_after_install,
            after_uninstall=_after_uninstall,
        ),
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # 内置插件先登记再起后台：supervisor 读的就是这几行，顺序反了它第一眼看到的就是
        # "库里少一支插件"。缺表就整段跳过——未迁移的库必须还能起来回答 `/api/health`
        # （"先去跑 migrate.py"那句话得由健康检查说，不是由启动崩溃说），而缺哪张表
        # `schema_gaps`/`schema_version` 已经报得出来，这里不再另立一套口径。
        enabled_plugin_ids: set[str] = set()
        packages = plugin_loader.scan(plugin_dir)
        if db.has_table("plugin_registry"):
            with db.scope() as session:
                registry.sync(session, (manifest for _, manifest in packages))
                enabled_plugin_ids = {
                    row.plugin_id
                    for row in session.execute(
                        select(PluginRegistry).where(PluginRegistry.enabled.is_(True))
                    ).scalars().all()
                }
        # 第三方插件管理器 bootstrap —— 扫目录、load、恢复上次启用的。它要在 plugin_runtime
        # start() 之前完成，这样第一次 runtime.refresh() 就能看见第三方 RulePlugin。
        plugin_manager.bootstrap(packages, enabled_plugin_ids)
        await dialer.start()
        await retention.start()
        await capture.start()
        await replay.start()
        # 命令通路起在采集之后：它交还端点那一下要撤采集的观察钩子，观察者得先在。
        await control.start()
        # 插件循环起在最后：它吃的是采集层那侧的产物，而注册表要先同步、采集层要先存在，
        # 它才有批可消费。缺表就整段跳过（判据与上面 `registry.sync` 同一个）——运行时
        # `start()` 在起循环之前就要 `refresh()` 读一次注册表，那一读撞 `no such table`
        # 炸掉的是整个 lifespan，而"先去跑 migrate.py"这句话该由健康检查说。
        if db.has_table("plugin_registry"):
            await plugin_runtime.start()
        # 告警引擎起在最后：注册表先同步、采集与插件先在跑，它才有新判定可读。
        if db.has_table("alert_rule"):
            await alert_engine.start()
        # 目标聚合引擎最后起：它与告警引擎读同一张 plugin_finding，谁先谁后互不相干，
        # 但排它后面让"告警先看见判定"成为稳定顺序（页面先响铃、后长目标）。
        if db.has_table("candidate_target"):
            await target_engine.start()
        yield
        # 收摊顺序与起来相反：目标引擎先停（它一停就不再消费判定，收摊途中不再有人写
        # 目标两表）；告警引擎随后停；插件运行时先于采集与保留停——它一停就不再有人
        # 和保留清理抢着写库；回放先停，它一停采集就不再收新字节；采集先于保留与拨号停，
        # 因为它最后那次刷要写的库与事件都还在；拨号最后停，因为它一停就没有新的节点行可读。
        await target_engine.stop()
        await alert_engine.stop()
        await plugin_runtime.stop()
        plugin_manager.shutdown()
        await replay.stop()
        # 命令通路先于采集停：它一停就把还握着的端点交还给桥（否则进程没了串口还占着，
        # RotorHazard 起不来），而交还那一下要撤采集的观察钩子——采集先收摊就撤到一个
        # 不再认这条端点的观察者上。
        await control.stop()
        await capture.stop()
        await retention.stop()
        await dialer.stop()
        if owns_transport:
            app_transport.close()
        db.dispose()

    app = FastAPI(title="RF Track", version=APP_VERSION, lifespan=lifespan)
    app.state.settings = settings
    app.state.db = db
    app.state.transport = app_transport
    app.state.dialer = dialer
    app.state.bridge = hub
    app.state.control = control
    app.state.capture = capture
    app.state.plugins = plugin_runtime
    app.state.retention = retention
    app.state.alerts = alert_engine
    app.state.targets = target_engine
    app.state.replay = replay
    app.state.live = live
    app.state.plugin_manager = plugin_manager
    app.state.head_revision = migrate.head_revision()
    #: 结构自检的结果留空，由第一次"版本号说没问题"的健康检查去填（见 routers/health.py）。
    app.state.schema_gaps = None
    #: 页面挂没挂、为什么没挂——`/api/health` 的 `workbench` 一节就是这个字典。
    app.state.workbench = mount_workbench(app, settings)
    #: 原 Console 挂在 `/app/`：同一套"可选件缺失不算故障"的判据（见 `mount_console`）。
    app.state.console = mount_console(app, settings)

    #: 根上的入口页排在两次挂载之后：它不自己判"这一页在不在"，只把上面那两份结果翻译成链接
    #: 或理由（`routers/entry.py`）。注册顺序在这里不是要求，写在这里是为了让人看见同源这件事。
    app.include_router(entry.router)
    app.include_router(health.router)
    app.include_router(sites.router)
    app.include_router(relays.router)
    app.include_router(gateways.router)
    app.include_router(nodes.router)
    app.include_router(settings_routes.router)
    app.include_router(layouts.router)
    app.include_router(samples.router)
    app.include_router(events.router)
    app.include_router(bridge.router)
    app.include_router(ws.router)
    app.include_router(live_routes.router)
    app.include_router(plugins.router)
    app.include_router(alert_routes.rules_router)
    app.include_router(alert_routes.router)
    app.include_router(target_routes.router)
    app.include_router(archive.router)
    app.include_router(ext_plugin_router)
    return app
