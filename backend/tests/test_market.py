from datetime import datetime

from app.database.session import SessionLocal
from app.market_data import angel
from app.market_data.angel import AngelProvider
from app.market_data.instrument_master import sync_nse_equities
from app.market_data.provider import NotConfigured, rows_to_candles, window_for
from tests.test_instruments import ROWS

import pytest

DAILY = [
    ["2026-11-02T00:00:00+05:30", 100, 110, 95, 105, 1000],
    ["2026-11-03T00:00:00+05:30", 105, 120, 100, 118, 2000],
    ["2026-11-04T00:00:00+05:30", 118, 119, 90, 92, 3000],
    ["2026-11-09T00:00:00+05:30", 92, 99, 91, 98, 500],
]


def test_rows_to_candles_sorted_deduped_ist_shift():
    rows = [DAILY[1], DAILY[0], DAILY[0]]
    c = rows_to_candles(rows)
    assert [x.close for x in c] == [105.0, 118.0]
    assert c[0].time == 1793577600  # 2026-11-02 00:00 treated as UTC (IST wall clock)


def test_weekly_resample_ohlcv():
    c = rows_to_candles(DAILY, "W-FRI")
    wk1 = c[0]
    assert (wk1.open, wk1.high, wk1.low, wk1.close, wk1.volume) == (100, 120, 90, 92, 6000)
    assert len(c) == 2


def test_window_respects_provider_limits():
    for tf in ("1m", "5m", "15m", "30m", "1h", "1d", "1w", "1M"):
        _, s, e, _ = window_for(tf, datetime(2026, 11, 26))
        assert (e - s).days > 0


def test_provider_not_configured(monkeypatch):
    monkeypatch.setattr(AngelProvider, "configured", staticmethod(lambda: False))
    p = AngelProvider()
    assert p.status()["state"] == "DISCONNECTED"
    with pytest.raises(NotConfigured):
        p.get_candles("NSE", "2885", "ONE_DAY", datetime(2026, 1, 1), datetime(2026, 2, 1))


class FakeClient:
    def __init__(self):
        self.logins, self.fail_once = 0, True

    def generateSession(self, *a):
        self.logins += 1
        return {"status": True}

    def getCandleData(self, params):
        if self.fail_once:
            self.fail_once = False
            return {"status": False, "errorcode": "AG8002", "message": "Invalid Token"}
        return {"status": True, "data": DAILY}


def test_provider_relogs_in_on_expired_token(monkeypatch):
    monkeypatch.setattr(AngelProvider, "configured", staticmethod(lambda: True))
    fake = FakeClient()
    p = AngelProvider(client_factory=lambda: fake)
    monkeypatch.setattr("app.market_data.angel.MIN_CALL_GAP", 0)
    import pyotp
    monkeypatch.setattr(pyotp, "TOTP", lambda s: type("T", (), {"now": lambda self: "123456"})())
    rows = p.get_candles("NSE", "2885", "ONE_DAY", datetime(2026, 1, 1), datetime(2026, 2, 1))
    assert len(rows) == 4 and fake.logins == 2
    assert p.status()["state"] == "DELAYED"  # never LIVE for historical data


class ScriptedClient:
    """Answers getCandleData from a script: a dict is returned, an Exception is raised."""
    def __init__(self, script):
        self.script, self.calls = list(script), 0

    def generateSession(self, *a):
        return {"status": True}

    def getCandleData(self, params):
        self.calls += 1
        r = self.script.pop(0) if self.script else {"status": True, "data": DAILY}
        if isinstance(r, Exception):
            raise r
        return r


def _scripted(monkeypatch, script):
    monkeypatch.setattr(AngelProvider, "configured", staticmethod(lambda: True))
    for name in ("MIN_CALL_GAP", "HIST_CALL_GAP"):
        monkeypatch.setattr(f"app.market_data.angel.{name}", 0)
    monkeypatch.setattr("app.market_data.angel.RATE_RETRY_WAITS", (0, 0))
    import pyotp
    monkeypatch.setattr(pyotp, "TOTP", lambda s: type("T", (), {"now": lambda self: "123456"})())
    fake = ScriptedClient(script)
    return AngelProvider(client_factory=lambda: fake), fake


ACCESS_RATE = Exception("Couldn't parse the JSON response received from the server: b'Access denied because of exceeding access rate'")


def test_rate_limit_detection():
    from app.market_data.angel import is_rate_limit
    assert is_rate_limit(str(ACCESS_RATE))
    assert is_rate_limit("Too many requests", "AB1021") and is_rate_limit("", "AB1004")
    assert not is_rate_limit("Failed to generate session") and not is_rate_limit("Invalid symboltoken", "AB1018")


def test_candles_retry_through_rate_limits(monkeypatch):
    p, fake = _scripted(monkeypatch, [ACCESS_RATE, {"status": False, "errorcode": "AB1021", "message": "Too many requests"}])
    assert len(p.get_candles("NSE", "2885", "ONE_DAY", datetime(2026, 1, 1), datetime(2026, 2, 1))) == 4
    assert fake.calls == 3


def test_candles_cache_survives_the_clock_moving(monkeypatch):
    p, fake = _scripted(monkeypatch, [])
    p.get_candles("NSE", "2885", "ONE_DAY", datetime(2026, 1, 1, 9, 15), datetime(2026, 2, 1, 10, 1))
    p.get_candles("NSE", "2885", "ONE_DAY", datetime(2026, 1, 1, 9, 16), datetime(2026, 2, 1, 10, 2))  # a minute later
    assert fake.calls == 1


def test_candles_serve_last_good_copy_while_rate_limited(monkeypatch):
    from app.market_data.provider import RateLimited
    p, fake = _scripted(monkeypatch, [{"status": True, "data": DAILY}] + [ACCESS_RATE] * 6)
    p.get_candles("NSE", "2885", "ONE_DAY", datetime(2026, 1, 1), datetime(2026, 2, 1))
    p._candle_cache.clear()  # the fresh cache expired
    assert len(p.get_candles("NSE", "2885", "ONE_DAY", datetime(2026, 1, 1), datetime(2026, 2, 1))) == 4
    with pytest.raises(RateLimited):  # nothing good to fall back on for another instrument
        p.get_candles("NSE", "1594", "ONE_DAY", datetime(2026, 1, 1), datetime(2026, 2, 1))


def test_candles_endpoint_503_when_unconfigured(client, auth, monkeypatch):
    monkeypatch.setattr(AngelProvider, "configured", staticmethod(lambda: False))
    with SessionLocal() as db:
        sync_nse_equities(db, ROWS)
    r = client.get("/api/market/candles", params={"symbol": "TCS", "timeframe": "1d"}, headers=auth)
    assert r.status_code == 503
    assert client.get("/api/market/candles", params={"symbol": "NOPE"}, headers=auth).status_code == 404
    assert client.get("/api/market/candles", params={"symbol": "TCS", "timeframe": "9x"}, headers=auth).status_code == 422
    assert client.get("/api/market/status", headers=auth).json()["state"] == "DISCONNECTED"
    assert angel.provider is not None


def test_failed_candle_call_serves_last_good_chart(monkeypatch):
    p, fake = _scripted(monkeypatch, [{"status": True, "data": DAILY}, TimeoutError("read timed out")])
    first = p.get_candles("NSE", "2885", "FIVE_MINUTE", datetime(2026, 1, 1), datetime(2026, 1, 2, 10, 0))
    p._candle_cache.clear()                                     # the fresh cache has run out
    again = p.get_candles("NSE", "2885", "FIVE_MINUTE", datetime(2026, 1, 1), datetime(2026, 1, 2, 10, 5))
    assert again == first and fake.calls == 2                   # the dropped call did not become an error


def test_slow_call_does_not_block_other_calls(monkeypatch):
    """A hanging candle request must not hold the provider lock: a quote started meanwhile finishes first."""
    import threading
    import time as _t
    p, fake = _scripted(monkeypatch, [])
    p._ensure = lambda: setattr(p, "_client", fake)
    started, done = threading.Event(), []

    def slow(c):
        started.set(); _t.sleep(0.6); done.append("slow"); return {"status": True, "data": []}

    t = threading.Thread(target=lambda: p._request_once(slow, "candles"))
    t.start(); started.wait(1)
    p._request_once(lambda c: (done.append("quick"), {"status": True})[1], "quote")
    t.join()
    assert done == ["quick", "slow"]


def test_timeframes_listed_and_custom():
    from app.market_data.provider import timeframe_spec
    assert timeframe_spec("10m")[0] == "TEN_MINUTE" and timeframe_spec("10m")[3] is None
    assert timeframe_spec("75m") == ("FIFTEEN_MINUTE", 200, 60, "75min")
    assert timeframe_spec("7m")[0] == "ONE_MINUTE" and timeframe_spec("7m")[3] == "7min"      # custom from 1m
    assert timeframe_spec("45m")[0] == "FIFTEEN_MINUTE" and timeframe_spec("45m")[3] == "45min"
    assert timeframe_spec("120m")[0] == "ONE_HOUR"
    assert timeframe_spec("0m") is None and timeframe_spec("400m") is None and timeframe_spec("abc") is None


def test_75_minute_candles_start_at_the_open():
    rows = [[f"2026-12-03T{h:02d}:{m:02d}:00+05:30", 100, 101, 99, 100, 10]
            for h, m in [(9, 15), (9, 30), (9, 45), (10, 0), (10, 15), (10, 30), (10, 45)]]
    c = rows_to_candles(rows, "75min")
    assert len(c) == 2 and c[0].volume == 50                      # 09:15-10:29 then 10:30-
    assert c[0].time % 86400 == 9 * 3600 + 15 * 60 and c[1].time % 86400 == 10 * 3600 + 30 * 60
