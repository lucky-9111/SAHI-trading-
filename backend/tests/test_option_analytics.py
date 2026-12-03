from datetime import date

from app.analytics import chain_analytics as ca
from app.api import option_analytics
from app.market_data import sahi
from app.trading import pricing
from tests.sahi_fake import install_quotes, paise, quote_row
from tests.test_derivatives import fno  # noqa: F401
from tests.test_trading import acct  # noqa: F401


def test_max_pain_is_the_cheapest_expiry_for_writers():
    # heavy put OI below 100 and call OI above 100: expiring at 100 pays buyers the least
    rows = [(90, 0, 500), (95, 100, 300), (100, 200, 200), (105, 300, 100), (110, 500, 0)]
    assert ca.max_pain(rows) == 100
    assert ca.max_pain([]) is None


def test_atm_iv_round_trips_black_scholes():
    from app.analytics import options_math as om
    t = 26 / 365
    c = om.price(218, 217.5, t, ca.RATE, 0, 0.28, True)
    p = om.price(218, 217.5, t, ca.RATE, 0, 0.28, False)
    assert abs(ca.atm_iv(218, 217.5, c, p, t) - 28.0) < 0.05


def test_series_pcr_and_changes():
    calls = [ca.Series([(0, 100), (300, 120), (600, 150)])]
    puts = [ca.Series([(0, 80), (300, 90), (600, 90)])]
    assert ca.pcr_series(calls, puts, [0, 600]) == [(0, 0.8), (600, 0.6)]
    assert ca.oi_change(calls[0], 5) == 30 and ca.oi_change(calls[0], 10) == 50
    assert ca.day_change(calls[0], 301) == 30             # previous session closed at 120
    assert ca.ist_epoch("2026-12-03T09:15:00+05:30") % 86400 == 9 * 3600 + 15 * 60


def _leg(iid, ltp, oi, iv=None):
    return {"instrument_id": iid, "last_trade_price": paise(ltp), "prev_close_price": paise(ltp - 1), "volume_today": 1,
            "open_interest": oi, "prev_open_interest": 0, "implied_volatility": iv}


def test_analytics_summary(client, auth, fno, monkeypatch):  # noqa: F811
    pricing._qcache.clear()
    install_quotes(monkeypatch, {"10854": quote_row(26040, 26039), "10485": quote_row(15.36, 14.69), "50001": quote_row(26100, 26099)})
    monkeypatch.setattr(sahi.provider, "option_chain", lambda uid, expiry=None: {"strikes": [
        {"strike": paise(26000), "ce": _leg(50002, 210, 9_000_000, 13.0), "pe": _leg(50003, 190, 7_000_000, 14.0)},
        {"strike": paise(26100), "ce": _leg(50004, 160, 12_000_000, 12.5), "pe": None}]})
    d = client.get("/api/derivatives/NIFTY/analytics", params={"expiry": "2099-12-30"}, headers=auth).json()
    assert d["spot"]["ltp"] == 26040.0 and d["future"] == 26100.0 and d["vix"] == {"ltp": 15.36, "pct": 4.56}
    # ATM is measured from the future (26100), not the spot (26040), like the broker
    assert d["atm_strike"] == 26100.0 and d["oi_resistance"] == 26100.0 and d["oi_support"] == 26000.0
    assert d["total_call_oi"] == 21_000_000 and d["total_put_oi"] == 7_000_000 and d["pcr"] == 0.33
    assert d["atm_iv"] == 12.5                                   # the broker's IV of the ATM leg (26100 has only a call)
    assert d["strikes"] == 2
    assert option_analytics.WINDOW == 5
    assert client.get("/api/derivatives/NIFTY/analytics", params={"expiry": date(2099, 1, 1).isoformat()}, headers=auth).status_code == 404


def test_analytics_history_from_candles_and_oi(client, auth, fno, monkeypatch):  # noqa: F811
    """PCR and OI change through time come from the 5-minute candles' OI column (one SAHI candle call per contract)."""
    pricing._qcache.clear()
    option_analytics._hist_cache.clear()
    install_quotes(monkeypatch, {"10854": quote_row(26040), "50001": quote_row(25990)})     # future 25990 -> ATM 26000
    times = [f"2026-11-27T{h:02d}:{m:02d}:00+05:30" for h, m in ((14, 55), (15, 0), (15, 5))]
    closes = {"10854": [26000, 26020, 26040], "50002": [200, 205, 210], "50003": [190, 185, 180]}
    asked = []

    def candles(ex, tok, size, start, end):
        asked.append((str(tok), size))
        return [[t, c, c, c, c, 1] for t, c in zip(times, closes.get(str(tok), [100, 100, 100]))]

    def oi_history(ex, tok, size, start, end):
        asked.append((str(tok), size))
        oi = {"50002": [100, 110, 120], "50003": [50, 55, 60]}.get(str(tok), [10, 10, 10])
        return [{"time": t, "oi": o} for t, o in zip(times, oi)]

    monkeypatch.setattr(sahi.provider, "get_candles", candles)
    monkeypatch.setattr(sahi.provider, "get_oi_history", oi_history)
    h = client.get("/api/derivatives/NIFTY/analytics/history", params={"expiry": "2099-12-30"}, headers=auth).json()
    assert {size for _, size in asked} == {"5m"} and asked[0][0] == "10854"
    assert [p["v"] for p in h["price"]] == [26000, 26020, 26040]
    assert [p["v"] for p in h["straddle"]] == [390.0, 390.0, 390.0]           # ATM 26000: CE + PE
    assert h["oi_change"]["5"]["rows"][0] == {"strike": 26000.0, "call": 10.0, "put": 5.0}
    assert h["day_change"][0]["call"] is None                                 # no point before today's session in the fake data
