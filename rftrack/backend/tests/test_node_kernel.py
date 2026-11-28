from test_node_control import make_rig


def test_kernel_state_contract_exposes_empty_monitor_and_capabilities(db_path):
    rig = make_rig(db_path)
    with rig.client as client:
        state = client.get(
            f"/api/nodes/{rig.nodes['serial']['node_id']}/kernel",
            params={"site": rig.site_id},
        ).json()
        assert state["mode"] == "monitor"
        assert state["leases"] == []
        assert "levels" in state["capabilities"]


def test_monitor_read_leases_coexist_and_release_returns_to_monitor(db_path):
    rig = make_rig(db_path)
    with rig.client as client:
        node_id = rig.nodes["serial"]["node_id"]
        url = f"/api/nodes/{node_id}/kernel/lease"
        params = {"site": rig.site_id}
        first = client.post(
            url,
            params=params,
            json={"mode": "monitor", "owner": "a", "ttl_s": 30, "write_access": False},
        )
        second = client.post(
            url,
            params=params,
            json={"mode": "monitor", "owner": "b", "ttl_s": 30, "write_access": False},
        )
        assert first.status_code == second.status_code == 200
        state = client.get(f"/api/nodes/{node_id}/kernel", params=params).json()
        assert state["mode"] == "monitor"
        assert "levels" in state["capabilities"]
        assert len(state["leases"]) == 2
        for lease in (first.json(), second.json()):
            assert client.delete(
                f"/api/nodes/{node_id}/kernel/lease/{lease['id']}", params=params
            ).status_code == 200
        state = client.get(f"/api/nodes/{node_id}/kernel", params=params).json()
        assert state["leases"] == []
        assert state["mode"] == "monitor"


def test_a_write_lease_is_exclusive_and_conflict_names_the_holder(db_path):
    rig = make_rig(db_path)
    with rig.client as client:
        node_id = rig.nodes["serial"]["node_id"]
        url = f"/api/nodes/{node_id}/kernel/lease"
        params = {"site": rig.site_id}
        assert client.post(
            url,
            params=params,
            json={"mode": "monitor", "owner": "writer", "ttl_s": 30, "write_access": True},
        ).status_code == 200
        blocked = client.post(
            url,
            params=params,
            json={"mode": "monitor", "owner": "reader", "ttl_s": 30, "write_access": False},
        )
        assert blocked.status_code == 409
        assert blocked.json()["detail"]["reason"] == "lease_conflict"
        assert blocked.json()["detail"]["holders"][0]["owner"] == "writer"


def test_timer_mode_is_exclusive_even_without_write_access(db_path):
    rig = make_rig(db_path)
    with rig.client as client:
        node_id = rig.nodes["serial"]["node_id"]
        url = f"/api/nodes/{node_id}/kernel/lease"
        params = {"site": rig.site_id}
        assert client.post(
            url,
            params=params,
            json={"mode": "timer", "owner": "timer", "ttl_s": 30, "write_access": False},
        ).status_code == 200
        blocked = client.post(
            url,
            params=params,
            json={"mode": "monitor", "owner": "other", "ttl_s": 30, "write_access": False},
        )
        assert blocked.status_code == 409
        state = client.get(f"/api/nodes/{node_id}/kernel", params=params).json()
        assert state["mode"] == "timer"


def test_same_owner_same_mode_renews_but_mode_change_requires_release(db_path):
    rig = make_rig(db_path)
    with rig.client as client:
        node_id = rig.nodes["serial"]["node_id"]
        url = f"/api/nodes/{node_id}/kernel/lease"
        params = {"site": rig.site_id}
        payload = {"mode": "monitor", "owner": "same", "ttl_s": 30, "write_access": False}
        first = client.post(url, params=params, json=payload).json()
        renewed = client.post(url, params=params, json=payload).json()
        assert renewed["id"] == first["id"]
        changed = client.post(
            url,
            params=params,
            json={**payload, "mode": "power", "write_access": True},
        )
        assert changed.status_code == 409
        assert changed.json()["detail"]["reason"] == "lease_mode_change"


def test_expired_lease_is_removed_lazily(db_path):
    rig = make_rig(db_path)
    with rig.client as client:
        node_id = rig.nodes["serial"]["node_id"]
        lease = client.post(
            f"/api/nodes/{node_id}/kernel/lease",
            params={"site": rig.site_id},
            json={"mode": "monitor", "owner": "old", "ttl_s": 5, "write_access": True},
        ).json()
        rig.app.state.node_kernel._leases[node_id][lease["id"]].expires_mono -= 301
        state = client.get(
            f"/api/nodes/{node_id}/kernel", params={"site": rig.site_id}
        ).json()
        assert state["leases"] == []


def test_fixed_node_from_another_site_is_rejected(db_path):
    rig = make_rig(db_path)
    with rig.client as client:
        node_id = rig.nodes["serial"]["node_id"]
        response = client.get(
            f"/api/nodes/{node_id}/kernel", params={"site": rig.site_id + 1000}
        )
        assert response.status_code == 409
        assert response.json()["detail"]["reason"] == "node_site_mismatch"


def test_old_command_request_still_works_and_query_needs_no_lease(db_path):
    rig = make_rig(db_path)
    with rig.client as client:
        node_id = rig.nodes["serial"]["node_id"]
        assert client.post(
            f"/api/nodes/{node_id}/command", json={"command": "STATUS?"}
        ).status_code == 200
        response = client.post(
            f"/api/nodes/{node_id}/command",
            json={"command": "STATUS?", "write": False, "site": rig.site_id},
        )
        assert response.status_code == 200


def test_write_command_with_invalid_lease_is_rejected_and_no_lease_gets_short_lease(db_path):
    rig = make_rig(db_path)
    with rig.client as client:
        node_id = rig.nodes["serial"]["node_id"]
        invalid = client.post(
            f"/api/nodes/{node_id}/command",
            json={"command": "GAIN 45", "write": True, "lease_id": "missing", "site": rig.site_id},
        )
        assert invalid.status_code == 409
        assert invalid.json()["detail"]["reason"] == "lease_conflict"
        ok = client.post(
            f"/api/nodes/{node_id}/command",
            json={"command": "GAIN 45", "write": True, "site": rig.site_id},
        )
        assert ok.status_code == 200
        state = client.get(
            f"/api/nodes/{node_id}/kernel", params={"site": rig.site_id}
        ).json()
        assert state["leases"] == []


def test_aggregator_can_read_kernel_state_but_cannot_acquire_or_write(db_path):
    rig = make_rig(db_path, instance_role="aggregator")
    with rig.client as client:
        node_id = rig.nodes["serial"]["node_id"]
        assert client.get(
            f"/api/nodes/{node_id}/kernel", params={"site": rig.site_id}
        ).status_code == 200
        denied = client.post(
            f"/api/nodes/{node_id}/kernel/lease",
            params={"site": rig.site_id},
            json={"mode": "monitor", "owner": "aggregator", "ttl_s": 30, "write_access": False},
        )
        assert denied.status_code == 405
        assert denied.json()["detail"]["reason"] == "aggregator_read_only"
        assert client.post(
            f"/api/nodes/{node_id}/command",
            json={"command": "GAIN 45", "write": True, "site": rig.site_id},
        ).status_code == 405
