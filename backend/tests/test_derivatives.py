from datetime import date
from decimal import Decimal

import pytest

from app.database.session import SessionLocal
from app.market_data import sahi
from app.market_data.instrument_master import sync_derivatives
from app.trading import pricing
from app.trading.charges import FUT_MARGIN_PCT, OPT_SELL_MARGIN_PCT, estimate_charges
from tests.sahi_fake import install_quotes, paise, quote_row
from tests.test_instruments import sahi_row
from tests.test_trading import acct, balance, order, positions, px  # noqa: F401  (shared fixtures)

D = Decimal


def _nfo(id, symbol, itype, und="NIFTY", expiry="30-12-2099", strike="-0.01", opt="", lot="75", tick="0.10"):
    return sahi_row(id, symbol, segment="NFO", instrument_type=itype, series="", underlying_symbol=und, expiry_date=expiry,
                    strike_price=strike, option_type=opt, lot_size=lot, tick_size=tick)


# SAHI scrip master rows (ids double as the tokens the tests look up)
ROWS = [
    _nfo(50001, "NIFTY30DEC99F", "FUTIDX"),
    _nfo(50002, "NIFTY30DEC99C26000", "OPTIDX", strike="26000.00", opt="CE", tick="0.05"),
    _nfo(50003, "NIFTY30DEC99P26000", "OPTIDX", strike="26000.00", opt="PE", tick="0.05"),
    _nfo(50004, "NIFTY30DEC99C26100", "OPTIDX", strike="26100.00", opt="CE", tick="0.05"),
    _nfo(50005, "RELIANCE30DEC99F", "FUTSTK", und="RELIANCE", lot="500", tick="0.05"),
    _nfo(50006, "NIFTY01JAN20F", "FUTIDX", expiry="01-01-2020"),
]
FUT, CE, PE = "NIFTY30DEC99FUT", "NIFTY30DEC9926000CE", "NIFTY30DEC9926000PE"     # our symbols (SAHI's are kept in trading_symbol)


@pytest.fixture()
def fno(acct):  # noqa: F811
    with SessionLocal() as db:
        sync_derivatives(db, ROWS, today=date(2026, 11, 26))
    return acct


def fo_order(client, auth, acct, symbol, **kw):  # noqa: F811
    body = {"symbol": symbol, "exchange": "NFO", "side": "BUY", "order_type": "MARKET", "product": "NRML",
            "quantity": 75, **kw}
    return client.post(f"/api/accounts/{acct}/orders", json=body, headers=auth)


def test_sync_parses_contracts_and_skips_expired(client, auth, fno):
    with SessionLocal() as db:
        from sqlalchemy import select
        from app.models.market import Instrument
        ce = db.scalar(select(Instrument).where(Instrument.symbol == CE))
        assert ce.strike == D("26000.00") and ce.option_type == "CE" and ce.underlying == "NIFTY"
        assert ce.expiry == date(2099, 12, 30) and ce.lot_size == 75 and ce.instrument_type == "OPT"
        assert db.scalar(select(Instrument).where(Instrument.symbol == "NIFTY01JAN20FUT")) is None
        assert (ce.token, ce.trading_symbol) == ("50002", "NIFTY30DEC99C26000")
        assert sync_derivatives(db, ROWS, today=date(2026, 11, 26)) == 5  # idempotent


def test_future_requires_whole_lots(client, auth, fno, px):  # noqa: F811
    px["price"] = D("26000")
    r = fo_order(client, auth, fno, FUT, quantity=50)
    assert r.status_code == 400 and "lot size" in r.json()["detail"]
    assert positions(client, auth, fno) == []


def test_future_blocks_margin_not_full_value_and_round_trip_is_exact(client, auth, fno, px):  # noqa: F811
    px["price"] = D("26000")
    r = fo_order(client, auth, fno, FUT)
    assert r.json()["status"] == "FILLED"
    notional = D("26000") * 75
    margin = notional * FUT_MARGIN_PCT
    ch = estimate_charges("NRML", "BUY", notional, "FUT")
    assert balance(client, auth, fno) == D("1000000") - margin - ch
    p = positions(client, auth, fno)[0]
    assert p["invested_amount"] == f"{margin:.2f}" and p["avg_price"] == "26000.00" and p["instrument_type"] == "FUT"
    px["price"] = D("26100")
    assert positions(client, auth, fno)[0]["unrealized_pnl"] == "7500.00"  # 100 pts x 75
    t = client.post(f"/api/accounts/{fno}/positions/{p['id']}/exit", json={}, headers=auth).json()["trade"]
    assert t["gross_pnl"] == "7500.00"
    assert balance(client, auth, fno) == D("1000000") + D(t["net_pnl"])


def test_short_future_profits_when_price_falls(client, auth, fno, px):  # noqa: F811
    px["price"] = D("26000")
    fo_order(client, auth, fno, FUT, side="SELL")
    px["price"] = D("25900")
    pid = positions(client, auth, fno)[0]["id"]
    t = client.post(f"/api/accounts/{fno}/positions/{pid}/exit", json={}, headers=auth).json()["trade"]
    assert t["gross_pnl"] == "7500.00" and balance(client, auth, fno) == D("1000000") + D(t["net_pnl"])


def test_long_option_costs_full_premium(client, auth, fno, px):  # noqa: F811
    px["price"] = D("120")
    fo_order(client, auth, fno, CE)
    prem = D("120") * 75
    ch = estimate_charges("NRML", "BUY", prem, "OPT")
    assert balance(client, auth, fno) == D("1000000") - prem - ch
    px["price"] = D("0.05")  # can lose at most the premium
    pid = positions(client, auth, fno)[0]["id"]
    t = client.post(f"/api/accounts/{fno}/positions/{pid}/exit", json={}, headers=auth).json()["trade"]
    assert D(t["gross_pnl"]) == (D("0.05") - D("120")) * 75


def test_writing_option_blocks_margin_on_strike_value(client, auth, fno, px):  # noqa: F811
    px["price"] = D("100")
    r = fo_order(client, auth, fno, PE, side="SELL")
    assert r.json()["status"] == "FILLED"
    margin = D("26000") * 75 * OPT_SELL_MARGIN_PCT
    ch = estimate_charges("NRML", "SELL", D("100") * 75, "OPT")
    assert balance(client, auth, fno) == D("1000000") - margin - ch
    px["price"] = D("80")  # premium decays: writer profits
    pid = positions(client, auth, fno)[0]["id"]
    t = client.post(f"/api/accounts/{fno}/positions/{pid}/exit", json={}, headers=auth).json()["trade"]
    assert t["gross_pnl"] == "1500.00" and balance(client, auth, fno) == D("1000000") + D(t["net_pnl"])


def test_product_rules(client, auth, fno, px):  # noqa: F811
    px["price"] = D("1000")
    assert order(client, auth, fno, product="SWING", side="SELL").status_code == 400  # no short in swing (flat)
    assert order(client, auth, fno, product="SWING").json()["status"] == "FILLED"
    exit_ = order(client, auth, fno, product="SWING", side="SELL").json()             # holding a long: a SELL is an exit order
    assert exit_["status"] == "FILLED" and exit_["reduce_only"] is True
    assert order(client, auth, fno, product="SWING", side="SELL").status_code == 400  # flat again: no short
    assert order(client, auth, fno, product="NRML").status_code == 400  # NRML is F&O only
    assert fo_order(client, auth, fno, FUT, product="DELIVERY").status_code == 400


def test_expired_contract_rejected(client, auth, fno, px):  # noqa: F811
    with SessionLocal() as db:
        from sqlalchemy import select
        from app.models.market import Instrument
        i = db.scalar(select(Instrument).where(Instrument.symbol == FUT))
        i.expiry = date(2020, 1, 1)
        db.commit()
    px["price"] = D("26000")
    r = fo_order(client, auth, fno, FUT)
    assert r.status_code == 400 and "expired" in r.json()["detail"]


def test_preview_suggests_whole_lots_and_warns_about_margin(client, auth, fno, px):  # noqa: F811
    px["price"] = D("26000")
    r = client.post(f"/api/accounts/{fno}/orders/preview", headers=auth, json={
        "symbol": FUT, "exchange": "NFO", "side": "BUY", "product": "NRML", "stop_loss": "25800"}).json()
    # budget 10,000 / (200 x 75 per lot = 15,000) -> 0 lots
    assert r["lot_size"] == 75 and r["suggested_quantity"] == 0
    assert any("margin" in w.lower() for w in r["warnings"])
    r2 = client.post(f"/api/accounts/{fno}/orders/preview", headers=auth, json={
        "symbol": FUT, "exchange": "NFO", "side": "BUY", "product": "NRML", "stop_loss": "25990", "quantity": 75}).json()
    assert r2["required_funds"] is not None and r2["errors"] == []
    r3 = client.post(f"/api/accounts/{fno}/orders/preview", headers=auth, json={
        "symbol": FUT, "exchange": "NFO", "side": "BUY", "product": "NRML", "quantity": 30}).json()
    assert any("lot size" in e for e in r3["errors"])


def _leg(iid, ltp, oi=0, prev_oi=0, iv=None):
    return {"instrument_id": iid, "last_trade_price": paise(ltp), "prev_close_price": paise(ltp - 10), "volume_today": 7,
            "open_interest": oi, "prev_open_interest": prev_oi, "implied_volatility": iv, "greeks": None}


def test_derivative_expiries_and_chain(client, auth, fno, monkeypatch):  # noqa: F811
    pricing._qcache.clear()
    install_quotes(monkeypatch, {"10854": quote_row(26040, 26030), "50001": quote_row(26050, 26040),
                                 "50002": quote_row(210, 200), "50003": quote_row(190, 180), "50004": quote_row(160, 150)})
    e = client.get("/api/derivatives/NIFTY/expiries", headers=auth).json()
    assert e["is_index"] and e["lot_size"] == 75 and e["chart_symbol"] == "NIFTY50" and e["spot"] == "26040"
    assert (e["spot_exchange"], e["spot_token"]) == ("NSE", "10854")      # the chain's spot line follows this feed key live
    assert e["spot_prev_close"] == "26030"                                 # and shows its day change against this
    assert e["futures"][0]["symbol"] == FUT and e["futures"][0]["ltp"] == "26050"
    assert e["option_expiries"] == ["2099-12-30"]
    # the chain comes from SAHI's option chain (one call: price, OI, previous OI and IV of every leg)
    asked = []

    def chain(uid, expiry=None):
        asked.append((uid, expiry))
        return {"underlying_id": 10854, "last_price": paise(26040), "strikes": [
            {"strike": paise(26000), "ce": _leg(50002, 211, oi=1170, prev_oi=1000, iv=13.456), "pe": _leg(50003, 191, oi=500)},
            {"strike": paise(26100), "ce": _leg(50004, 161), "pe": None}]}

    monkeypatch.setattr(sahi.provider, "option_chain", chain)
    c = client.get("/api/derivatives/NIFTY/chain", params={"expiry": "2099-12-30"}, headers=auth).json()
    assert asked == [("10854", date(2099, 12, 30))]                     # NIFTY's chain is asked by the index's SAHI id
    assert c["atm_strike"] == "26000.00" and [r["strike"] for r in c["rows"]] == ["26000.00", "26100.00"]
    ce = c["rows"][0]["ce"]
    assert ce["symbol"] == CE and ce["ltp"] == "211" and ce["oi"] == 1170 and ce["oi_pct"] == 17.0 and ce["iv"] == 13.46
    assert c["rows"][0]["pe"]["ltp"] == "191" and c["rows"][0]["pe"]["oi_pct"] is None   # no previous OI: no change
    assert c["rows"][1]["pe"] is None  # that strike has no PE in the data

    def down(uid, expiry=None):
        raise sahi.ProviderError("Request failed: timed out")

    monkeypatch.setattr(sahi.provider, "option_chain", down)              # chain unavailable: per-contract quotes instead
    c = client.get("/api/derivatives/NIFTY/chain", params={"expiry": "2099-12-30"}, headers=auth).json()
    assert c["rows"][0]["pe"]["ltp"] == "190" and c["rows"][0]["ce"]["iv"] is None
    assert client.get("/api/derivatives/NOSUCH/expiries", headers=auth).status_code == 404
    assert client.get("/api/derivatives/RELIANCE/expiries", headers=auth).json()["futures"][0]["lot_size"] == 500


def test_full_chain_lists_every_strike_sahi_lists(client, auth, fno, monkeypatch):  # noqa: F811
    # 80 NIFTY strikes, 24000..27950 every 50 (26000 / 26100 come from ROWS); SAHI's chain lists only 25000..27000
    extra = [_nfo(60000 + k // 50, f"NIFTY30DEC99C{k}", "OPTIDX", strike=f"{k}.00", opt="CE", tick="0.05")
             for k in range(24000, 28000, 50) if k not in (26000, 26100)]
    with SessionLocal() as db:
        sync_derivatives(db, ROWS + extra, today=date(2026, 11, 26))
    tok = {k: (50002 if k == 26000 else 50004 if k == 26100 else 60000 + k // 50) for k in range(24000, 28000, 50)}
    pricing._qcache.clear()
    install_quotes(monkeypatch, {"10854": quote_row(26040, 26030), "50001": quote_row(26050, 26040)})
    monkeypatch.setattr(sahi.provider, "option_chain", lambda uid, expiry=None: {"strikes": [
        {"strike": paise(k), "ce": _leg(tok[k], 100), "pe": None} for k in range(25000, 27050, 50)]})
    url, q = "/api/derivatives/NIFTY/chain", {"expiry": "2099-12-30"}

    full = client.get(url, params=q, headers=auth).json()
    strikes = [float(r["strike"]) for r in full["rows"]]
    assert full["atm_strike"] == "26050.00" and strikes == [float(k) for k in range(25000, 27050, 50)]   # 41, as SAHI lists them
    assert all(r["ce"]["ltp"] == "100" for r in full["rows"])

    scalper = client.get(url, params={**q, "window": 3}, headers=auth).json()                             # ATM +/- 3
    assert [float(r["strike"]) for r in scalper["rows"]] == [25900.0, 25950.0, 26000.0, 26050.0, 26100.0, 26150.0, 26200.0]

    def down(uid, expiry=None):
        raise sahi.ProviderError("Request failed: timed out")

    monkeypatch.setattr(sahi.provider, "option_chain", down)        # chain down: ATM +/- 15 from per-contract quotes
    near = client.get(url, params=q, headers=auth).json()["rows"]
    assert len(near) == 31 and float(near[0]["strike"]) == 25300.0 and float(near[-1]["strike"]) == 26800.0


def test_chart_button_targets_the_stock_or_the_fno_underlying(client, auth, fno, px):  # noqa: F811
    px["price"] = D("26000")
    fo_order(client, auth, fno, FUT)
    order(client, auth, fno, quantity=1)  # RELIANCE equity
    orders = {o["symbol"]: o for o in client.get(f"/api/accounts/{fno}/orders", headers=auth).json()}
    assert (orders[FUT]["chart_symbol"], orders[FUT]["chart_exchange"]) == ("NIFTY", "NSE")
    assert (orders["RELIANCE"]["chart_symbol"], orders["RELIANCE"]["chart_exchange"]) == ("RELIANCE", "NSE")
    pos = {p["symbol"]: p for p in positions(client, auth, fno)}
    assert pos[FUT]["chart_symbol"] == "NIFTY" and pos["RELIANCE"]["chart_symbol"] == "RELIANCE"
    t = client.post(f"/api/accounts/{fno}/positions/{pos[FUT]['id']}/exit", json={}, headers=auth).json()["trade"]
    assert t["chart_symbol"] == "NIFTY"


def test_search_offers_index_underlyings_but_not_contracts(client, auth, fno):
    r = client.get("/api/instruments/search", params={"q": "nifty"}, headers=auth).json()
    assert r and r[0]["instrument_type"] == "IDX" and r[0]["symbol"] == "NIFTY"
    assert all(x["instrument_type"] in ("IDX", "EQ") for x in r)


def test_futures_carry_open_interest_and_day_change(client, auth, fno, monkeypatch):  # noqa: F811
    """The futures sheet shows OI and the day's change, from SAHI's quote (open_interest, prev_close_price in paise)."""
    pricing._qcache.clear()
    install_quotes(monkeypatch, {"50001": quote_row(26050, 26000, volume=10, oi=31912400), "10854": quote_row(26040)})
    f = client.get("/api/derivatives/NIFTY/expiries", headers=auth).json()["futures"][0]
    assert f["oi"] == 31912400 and f["change"] == "50" and f["prev_close"] == "26000" and f["expiry"] == "2099-12-30"
