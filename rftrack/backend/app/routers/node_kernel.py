from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy.orm import Session

from ..deps import get_session, require_writable_session
from ..schemas import NodeLeaseCreate

router = APIRouter(prefix="/api/nodes/{node_id}/kernel", tags=["node-kernel"])


def _service(request: Request):
    return request.app.state.node_kernel


@router.get("")
def read_kernel(
    node_id: int,
    request: Request,
    site: int = Query(..., ge=1),
    session: Session = Depends(get_session),
) -> dict:
    return _service(request).state(node_id, site)


@router.post("/lease")
def acquire_lease(
    node_id: int,
    body: NodeLeaseCreate,
    request: Request,
    site: int = Query(..., ge=1),
    session: Session = Depends(require_writable_session),
) -> dict:
    return _service(request).acquire(
        node_id,
        site,
        mode=body.mode,
        owner=body.owner,
        ttl_s=body.ttl_s,
        write_access=body.write_access,
    )


@router.delete("/lease/{lease_id}")
def release_lease(
    node_id: int,
    lease_id: str,
    request: Request,
    site: int = Query(..., ge=1),
    session: Session = Depends(require_writable_session),
) -> dict:
    return _service(request).release(node_id, site, lease_id)
