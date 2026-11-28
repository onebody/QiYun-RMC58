"""节点读数与节点级命令。节点行由 serve.mjs 的枚举落地（S3 ingest），身份键是
`(gateway_id, transport_addr)`，显示名不参与去重；场地/位置一律经 gateway → relay → site
推导，一条 SQL 取回，避免 N+1 也避免在 node 上双写。

`POST /{id}/command` 是另一回事：它不改库，改的是板子当下的状态（`services/node_control.py`）。
"""

from __future__ import annotations

import json

from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..deps import get_session, require_writable_session
from ..models import Gateway, Node, Relay
from ..schemas import NodeCommand, NodeDeclaration, NodeOut
from ..services.capabilities import render_capabilities, stops_rotorhazard
from ..services.hierarchy import flush_or_conflict, get_or_404, not_found

router = APIRouter(prefix="/api/nodes", tags=["nodes"])


def _query():
    return (
        select(Node, Relay.relay_id, Relay.site_id)
        .join(Gateway, Node.gateway_id == Gateway.gateway_id)
        .join(Relay, Gateway.relay_id == Relay.relay_id)
        .order_by(Node.node_id)
    )


def as_out(node: Node, relay_id: int, site_id: int) -> NodeOut:
    capabilities, declaration_error = render_capabilities(node.capabilities_json)
    return NodeOut(
        node_id=node.node_id,
        gateway_id=node.gateway_id,
        relay_id=relay_id,
        site_id=site_id,
        display_name=node.display_name,
        transport={"kind": node.transport_kind, "addr": node.transport_addr},
        capabilities=capabilities,
        declaration_error=declaration_error,
        fw_version=node.fw_version,
        protocol_version=node.protocol_version,
        identity_source=node.identity_source,
        identity_target=node.identity_target,
        commit_time=node.commit_time,
        phy_version=node.phy_version,
        time_sync_quality=node.time_sync_quality,
        status=node.status,
        last_seen=node.last_seen,
        stops_rh=stops_rotorhazard(node.transport_kind, node.stops_rh),
    )


@router.get("", response_model=list[NodeOut])
def list_nodes(
    site: int | None = Query(default=None),
    gateway: int | None = Query(default=None),
    session: Session = Depends(get_session),
) -> list[NodeOut]:
    """范围参数用契约 §4 的短名（`?site=`/`?gateway=`），与 `/api/endpoints?gateway=` 同一套词。"""
    query = _query()
    if gateway is not None:
        query = query.where(Node.gateway_id == gateway)
    if site is not None:
        query = query.where(Relay.site_id == site)
    return [as_out(*row) for row in session.execute(query)]


@router.get("/{node_id}", response_model=NodeOut)
def read_node(node_id: int, session: Session = Depends(get_session)) -> NodeOut:
    row = session.execute(_query().where(Node.node_id == node_id)).first()
    if row is None:
        raise not_found("node", node_id)
    return as_out(*row)


@router.put("/{node_id}", response_model=NodeOut)
def declare_node(
    node_id: int, body: NodeDeclaration, session: Session = Depends(require_writable_session)
) -> NodeOut:
    """能力/版本 = 操作员声明。

    `reconcile()`（services/ingest.py:90）从不碰这几列，所以这一行不会被下一轮端点
    对账冲掉；反过来，这里也**一个字都不从帧或端点表取**——按帧回填是 spec §1 明确
    否决过的形态：帧里没有"这块板能不能发 RAWIQ"这种事实，只有它今天发了什么。

    只有真的声明了版本才改 `identity_source`：光改能力的那一次 PUT 里没有版本这件事，
    把来源从 `info_line` 翻成 `manual` 就等于指认"这个版本号是人打的"，而它不是。
    """
    node = get_or_404(session, Node, node_id, "node")
    if body.capabilities is not None:
        node.capabilities_json = json.dumps(body.capabilities, ensure_ascii=False, sort_keys=True)
    if body.fw_version is not None:
        node.fw_version = body.fw_version
    if body.protocol_version is not None:
        node.protocol_version = body.protocol_version
    if body.fw_version is not None or body.protocol_version is not None:
        node.identity_source = "manual"
    flush_or_conflict(session, "node_declaration")
    row = session.execute(_query().where(Node.node_id == node_id)).first()
    return as_out(*row)


@router.post("/{node_id}/command")
async def command_node(
    node_id: int,
    body: NodeCommand,
    request: Request,
    session: Session = Depends(require_writable_session),
) -> dict:
    """把一行命令发给这块板，等它自己回答（`services/node_control.py`）。

    这是站点工作台里那套"单模块接入点控制"的写侧，C-8 留到 sticky 单写者之后的那一轮。
    与 `PUT` 的区别是**它不落库**：改的是板子当下的状态，平台这边只留一次计数与理由，
    所以汇聚实例照样 405（`require_writable_session` 那道闸），而板子的 `ERR …` 是 200
    带 `ok=false`——那是板子说的话，不是传输故障。

    `session` 在这里只当角色闸用：命令通路自己开库会话读节点行，不需要请求这一条。
    """
    return await request.app.state.node_kernel.send(
        node_id,
        body.command,
        write=body.write,
        lease_id=body.lease_id,
        site_id=body.site,
    )
