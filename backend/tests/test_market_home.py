from decimal import Decimal

import pytest

from app.api.market import trend_label
from app.database.session import SessionLocal
from app.market_data import sahi
from app.market_data.instrument_master import sync_nse_equities
from app.trading import pricing
from tests.conftest import register
from tests.sahi_fake import install_quotes, quote_row
from tests.test_instruments import ROWS

FEED = {
    "10854": quote_row(25884.5, 25819.25),                        # NIFTY 50 (its SAHI id)
    "2885": quote_row(1396.2, 1373.9, volume=20028816),           # RELIANCE (test id)
    "11536": quote_row(2640.3, 2517.3, volume=5534593),           # TCS
}


@pytest.fixture()
def feed(monkeypatch):
    pricing._qcache.clear()
    return install_quotes(monkeypatch, FEED)


@pytest.fixture()
def seeded(client):
    with SessionLocal() as db:
        sync_nse_equities(db, ROWS)


def test_trend_labels():
    assert trend_label(2.0) == "Strong uptrend" and trend_label(0.3) == "Uptrend"
    assert trend_label(0.0) == "Sideways" and trend_label(-0.3) == "Downtrend" and trend_label(-2) == "Strong downtrend"


def test_overview_returns_real_provider_numbers(client, auth, feed):
    d = client.get("/api/market/overview", headers=auth).json()
    nifty = d["indices"][0]
    assert nifty["name"] == "NIFTY 50" and Decimal(nifty["ltp"]) == Decimal("25884.5")
    assert Decimal(nifty["change"]) == Decimal("65.25") and nifty["trend"] == "Uptrend"
    assert [i["key"] for i in d["indices"]] == ["NIFTY50"]  # only what the provider returned


def test_quotes_are_cached_to_protect_rate_limit(client, auth, feed):
    client.get("/api/market/overview", headers=auth)
    client.get("/api/market/overview", headers=auth)
    assert feed["n"] == 1  # one batched call for every exchange; the second request is served from cache


def test_overview_503_when_provider_down(client, auth):
    pricing._qcache.clear()                                    # the test environment has no SAHI keys
    r = client.get("/api/market/overview", headers=auth)
    assert r.status_code == 503 and "SAHI API keys are not set" in r.json()["detail"]


def test_stock_list_skips_unknown_symbols(client, auth, feed, seeded):
    d = client.get("/api/market/lists/popular", headers=auth).json()
    syms = [r["symbol"] for r in d["items"]]
    assert "RELIANCE" in syms and "TCS" in syms and "SBIN" not in syms
    assert client.get("/api/market/lists/nope", headers=auth).status_code == 404


def test_watchlist_crud_and_quotes(client, auth, feed, seeded):
    lists = client.get("/api/watchlists", headers=auth).json()
    assert len(lists) == 1 and [i["symbol"] for i in lists[0]["items"]] == ["RELIANCE", "TCS", "INFY"]   # the starter stocks we have
    wid = lists[0]["id"]
    for i in lists[0]["items"]:
        assert client.delete(f"/api/watchlists/{wid}/items/{i['instrument_id']}", headers=auth).status_code == 204
    assert client.get("/api/watchlists", headers=auth).json()[0]["items"] == []                       # removed stocks stay removed
    assert client.post(f"/api/watchlists/{wid}/items", json={"symbol": "reliance"}, headers=auth).status_code == 201
    assert client.post(f"/api/watchlists/{wid}/items", json={"symbol": "RELIANCE"}, headers=auth).status_code == 409
    assert client.post(f"/api/watchlists/{wid}/items", json={"symbol": "NOPE"}, headers=auth).status_code == 404
    item = client.get("/api/watchlists", headers=auth).json()[0]["items"][0]
    assert item["symbol"] == "RELIANCE" and Decimal(item["ltp"]) == Decimal("1396.2") and item["pct"] == "1.62"
    assert client.delete(f"/api/watchlists/{wid}/items/{item['instrument_id']}", headers=auth).status_code == 204
    assert client.get("/api/watchlists", headers=auth).json()[0]["items"] == []


def test_multiple_watchlists_and_separation(client, auth, seeded):
    assert client.post("/api/watchlists", json={"name": "Swing"}, headers=auth).status_code == 201
    assert client.post("/api/watchlists", json={"name": "Swing"}, headers=auth).status_code == 409
    wid = client.get("/api/watchlists", headers=auth).json()[0]["id"]
    h2 = register(client, "w2@example.com")
    assert client.post(f"/api/watchlists/{wid}/items", json={"symbol": "TCS"}, headers=h2).status_code == 404
    assert client.delete(f"/api/watchlists/{wid}", headers=h2).status_code == 404
    assert client.delete(f"/api/watchlists/{wid}", headers=auth).status_code == 204


def test_watchlist_without_prices_still_lists_stocks(client, auth, seeded):
    pricing._qcache.clear()                                    # no SAHI keys in tests: no prices
    wid = client.get("/api/watchlists", headers=auth).json()[0]["id"]
    client.post(f"/api/watchlists/{wid}/items", json={"symbol": "TCS"}, headers=auth)
    w = client.get("/api/watchlists", headers=auth).json()[0]
    assert w["prices_available"] is False and w["items"][0]["ltp"] is None


# a SAHI full quote (paise), as GET /v1/marketdata/quotes returns it
FULL_ROW = {"last_trade_price": 139620, "last_trade_time": 1796293758000, "last_trade_qty": 10, "volume_today": 20028816,
            "average_price": 139012, "open_price": 138000, "high_price": 140150, "low_price": 137510, "prev_close_price": 137390,
            "dpr_upper": 151125, "dpr_lower": 123655, "yearly_high": 160880, "yearly_low": 111485, "prev_open_interest": None,
            "open_interest": None, "best_buys": [{"price": 139610, "qty": 367, "num_orders": 4}],
            "best_sells": [{"price": 139630, "qty": 6, "num_orders": 1}], "total_buy_qty": 950693, "total_sell_qty": 2012596}


def test_snapshot_depth_and_ranges(client, auth, seeded, monkeypatch):
    from app.api import market
    market._snap_cache.clear()
    calls = install_quotes(monkeypatch, {"2885": FULL_ROW})
    r = client.get("/api/market/snapshot/reliance", headers=auth)
    assert r.status_code == 200
    d = r.json()
    assert d["week52_high"] == 1608.8 and d["low"] == 1375.1 and d["total_buy_qty"] == 950693 and d["upper_circuit"] == 1511.25
    assert d["bids"][0] == {"price": 1396.1, "qty": 367, "orders": 4}
    assert d["bids"][1] == {"price": None, "qty": 0, "orders": 0}   # padded to 5 levels with empty ones
    assert len(d["bids"]) == 5 and len(d["asks"]) == 5
    assert d["asks"][0]["qty"] == 6 and d["oi"] == 0 and not d["is_index"]
    client.get("/api/market/snapshot/RELIANCE", headers=auth)
    assert calls["n"] == 1                                          # cached
    assert client.get("/api/market/snapshot/NOPE", headers=auth).status_code == 404


def test_similar_stocks_same_industry(client, auth, feed, seeded):
    d = client.get("/api/market/similar/TCS", headers=auth).json()
    assert d["industry"] == "IT - Software" and d["full_name"] == "Tata Consultancy Services Ltd"
    syms = [r["symbol"] for r in d["items"]]
    assert "TCS" not in syms and syms[0] == "INFY"                  # only peers present in the instrument master
    assert d["items"][0]["name"] == "Infosys"
    assert client.get("/api/market/similar/UNKNOWNX", headers=auth).json()["items"] == []


def test_quotes_survive_a_dropped_broker_call(monkeypatch):
    import time as _t
    from app.market_data.provider import ProviderError
    pricing._qcache.clear()
    install_quotes(monkeypatch, {"2885": FEED["2885"]})
    first = pricing.get_quotes([("NSE", "2885")])
    assert (first[("NSE", "2885")].ltp, first[("NSE", "2885")].change, str(first[("NSE", "2885")].pct)) == (Decimal("1396.2"), Decimal("22.3"), "1.62")
    # 20 s later the fresh cache has run out and the broker times out: the 20 s old quote is shown
    ts, q = pricing._qcache[("NSE", "2885")]
    pricing._qcache[("NSE", "2885")] = (ts - 20, q)

    def down(tokens):
        raise ProviderError("Request failed: ConnectTimeout")

    monkeypatch.setattr(sahi.provider, "quotes", down)
    assert pricing.get_quotes([("NSE", "2885")]) == first
    # older than a minute: no longer shown
    pricing._qcache[("NSE", "2885")] = (_t.time() - 120, q)
    with pytest.raises(pricing.PriceUnavailable):
        pricing.get_quotes([("NSE", "2885")])


def test_watchlist_default_name_and_company_names(client, auth, feed, seeded):
    lists = client.get("/api/watchlists", headers=auth).json()
    assert lists[0]["name"] == "My Stocks"                     # the SAHI app's first list
    client.post(f"/api/watchlists/{lists[0]['id']}/items", json={"symbol": "RELIANCE"}, headers=auth)
    item = client.get("/api/watchlists", headers=auth).json()[0]["items"][0]
    assert item["name"] == "Reliance Industries"


def test_starter_stocks_only_once_and_only_into_an_empty_list(client, auth, seeded):
    from app.models import WatchlistSeed, WatchlistStock
    from app.models.market import Instrument
    h2 = register(client, "fresh@example.com")
    wid = client.get("/api/watchlists", headers=auth).json()[0]["id"]
    with SessionLocal() as db:                                  # a user from before: their own list already has a stock
        db.query(WatchlistStock).filter(WatchlistStock.watchlist_id == wid).delete()
        db.add(WatchlistStock(watchlist_id=wid, instrument_id=db.query(Instrument).filter(Instrument.symbol == "TCS").first().id))
        db.query(WatchlistSeed).delete(); db.commit()
    assert [i["symbol"] for i in client.get("/api/watchlists", headers=auth).json()[0]["items"]] == ["TCS"]
    assert [i["symbol"] for i in client.get("/api/watchlists", headers=h2).json()[0]["items"]] == ["RELIANCE", "TCS", "INFY"]


def test_starter_stocks_wait_for_the_instrument_master(client, auth):
    from app.models import WatchlistSeed
    assert client.get("/api/watchlists", headers=auth).json()[0]["items"] == []
    with SessionLocal() as db:
        assert db.query(WatchlistSeed).count() == 0             # not marked: filled on a later visit
        sync_nse_equities(db, ROWS)
    assert len(client.get("/api/watchlists", headers=auth).json()[0]["items"]) == 3


def test_old_default_list_is_renamed(client, auth, seeded):
    from app.models import Watchlist
    client.get("/api/watchlists", headers=auth)
    with SessionLocal() as db:
        w = db.query(Watchlist).first()
        w.name = "My Watchlist"
        db.commit()
    assert [x["name"] for x in client.get("/api/watchlists", headers=auth).json()] == ["My Stocks"]


def test_scanner_orders_gainers_losers_and_active():
    from app.api.market import scan
    rows = [{"symbol": s, "ltp": str(ltp), "pct": None if p is None else str(p), "volume": v} for s, ltp, p, v in
            [("A", 100, 2.5, 10), ("B", 50, -1.2, 1000), ("C", 10, 0.4, 5), ("D", 20, -3.0, 1), ("E", 30, None, 9)]]
    assert [r["symbol"] for r in scan(rows, "gainers")] == ["A", "C"]
    assert [r["symbol"] for r in scan(rows, "losers")] == ["D", "B"]
    assert [r["symbol"] for r in scan(rows, "active")] == ["B", "A", "C", "D"]


def test_scanner_endpoint(client, auth, feed, seeded):
    d = client.get("/api/market/scanner/gainers?universe=nifty50", headers=auth).json()
    assert [r["symbol"] for r in d["items"]] == ["TCS", "RELIANCE"]          # TCS +4.9 %, RELIANCE +1.6 %
    assert d["items"][1]["name"] == "Reliance Industries"
    assert client.get("/api/market/scanner/losers", headers=auth).json()["items"] == []
    assert client.get("/api/market/scanner/nope", headers=auth).status_code == 404
    assert client.get("/api/market/scanner/gainers?universe=nope", headers=auth).status_code == 404


def test_recent_mixes_stocks_and_indices_in_order(client, auth, feed, seeded):
    d = client.get("/api/market/recent?items=NSE:NIFTY,NSE:RELIANCE,NSE:NOPE", headers=auth).json()
    assert [(r["symbol"], r["kind"]) for r in d["items"]] == [("NIFTY", "index"), ("RELIANCE", "stock")]
    assert d["items"][0]["name"] == "NIFTY50" and Decimal(d["items"][0]["ltp"]) == Decimal("25884.5")
    assert d["items"][1]["name"] == "Reliance Industries"


def test_sensex_is_searchable_and_listed_in_recent(client, auth, seeded):
    hits = client.get("/api/instruments/search?q=sensex", headers=auth).json()
    assert {"symbol": "SENSEX", "exchange": "BSE", "instrument_type": "IDX"}.items() <= hits[0].items()
    rows = client.get("/api/market/recent?items=BSE:SENSEX,NSE:NIFTY", headers=auth).json()["items"]
    assert [(r["symbol"], r["exchange"], r["kind"]) for r in rows] == [("SENSEX", "BSE", "index"), ("NIFTY", "NSE", "index")]
