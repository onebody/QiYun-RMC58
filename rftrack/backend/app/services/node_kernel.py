from __future__ import annotations

import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta
from threading import Lock
from time import monotonic
from typing import Any

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import Settings
from ..database import Database
from ..models import Gateway, Node, Relay, utcnow
from .capabilities import render_capabilities
from .hierarchy import conflict, not_found
from .node_control import NodeControl

MODES = ("monitor", "timer", "power", "flashing")


@dataclass
class Lease:
    id: str
    node_id: int
    mode: str
    owner: str
    write_access: bool
    expires_mono: float
    expires_at: datetime

    def public(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "mode": self.mode,
            "owner": self.owner,
            "write_access": self.write_access,
            "expires_at": self.expires_at.isoformat(),
        }


class NodeKernelService:
    def __init__(self, db: Database, settings: Settings, control: NodeControl) -> None:
        self.db = db
        self.settings = settings
        self.control = control
        self._leases: dict[int, dict[str, Lease]] = {}
        self._lock = Lock()

    def _purge_locked(self, node_id: int, now: float | None = None) -> None:
        current = monotonic() if now is None else now
        rows = self._leases.get(node_id, {})
        for lease_id, lease in list(rows.items()):
            if lease.expires_mono <= current:
                del rows[lease_id]
        if not rows:
            self._leases.pop(node_id, None)

    def _node(self, node_id: int, site_id: int) -> tuple[Node, int]:
        with self.db.scope() as session:
            row = session.execute(
                select(Node, Relay.site_id)
                .join(Gateway, Node.gateway_id == Gateway.gateway_id)
                .join(Relay, Gateway.relay_id == Relay.relay_id)
                .where(Node.node_id == node_id)
            ).first()
            if row is None:
                raise not_found("node", node_id)
            node, actual_site = row
            if actual_site != site_id:
                raise conflict(
                    "node_site_mismatch",
                    node_id=node_id,
                    expected_site_id=site_id,
                    actual_site_id=actual_site,
                )
            return node, actual_site

    def state(self, node_id: int, site_id: int) -> dict[str, Any]:
        node, actual_site = self._node(node_id, site_id)
        with self._lock:
            self._purge_locked(node_id)
            rows = sorted(
                self._leases.get(node_id, {}).values(), key=lambda row: row.expires_at
            )
            exclusive = [row for row in rows if row.write_access or row.mode != "monitor"]
            capabilities, _ = render_capabilities(node.capabilities_json)
            return {
                "node_id": node_id,
                "site_id": actual_site,
                "capabilities": capabilities,
                "mode": exclusive[0].mode if exclusive else "monitor",
                "leases": [row.public() for row in rows],
                "server_time": utcnow().isoformat(),
            }

    def acquire(
        self,
        node_id: int,
        site_id: int,
        *,
        mode: str,
        owner: str,
        ttl_s: int,
        write_access: bool,
    ) -> dict[str, Any]:
        self._node(node_id, site_id)
        if mode not in MODES:
            raise conflict("lease_mode_invalid", mode=mode)
        if not owner or len(owner) > 120:
            raise conflict("lease_owner_invalid")
        if not 5 <= ttl_s <= 300:
            raise conflict("lease_ttl_invalid", ttl_s=ttl_s)
        now = monotonic()
        expires_at = utcnow() + timedelta(seconds=ttl_s)
        with self._lock:
            self._purge_locked(node_id, now)
            rows = self._leases.setdefault(node_id, {})
            same = next((row for row in rows.values() if row.owner == owner), None)
            if same is not None:
                if same.mode != mode or same.write_access != write_access:
                    raise conflict(
                        "lease_mode_change", owner=owner, current_mode=same.mode
                    )
                same.expires_mono = now + ttl_s
                same.expires_at = expires_at
                return same.public()
            exclusive = write_access or mode != "monitor"
            for row in rows.values():
                if exclusive or row.write_access or row.mode != "monitor":
                    raise conflict(
                        "lease_conflict",
                        mode=mode,
                        holders=[row.public() for row in rows.values()],
                    )
            lease = Lease(
                id=secrets.token_urlsafe(18),
                node_id=node_id,
                mode=mode,
                owner=owner,
                write_access=write_access,
                expires_mono=now + ttl_s,
                expires_at=expires_at,
            )
            rows[lease.id] = lease
            return lease.public()

    def release(self, node_id: int, site_id: int, lease_id: str) -> dict[str, Any]:
        self._node(node_id, site_id)
        with self._lock:
            self._purge_locked(node_id)
            rows = self._leases.get(node_id, {})
            lease = rows.pop(lease_id, None)
            if lease is None:
                raise HTTPException(
                    404, {"reason": "lease_not_found", "lease_id": lease_id}
                )
            if not rows:
                self._leases.pop(node_id, None)
        return {"released": lease.id, **self.state(node_id, site_id)}

    async def send(
        self,
        node_id: int,
        command: str,
        *,
        write: bool,
        lease_id: str | None,
        site_id: int | None,
    ) -> dict[str, Any]:
        if not write:
            if site_id is not None:
                self._node(node_id, site_id)
            return await self.control.send(node_id, command)
        if site_id is None:
            raise conflict("site_required")
        self._node(node_id, site_id)
        if lease_id is None:
            state = self.state(node_id, site_id)
            lease = self.acquire(
                node_id,
                site_id,
                mode=state["mode"],
                owner="command:ephemeral",
                ttl_s=5,
                write_access=True,
            )
            try:
                return await self.control.send(node_id, command)
            finally:
                self.release(node_id, site_id, lease["id"])
        with self._lock:
            self._purge_locked(node_id)
            lease = self._leases.get(node_id, {}).get(lease_id)
            if lease is None or not lease.write_access:
                raise conflict("lease_conflict", lease_id=lease_id)
        return await self.control.send(node_id, command)
