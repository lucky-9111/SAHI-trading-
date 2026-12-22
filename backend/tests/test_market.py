import json
import threading
import time
import urllib.parse
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from app.database.session import SessionLocal
from app.market_data import sahi
from app.market_data.instrument_master import sync_nse_equities
from app.market_data.provider import NotConfigured, ProviderError, RateLimited, rows_to_candles, window_for
from app.market_data.sahi import SahiProvider
from tests.test_instruments import ROWS

DAILY = [
    ["2026-11-02T00:00:00+05:30", 100, 110, 95, 105, 1000],
    ["2026-11-03T00:00:00+05:30", 105, 120, 100, 118, 2000],
    ["2026-11-04T00:00:00+05:30", 118, 119, 90, 92, 3000],
    ["2026-11-09T00:00:00+05:30", 92, 99, 91, 98, 500],
]
D1 = 1796096700000                      # 2026-12-01 09:15 IST in epoch ms
SAHI_CANDLES = {"instrument_id": 2885, "size": "1d", "has_more": False,
                "candles": [[D1, 137800, 138200, 137640, 138180, 426461], [D1 + 86400000, 138180, 139000, 138000, 138900, 1000]]}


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
    for tf in ("1m", "5m", "10m", "15m", "30m", "1h", "4h", "1d", "1w", "1M"):
        _, s, e, _ = window_for(tf, datetime(2026, 11, 26))
        assert (e - s).days > 0


class FakeSahi:
    """Stands in for SAHI's two hosts: mints tokens and answers scripted GETs (status, body, headers) or raises."""

    def __init__(self, script=None, mint=None, delay: float = 0.0):
        self.script, self.mint = list(script or []), mint
        self.calls: list[tuple[str, dict, str]] = []
        self.mints = 0
        self.delay = delay

    def __call__(self, method, url, body, headers):
        if url.endswith("/api/v1/apikeys/token"):
            self.mints += 1
            sent = json.loads(body)
            assert sent["key_id"] == "key" and sent["secret"] == "sahi_sk_x" and sent["totp"].isdigit() and len(sent["totp"]) == 6
            if self.mint:
                return self.mint
            return 200, {}, json.dumps({"access_token": f"tok{self.mints}", "token_type": "Bearer",
                                        "expires_at": "2099-01-01T06:00:00+05:30", "scope": "marketdata.read"}).encode()
        u = urllib.parse.urlparse(url)
        self.calls.append((u.path, urllib.parse.parse_qs(u.query), headers.get("Authorization")))
        if self.delay and "candles" in u.path:
            time.sleep(self.delay)
        item = self.script.pop(0) if self.script else (200, SAHI_CANDLES if "candles" in u.path else {"data": {}}, {})
        if isinstance(item, Exception):
            raise item
        status, payload, hdrs = item
        return status, hdrs, json.dumps(payload).encode()


KEYS = SimpleNamespace(sahi_key_id="key", sahi_secret="sahi_sk_x", sahi_totp_secret="JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP")


@pytest.fixture()
def fake(monkeypatch):
    monkeypatch.setattr(sahi, "get_settings", lambda: KEYS)
    monkeypatch.setattr(sahi, "GAPS", {})
    monkeypatch.setattr(sahi, "RATE_RETRY_WAITS", (0, 0))

    def make(script=None, **kw):
        f = FakeSahi(script, **kw)
        return SahiProvider(transport=f), f
    return make


def test_provider_not_configured(monkeypatch):
    monkeypatch.setattr(sahi, "get_settings", lambda: SimpleNamespace(sahi_key_id="", sahi_secret="", sahi_totp_secret=""))
    p = SahiProvider(transport=FakeSahi())
    assert p.status()["state"] == "DISCONNECTED"
    with pytest.raises(NotConfigured):
        p.quotes(["2885"])


def test_token_minted_once_and_reused(fake):
    p, f = fake([(200, {"data": {"2885": {"last_trade_price": 139620}}}, {})] * 2)
    assert p.quotes(["2885", "x", "2885"]) == {"2885": {"last_trade_price": 139620}}   # non-numeric ids dropped, duplicates merged
    p.quotes(["2885"])
    assert f.mints == 1 and all(c[2] == "Bearer tok1" for c in f.calls)
    assert f.calls[0][1]["i"] == ["2885"]
    assert p.status()["state"] == "CONNECTED"


def test_expired_token_is_reminted_once(fake):
    p, f = fake([(401, {"error": {"code": "UNAUTHORIZED", "message": "token expired"}}, {}),
                 (200, {"data": {"2885": {"last_trade_price": 1}}}, {})])
    assert "2885" in p.quotes(["2885"])
    assert f.mints == 2 and f.calls[-1][2] == "Bearer tok2"


def test_refused_mint_is_not_retried_in_a_loop(fake):
    p, f = fake(mint=(401, {}, json.dumps({"error": {"code": "InvalidTotp", "message": "bad code"}, "server_time": "12:00:00"}).encode()))
    with pytest.raises(ProviderError, match="InvalidTotp.*clock"):
        p.quotes(["2885"])
    with pytest.raises(ProviderError):
        p.quotes(["2885"])
    assert f.mints == 1                                   # 100 mints a day: a refused key is not hammered


def test_rate_limit_is_retried(fake):
    p, f = fake([(429, {"error": {"code": "RATE_LIMITED"}}, {"Retry-After": "1"}), (429, {}, {}), (200, SAHI_CANDLES, {})])
    assert len(p.get_candles("NSE", "2885", "1d", datetime(2026, 1, 1), datetime(2026, 2, 1))) == 2
    assert len(f.calls) == 3


def test_candles_in_rupees_and_ist(fake):
    p, f = fake()
    rows = p.get_candles("NSE", "2885", "1d", datetime(2026, 12, 1, 9, 15), datetime(2026, 12, 3, 15, 30))
    assert rows[0] == ["2026-12-01T09:15:00+05:30", 1378.0, 1382.0, 1376.4, 1381.8, 426461]
    q = f.calls[0][1]
    assert q["instrument_id"] == ["2885"] and q["size"] == ["1d"] and q["from"] == [str(D1)]   # naive datetimes are IST
    assert rows_to_candles(rows)[0].time == D1 // 1000 + 19800                                     # 09:15 IST wall clock, as the chart reads it


def test_candles_page_backwards(fake):
    p, f = fake([(200, {"candles": [[D1 + 60000, 2, 2, 2, 2, 1]], "has_more": True}, {}),
                 (200, {"candles": [[D1, 1, 1, 1, 1, 1]], "has_more": False}, {})])
    rows = p.get_candles("NSE", "2885", "1m", datetime(2026, 12, 1), datetime(2026, 12, 2))
    assert [r[1] for r in rows] == [0.01, 0.02]
    assert f.calls[1][1]["to"] == [str(D1 + 60000 - 1)]


def test_candles_cache_survives_the_clock_moving(fake):
    p, f = fake()
    p.get_candles("NSE", "2885", "1d", datetime(2026, 1, 1, 9, 15), datetime(2026, 2, 1, 10, 1))
    p.get_candles("NSE", "2885", "1d", datetime(2026, 1, 1, 9, 16), datetime(2026, 2, 1, 10, 2))  # a minute later
    assert len(f.calls) == 1


def test_candles_serve_last_good_copy_while_failing(fake):
    p, f = fake([(200, SAHI_CANDLES, {})] + [(429, {}, {})] * 3 + [ProviderError("Request failed: timed out")])
    p.get_candles("NSE", "2885", "1d", datetime(2026, 1, 1), datetime(2026, 2, 1))
    p._cache.clear()                                       # the fresh cache expired
    assert len(p.get_candles("NSE", "2885", "1d", datetime(2026, 1, 1), datetime(2026, 2, 1))) == 2   # rate limited: old copy
    p._cache.clear()
    assert len(p.get_candles("NSE", "2885", "1d", datetime(2026, 1, 1), datetime(2026, 2, 1))) == 2   # dropped call: old copy
    f.script = [(429, {}, {})] * 3
    with pytest.raises(RateLimited):                       # nothing good to fall back on for another instrument
        p.get_candles("NSE", "1594", "1d", datetime(2026, 1, 1), datetime(2026, 2, 1))


def test_oi_history_from_candles(fake):
    p, f = fake([(200, {"candles": [[D1, 1385, 1385, 1385, 1385, 0, 230300]], "has_more": False}, {})])
    assert p.get_oi_history("NFO", "2063524", "5m", datetime(2026, 12, 1), datetime(2026, 12, 2)) == [
        {"time": "2026-12-01T09:15:00+05:30", "oi": 230300}]
    assert f.calls[0][1]["oi"] == ["true"]


def test_ltp_and_option_chain(fake):
    p, f = fake([(200, {"data": {"10854": {"last_trade_price": 2564850, "last_trade_time": None}}}, {}),
                 (200, {"underlying_id": 372387, "expiry": "2026-12-29", "last_price": 21810, "strikes": []}, {})])
    assert str(p.get_ltp("NSE", "10854")) == "25648.5"
    assert p.option_chain("372387")["last_price"] == 21810
    assert p.option_chain("372387")["last_price"] == 21810   # cached for a few seconds
    assert len(f.calls) == 2


def test_prices_paused_until_ids_are_sahi(fake):
    p, f = fake()
    p.ids_ready = False                                    # the master still holds the previous provider's tokens
    with pytest.raises(ProviderError, match="being updated"):
        p.quotes(["2885"])
    with pytest.raises(ProviderError):
        p.get_candles("NSE", "2885", "1d", datetime(2026, 1, 1), datetime(2026, 2, 1))
    assert f.calls == []


def test_slow_call_does_not_block_other_endpoints(fake):
    """A hanging candle request must not hold up a quote started meanwhile (per-endpoint spacing, network outside the lock)."""
    p, f = fake(delay=0.6)
    done: list[str] = []
    t = threading.Thread(target=lambda: (p.get_candles("NSE", "2885", "1d", datetime(2026, 1, 1), datetime(2026, 2, 1)), done.append("slow")))
    t.start()
    time.sleep(0.1)
    p.quotes(["2885"])
    done.append("quick")
    t.join()
    assert done == ["quick", "slow"]


def test_candles_endpoint_503_when_unconfigured(client, auth, monkeypatch):
    monkeypatch.setattr(sahi, "get_settings", lambda: SimpleNamespace(sahi_key_id="", sahi_secret="", sahi_totp_secret=""))
    with SessionLocal() as db:
        sync_nse_equities(db, ROWS)
    r = client.get("/api/market/candles", params={"symbol": "TCS", "timeframe": "1d"}, headers=auth)
    assert r.status_code == 503
    assert client.get("/api/market/candles", params={"symbol": "NOPE"}, headers=auth).status_code == 404
    assert client.get("/api/market/candles", params={"symbol": "TCS", "timeframe": "9x"}, headers=auth).status_code == 422
    assert client.get("/api/market/status", headers=auth).json()["state"] == "DISCONNECTED"


def test_timeframes_listed_and_custom():
    from app.market_data.provider import timeframe_spec
    assert timeframe_spec("5m") == ("5m", 20, 20, None)
    assert timeframe_spec("10m") == ("5m", 30, 30, "10min")                 # SAHI has no 10m: two 5m candles
    assert timeframe_spec("75m") == ("15m", 60, 60, "75min")
    assert timeframe_spec("7m")[0] == "1m" and timeframe_spec("7m")[3] == "7min"      # custom from 1m
    assert timeframe_spec("45m")[0] == "15m" and timeframe_spec("45m")[3] == "45min"
    assert timeframe_spec("120m")[0] == "1h"
    assert timeframe_spec("0m") is None and timeframe_spec("400m") is None and timeframe_spec("abc") is None


def test_75_minute_candles_start_at_the_open():
    rows = [[f"2026-12-03T{h:02d}:{m:02d}:00+05:30", 100, 101, 99, 100, 10]
            for h, m in [(9, 15), (9, 30), (9, 45), (10, 0), (10, 15), (10, 30), (10, 45)]]
    c = rows_to_candles(rows, "75min")
    assert len(c) == 2 and c[0].volume == 50                      # 09:15-10:29 then 10:30-
    assert c[0].time % 86400 == 9 * 3600 + 15 * 60 and c[1].time % 86400 == 10 * 3600 + 30 * 60


def test_daily_candles_include_the_running_day(fake):
    """SAHI's daily candles stop at the last finished session; today's candle is built from today's 15-minute candles."""
    from app.market_data.sahi import IST
    now = datetime.now(IST)
    day0 = now.replace(hour=9, minute=15, second=0, microsecond=0)
    yday = int((day0 - timedelta(days=1)).timestamp() * 1000)
    t0 = int(day0.timestamp() * 1000)
    daily = {"candles": [[yday, 200000, 201000, 199000, 200500, 1000]], "has_more": False}
    m15 = {"candles": [[t0, 210000, 212000, 209000, 211000, 50], [t0 + 900000, 211000, 215000, 208000, 213000, 70]],
           "has_more": False}
    p, f = fake([(200, daily, {}), (200, m15, {})])
    rows = p.get_candles("NSE", "10813", "1d", (now - timedelta(days=30)).replace(tzinfo=None), now.replace(tzinfo=None))
    assert len(rows) == 2 and f.calls[1][1]["size"] == ["15m"]
    assert rows[-1][1:] == [2100.0, 2150.0, 2080.0, 2130.0, 120]       # open first, high max, low min, close last, volume sum
    assert rows[-1][0].startswith(day0.strftime("%Y-%m-%d"))
    # a chart ending in the past never asks for intraday candles
    p2, f2 = fake([(200, daily, {})])
    assert len(p2.get_candles("NSE", "10813", "1d", datetime(2025, 1, 1), datetime(2025, 2, 1))) == 1 and len(f2.calls) == 1
