"""Registered API apps (API keys) for algos: create once, act as the user on market data + trading only, revoke."""
import pytest

from app.api import deps
from app.database.session import SessionLocal
from app.market_data.instrument_master import sync_nse_equities
from tests.conftest import register
from tests.test_instruments import ROWS
from tests.test_trading import px  # noqa: F401  (fixture)


def _acc(client, auth, name="Main"):
    r = client.post("/api/accounts", headers=auth, json={"name": name, "initial_capital": "1000000"})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _key(client, auth, **body):
    r = client.post("/api/keys", headers=auth, json={"name": "My algo", **body})
    assert r.status_code == 201, r.text
    return r.json()


def test_register_list_and_revoke_a_key(client, auth):
    out = _key(client, auth)
    key = out["api_key"]
    assert key.startswith("sahi_") and out["scope"] == "trade"
    listed = client.get("/api/keys", headers=auth).json()["keys"]
    assert len(listed) == 1 and listed[0]["name"] == "My algo" and "api_key" not in listed[0]
    assert key not in str(listed)                                          # shown once, never again
    k = {"X-API-Key": key}
    assert client.get("/api/auth/me", headers=k).status_code == 200
    assert client.get("/api/accounts", headers=k).status_code == 200
    assert client.delete(f"/api/keys/{out['id']}", headers=auth).json() == {"ok": True}
    assert client.get("/api/accounts", headers=k).status_code == 401
    assert client.get("/api/keys", headers=auth).json()["keys"] == []


def test_a_key_cannot_manage_keys_funds_admin_or_password(client, auth):
    k = {"X-API-Key": _key(client, auth)["api_key"]}
    acc = _acc(client, auth)
    assert client.get("/api/keys", headers=k).status_code == 403
    assert client.post("/api/keys", headers=k, json={"name": "x"}).status_code == 403
    assert client.post(f"/api/accounts/{acc}/deposit", headers=k, json={"amount": "100"}).status_code == 403
    assert client.post("/api/accounts", headers=k, json={"name": "B", "initial_capital": "1000"}).status_code == 403
    assert client.put(f"/api/accounts/{acc}/risk", headers=k, json={"risk_per_trade_pct": "1", "max_open_positions": 5}).status_code == 403
    assert client.post("/api/auth/change-password", headers=k, json={"current_password": "password123",
                                                                     "new_password": "password456"}).status_code == 403
    assert client.get("/api/admin/users", headers=k).status_code == 403
    assert client.get("/api/accounts", headers={"X-API-Key": "sahi_wrong"}).status_code == 401


def test_trade_key_places_orders_and_read_key_cannot(client, auth, px):  # noqa: F811
    with SessionLocal() as db:
        sync_nse_equities(db, ROWS)
    acc = _acc(client, auth)
    order = {"symbol": "RELIANCE", "side": "BUY", "order_type": "MARKET", "quantity": 1}
    trade = {"X-API-Key": _key(client, auth, scope="trade")["api_key"]}
    r = client.post(f"/api/accounts/{acc}/orders", headers=trade, json=order)
    assert r.status_code == 201 and r.json()["status"] == "FILLED", r.text
    read = {"X-API-Key": _key(client, auth, name="Watcher", scope="read")["api_key"]}
    assert client.get(f"/api/accounts/{acc}/positions", headers=read).status_code == 200
    assert client.post(f"/api/accounts/{acc}/orders/preview", headers=read, json=order).status_code == 200
    r = client.post(f"/api/accounts/{acc}/orders", headers=read, json=order)
    assert r.status_code == 403 and "read-only" in r.json()["detail"]


def test_a_key_tied_to_one_account_sees_only_it(client, auth):
    first = _acc(client, auth)
    other = client.post("/api/accounts", headers=auth, json={"name": "Algo", "initial_capital": "50000"}).json()["id"]
    k = {"X-API-Key": _key(client, auth, account_id=other)["api_key"]}
    assert [a["id"] for a in client.get("/api/accounts", headers=k).json()] == [other]
    assert client.get(f"/api/accounts/{first}/orders", headers=k).status_code == 403
    assert client.get(f"/api/accounts/{other}/orders", headers=k).status_code == 200
    someone = register(client, email="b@example.com")                       # another user's account cannot be tied to a key
    theirs = _acc(client, someone)
    assert client.post("/api/keys", headers=auth, json={"name": "x", "account_id": theirs}).status_code == 404


def test_keys_are_rate_limited(client, auth, monkeypatch):
    monkeypatch.setattr(deps, "KEY_BURST", 3.0)
    monkeypatch.setattr(deps, "KEY_RATE", 0.001)
    k = {"X-API-Key": _key(client, auth)["api_key"]}
    codes = [client.get("/api/auth/me", headers=k).status_code for _ in range(5)]
    assert codes[:3] == [200, 200, 200] and codes[-1] == 429


def test_websocket_accepts_a_key_and_refuses_a_revoked_one(client, auth):
    out = _key(client, auth)
    with client.websocket_connect(f"/ws/ticks?api_key={out['api_key']}") as ws:
        assert ws.receive_json()["type"] == "feed"
    client.delete(f"/api/keys/{out['id']}", headers=auth)
    with pytest.raises(Exception):
        with client.websocket_connect(f"/ws/ticks?api_key={out['api_key']}") as ws:
            ws.receive_json()
