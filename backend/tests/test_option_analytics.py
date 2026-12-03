from datetime import date

from app.analytics import chain_analytics as ca
from app.api import option_analytics
from app.market_data import angel
from app.trading import pricing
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


def test_analytics_summary(client, auth, fno, monkeypatch):  # noqa: F811
    pricing._qcache.clear()
    feed = {"99926000": (26040.0, 0), "99926017": (15.36, 0), "50001": (26100.0, 0),
            "50002": (210.0, 9_000_000), "50003": (190.0, 7_000_000), "50004": (160.0, 12_000_000)}

    def fake(exchange_tokens):
        return [{"exchange": ex, "symbolToken": t, "ltp": feed[t][0], "close": feed[t][0] - 1, "netChange": 1, "percentChange": 4.6,
                 "tradeVolume": 1, "opnInterest": feed[t][1]} for ex, toks in exchange_tokens.items() for t in toks if t in feed]

    monkeypatch.setattr(angel.provider, "get_market_data", fake)
    d = client.get("/api/derivatives/NIFTY/analytics", params={"expiry": "2099-12-30"}, headers=auth).json()
    assert d["spot"]["ltp"] == 26040.0 and d["future"] == 26100.0 and d["vix"] == {"ltp": 15.36, "pct": 4.6}
    # ATM is measured from the future (26100), not the spot (26040), like the broker
    assert d["atm_strike"] == 26100.0 and d["oi_resistance"] == 26100.0 and d["oi_support"] == 26000.0
    assert d["total_call_oi"] == 21_000_000 and d["total_put_oi"] == 7_000_000 and d["pcr"] == 0.33
    assert d["strikes"] == 2          # (ATM IV is checked in test_atm_iv_round_trips_black_scholes)
    assert option_analytics.WINDOW == 5
    assert client.get("/api/derivatives/NIFTY/analytics", params={"expiry": date(2099, 1, 1).isoformat()}, headers=auth).status_code == 404
