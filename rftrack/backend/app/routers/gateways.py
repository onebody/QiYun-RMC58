"""接入机 CRUD，挂在中继（位置）之下。一台 = 一个跑 serve.mjs 的进程。

`/{id}/links` 三条是「连接节点」向导的后端：它们描述的是**这台接入机现在握着哪些板**，
所以挂在接入机底下。连接态是运行时会话态、不落库（理由见 `services/link_control.py`），
`LinkControl` 也因此不在 `main.py` 里装配——那个文件属并行会话的 WIP，这里按 `app.state`
惰性构造一份，形状与"一个进程一套库"一致。
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query, Request, Response, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..deps import get_session, require_writable_session
from ..models import Gateway, Relay, utcnow
from ..schemas import GatewayCreate, GatewayOut, GatewayUpdate, LinkConnect
from ..services.dialer import probe_gateway
from ..services.hierarchy import (
    ensure_gateway_deletable,
    flush_or_conflict,
    get_or_404,
    require_relay,
    unprocessable,
)
from ..services.link_control import link_control

router = APIRouter(prefix="/api/gateways", tags=["gateways"])


def get_gateway(session: Session, gateway_id: int) -> Gateway:
    return get_or_404(session, Gateway, gateway_id, "gateway")


def as_out(gateway: Gateway) -> GatewayOut:
    """site_id 不在 gateway 上存，读的时候经 relay → site 推导出来。"""
    return GatewayOut.model_validate(gateway).model_copy(
        update={
            "site_id": gateway.relay.site_id,
            "relay_name": gateway.relay.name,
        }
    )


@router.get("", response_model=list[GatewayOut])
def list_gateways(
    relay: int | None = None,
    site: int | None = None,
    session: Session = Depends(get_session),
) -> list[GatewayOut]:
    """`?relay=` / `?site=` 都是范围参数，短名与 nodes/endpoints 一致。"""
    query = select(Gateway).order_by(Gateway.gateway_id)
    if relay is not None:
        query = query.where(Gateway.relay_id == relay)
    if site is not None:
        query = query.join(Relay, Gateway.relay_id == Relay.relay_id).where(
            Relay.site_id == site
        )
    return [as_out(gateway) for gateway in session.scalars(query)]


@router.post("", response_model=GatewayOut, status_code=status.HTTP_201_CREATED)
def create_gateway(
    payload: GatewayCreate, session: Session = Depends(require_writable_session)
) -> GatewayOut:
    require_relay(session, payload.relay_id, must_be_active=True)
    gateway = Gateway(**payload.model_dump())
    session.add(gateway)
    flush_or_conflict(
        session, "duplicate_gateway_name", relay_id=payload.relay_id, name=payload.name
    )
    return as_out(gateway)


@router.get("/{gateway_id}", response_model=GatewayOut)
def read_gateway(gateway_id: int, session: Session = Depends(get_session)) -> GatewayOut:
    return as_out(get_gateway(session, gateway_id))


@router.post("/{gateway_id}/probe")
def probe(
    gateway_id: int,
    request: Request,
    session: Session = Depends(get_session),
) -> dict:
    """连通性实测：拨 base_url、取 /api/endpoints、报真实延迟与失败原因。"""
    gateway = get_gateway(session, gateway_id)
    return probe_gateway(session, gateway, request.app.state.transport, request.app.state.settings)


@router.patch("/{gateway_id}", response_model=GatewayOut)
def update_gateway(
    gateway_id: int, payload: GatewayUpdate, session: Session = Depends(require_writable_session)
) -> GatewayOut:
    """`dial_state`/`dial_reason`/`last_seen` 是 probe 的产出，不在可写字段里。"""
    gateway = get_gateway(session, gateway_id)
    changes = payload.model_dump(exclude_unset=True)
    if "base_url" in changes and changes["base_url"] != gateway.base_url:
        # 地址一改，之前测出来的连通性就不再描述它现在的状态
        gateway.dial_state = None
        gateway.dial_reason = None
        gateway.last_seen = None
    for field, value in changes.items():
        setattr(gateway, field, value)
    flush_or_conflict(
        session, "duplicate_gateway_name", relay_id=gateway.relay_id, name=gateway.name
    )
    return as_out(gateway)


@router.delete("/{gateway_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_gateway(
    gateway_id: int, session: Session = Depends(require_writable_session)
) -> Response:
    gateway = get_gateway(session, gateway_id)
    ensure_gateway_deletable(session, gateway)
    session.delete(gateway)
    session.flush()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- 连接节点（手动链路）------------------------------------------------------
#
# 三条都不落库：它们改的是"这个进程现在握着哪块板"，与节点行是两件事——节点行由拨号循环
# 从端点表对账落地，连没连着都在（`services/ingest.py`）。


@router.get("/{gateway_id}/links")
def list_links(
    gateway_id: int, request: Request, session: Session = Depends(get_session)
) -> dict:
    """这台接入机的端点表 + 每条端点的连接态（`manual` / `background` / `idle`）。

    桥的字段一个都不删，只往上加 `medium`/`stops_rh`（`ingest.advertise`）与 `link`：
    向导要按介质分组、要把"接入会停计时"写在数据里，这两件事都不是页面能猜的。
    读侧不闸汇聚实例——看清一台接入机握着谁，正是汇聚实例该干的事。
    """
    gateway = get_gateway(session, gateway_id)
    return {
        "gateway_id": gateway.gateway_id,
        "name": gateway.name,
        "base_url": gateway.base_url,
        "links": link_control(request.app).rows(gateway),
        # 端点表是**快照**：把取数时间交出去，页面才说得出"这份表是几秒前的"。
        "fetched_at": utcnow().isoformat(),
    }


@router.post("/{gateway_id}/links")
async def connect_link(
    gateway_id: int,
    payload: LinkConnect,
    request: Request,
    session: Session = Depends(require_writable_session),
) -> dict:
    """真建链路：握上这条端点、切 `PROTOCOL MONITOR`、问一次 `INFO` 探答。

    写侧（会动到物理板子），所以汇聚实例 405。`answered=false` **不是失败**：板子处在
    `PROTOCOL RH` 时不答 `INFO`，而链路是通的——把它报成失败，向导就永远连不上正在计时的板。
    """
    gateway = get_gateway(session, gateway_id)
    return await link_control(request.app).connect(gateway, payload.ep, payload.allow_stops_rh)


@router.delete("/{gateway_id}/links")
async def disconnect_link(
    gateway_id: int,
    request: Request,
    ep: str | None = Query(default=None),
    session: Session = Depends(require_writable_session),
) -> dict:
    """真断链路：先堵住自动收养，再把上游整个关掉（tty 交还回去，RotorHazard 起得来）。

    `?ep=` 缺省时用 `unprocessable` 而不是 `Query(...)`：后者吐的是 FastAPI 自己的校验数组，
    而全站错误都是 `{"reason": …}`（与 `require_site_param` 同一条理由）。
    """
    if not ep:
        raise unprocessable(
            "ep_required", param="ep", hint="缺少查询参数 ?ep=：要说清断开哪条端点"
        )
    gateway = get_gateway(session, gateway_id)
    return await link_control(request.app).disconnect(gateway, ep)
