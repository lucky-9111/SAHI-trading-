from datetime import date, datetime

from app.database.session import SessionLocal
from app.market_data import angel
from app.trading import pricing
from tests.test_derivatives import fno  # noqa: F401
from tests.test_trading import acct  # noqa: F401
from app.market_data import oi
from app.models.market import OiSnapshot
IST = pricing.IST


def _day(d):
    return datetime(2026, 12, d, 11, 0, tzinfo=IST)


def test_oi_change_against_previous_day(client):
    oi._written.clear()
    with SessionLocal() as db:
        db.add(OiSnapshot(exchange="NFO", token="T1", day=date(2026, 12, 2), oi=1000))
        db.commit()
        r = oi.record_and_change(db, [("NFO", "T1", 1170), ("NFO", "T2", 500)], now=_day(3), market_open=True)
        assert r[("NFO", "T1")] == 17.0
        assert r[("NFO", "T2")] is None                       # no earlier day known
        rows = db.query(OiSnapshot).filter_by(token="T1").count()
        assert rows == 2                                      # today's OI stored
        # after the close (same OI): still compared with the day before
        assert oi.record_and_change(db, [("NFO", "T1", 1170)], now=_day(3).replace(hour=20), market_open=False)[("NFO", "T1")] == 17.0
        # next morning before the open, today has no row: the newest row (yesterday, same OI) is the last session
        assert oi.record_and_change(db, [("NFO", "T1", 1170)], now=_day(4).replace(hour=8), market_open=False)[("NFO", "T1")] == 17.0


def test_chain_has_oi_fields(client, auth, fno, monkeypatch):  # noqa: F811
    pricing._qcache.clear()
    oi._written.clear()
    feed = {"99926000": 26040.0, "50002": 210.0, "50003": 190.0, "50004": 160.0}

    def fake(exchange_tokens):
        return [{"exchange": ex, "symbolToken": t, "ltp": feed[t], "close": feed[t] - 10, "netChange": 10, "percentChange": 5,
                 "tradeVolume": 1, "opnInterest": 7116000} for ex, toks in exchange_tokens.items() for t in toks if t in feed]

    monkeypatch.setattr(angel.provider, "get_market_data", fake)
    c = client.get("/api/derivatives/NIFTY/chain", params={"expiry": "2099-12-30"}, headers=auth).json()
    ce = c["rows"][0]["ce"]
    assert ce["oi"] == 7116000 and ce["prev_close"] == "200.0" and ce["change"] == "10"
    assert ce["oi_pct"] is None                                  # no previous day stored yet
