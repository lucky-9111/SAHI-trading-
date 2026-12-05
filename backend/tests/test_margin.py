"""Hedged (portfolio) F&O margin from NSE's SPAN file: the client's 12 scenarios, the basket API and the engine's cash.

The SPAN data is a real slice of NSE Clearing's file nsccl.20261204.i1 (NIFTY 08 Dec / 15 Dec options, 29 Dec future), so the numbers
are the exchange's, not invented: SAHI showed Rs 2,25,439 for the first basket below and the file gives Rs 2,25,160.65."""
import json
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.database.session import SessionLocal
from app.market_data.instrument_master import sync_derivatives
from app.models.market import Instrument
from app.trading import margin, market_status, pricing, span
from tests.test_instruments import sahi_row
from tests.test_trading import acct, balance, positions  # noqa: F401  (shared fixtures)

D = Decimal
TODAY = date(2026, 12, 4)
LOT = 65
SPOT = 25648.5
DATA = json.loads((Path(__file__).parent / "data" / "span_nifty_20261204_i1.json").read_text())
# NSE's prices of these contracts in that file (rupees)
LTP = {(pe, o, int(k)): p for pe, o, k, p, *_ in DATA["opts"]}


def _underlying() -> span.Underlying:
    u = span.Underlying("NIFTY", DATA["spot"], DATA["price_scan"], DATA["som_rate"], DATA["spreads"])
    for pe, o, k, p, d, *ra in DATA["opts"]:
        u.opts[(pe, o, round(float(k), 2))] = (p, d, ra)
    for pe, r in DATA["futs"].items():
        u.futs[pe] = (r[0], r[1], r[2:18])
    return u


@pytest.fixture()
def nifty_span():
    span.store.install({"NIFTY": _underlying()}, TODAY)
    yield
    span.store.clear()


_ids = iter(range(1, 10_000))


def opt(k, t, exp=date(2026, 12, 8)) -> Instrument:
    return Instrument(id=next(_ids), exchange="NFO", symbol=f"NIFTY{exp:%d%b%y}{k}{t}".upper(), trading_symbol="x", token=str(k),
                      instrument_type="OPT", underlying="NIFTY", expiry=exp, strike=D(k), option_type=t, lot_size=LOT)


def leg(k, t, side, lots=1, exp=date(2026, 12, 8)) -> margin.Leg:
    return margin.Leg(opt(k, t, exp), side, lots * LOT, D(str(LTP[(f"{exp:%Y%m%d}", t[0], k)])))


def req(legs):
    total, groups = margin.requirement(legs, TODAY, {"NIFTY": SPOT})
    return total, groups[0]


def alone(legs):
    return sum((req([x])[0] for x in legs), D(0))


EXPOSURE_1_LOT = D("33343.05")       # 2% x 25648.5 x 65, on every sold index option


# ---------------------------------------------------------------------------------------------------------------- the 12 scenarios
def test_matches_sahi_basket(nifty_span):
    legs = [leg(25700, "CE", "SELL"), leg(25700, "PE", "SELL"), leg(26000, "PE", "BUY"), leg(25500, "PE", "BUY")]
    total, g = req(legs)
    assert g.source == "NSE_SPAN"
    assert (g.span, g.exposure, total) == (D("158474.55"), 2 * EXPOSURE_1_LOT, D("225160.65"))
    assert abs(total - D("225439")) / D("225439") < D("0.002")                      # SAHI's own figure
    assert alone(legs) - total > D("150000")                                        # hedge benefit
    assert [h["status"] for h in margin.hedges(legs)] == ["UNHEDGED", "HEDGED", "HEDGE", "BUY"]


def test_1_single_buy_needs_its_premium_only(nifty_span):
    b = leg(25650, "CE", "BUY")
    total, g = req([b])
    assert g.exposure == 0 and total >= q(b.price * b.qty) and total < q(b.price * b.qty) * D("1.01")
    assert margin.hedges([b])[0]["status"] == "BUY"


def test_2_single_sell_is_span_plus_exposure(nifty_span):
    total, g = req([leg(25700, "CE", "SELL")])
    assert g.exposure == EXPOSURE_1_LOT and total == g.span + g.exposure and total > D("150000")


def test_3_hedged_buy_and_sell(nifty_span):
    legs = [leg(25700, "PE", "SELL"), leg(25500, "PE", "BUY")]           # bull put spread
    total, g = req(legs)
    assert total < alone(legs) / 4 and g.span < D("8000")                # max loss of a 200-point spread, not a naked put
    assert [h["status"] for h in margin.hedges(legs)] == ["HEDGED", "HEDGE"]


def test_4_same_strike(nifty_span):
    straddle = [leg(25700, "CE", "SELL"), leg(25700, "PE", "SELL")]
    total, g = req(straddle)
    assert total < alone(straddle)                                        # the market cannot go both ways: SPAN offsets
    same = [leg(25700, "CE", "SELL"), leg(25700, "CE", "BUY")]
    same[1] = margin.Leg(same[0].inst, "BUY", LOT, same[1].price)         # the same contract bought and sold nets out
    assert req(same)[0] == 0


def test_5_different_strikes(nifty_span):
    near = req([leg(25700, "CE", "SELL"), leg(26000, "CE", "BUY")])[0]
    far = req([leg(25700, "CE", "SELL"), leg(26300, "CE", "BUY")])[0]
    naked = req([leg(25700, "CE", "SELL")])[0]
    assert near < far < naked                                              # a wider spread risks more


def test_6_ce_pe_combinations(nifty_span):
    strangle = [leg(26000, "CE", "SELL"), leg(25400, "PE", "SELL")]
    s_total, _ = req(strangle)
    assert s_total < alone(strangle)
    reversal = [leg(25700, "CE", "SELL"), leg(25700, "PE", "BUY")]      # a bought put does not hedge a sold call
    assert [h["status"] for h in margin.hedges(reversal)] == ["UNHEDGED", "BUY"]


def test_7_different_expiries(nifty_span):
    cal = [leg(25700, "CE", "SELL"), leg(25700, "CE", "BUY", exp=date(2026, 12, 15))]
    total, g = req(cal)
    assert g.spread_charge > 0                                             # NSE's calendar spread charge (Rs 457 per delta)
    assert total < alone(cal) and margin.hedges(cal)[0]["status"] == "HEDGED"


def test_8_partial_hedge(nifty_span):
    legs = [leg(25700, "CE", "SELL", lots=2), leg(26000, "CE", "BUY")]
    total, _ = req(legs)
    full = req([leg(25700, "CE", "SELL"), leg(26000, "CE", "BUY")])[0]
    naked = req([leg(25700, "CE", "SELL")])[0]
    assert total == pytest.approx(full + naked, rel=D("0.02"))            # hedged lot + unhedged lot keeps its margin
    assert margin.hedges(legs)[0] == {"status": "PARTIAL", "covered_qty": LOT}


def test_9_multiple_hedges(nifty_span):
    condor = [leg(26000, "CE", "SELL"), leg(26300, "CE", "BUY"), leg(25400, "PE", "SELL"), leg(25100, "PE", "BUY")]
    total, g = req(condor)
    assert g.span < D("15000") and total == g.span + g.exposure and total < alone(condor) / 3
    assert [h["status"] for h in margin.hedges(condor)] == ["HEDGED", "HEDGE", "HEDGED", "HEDGE"]


def test_10_removing_a_leg_recalculates(nifty_span):
    spread = [leg(25700, "PE", "SELL"), leg(25500, "PE", "BUY")]
    assert req(spread[:1])[0] > req(spread)[0] * 4


def test_unavailable_span_falls_back_to_conservative_rule():
    total, g = req([leg(25700, "PE", "SELL"), leg(25500, "PE", "BUY")])
    assert g.source == "FALLBACK" and "not loaded" in g.note
    assert total > D("150000")                                              # never less than the exchange's: no hedge benefit


def q(x):
    return Decimal(x).quantize(D("0.01"))


# ---------------------------------------------------------------------------------------------------------------- basket API + engine
def _row(id, sym, expiry, strike, t):
    return sahi_row(id, sym, segment="NFO", instrument_type="OPTIDX", series="", underlying_symbol="NIFTY", expiry_date=expiry,
                    strike_price=f"{strike}.00", option_type=t, lot_size=str(LOT), tick_size="0.05")


CONTRACTS = [(25700, "CE"), (25700, "PE"), (26000, "PE"), (25500, "PE"), (26000, "CE")]


@pytest.fixture()
def chain(acct, nifty_span, monkeypatch):  # noqa: F811
    """NIFTY 08 Dec contracts, priced at NSE's SPAN prices; the market clock on 04 Dec 2026, 10:00 IST."""
    rows = [_row(70000 + n, f"NIFTY08DEC26{t[0]}{k}", "08-12-2026", k, t) for n, (k, t) in enumerate(CONTRACTS)]
    with SessionLocal() as db:
        sync_derivatives(db, rows, today=date(2026, 12, 1))
    market_status.set_clock(datetime(2026, 12, 4, 10, 0, tzinfo=pricing.IST))
    state = {"prices": {f"NIFTY08DEC26{k}{t}": D(str(LTP[("20261208", t[0], k)])) for k, t in CONTRACTS}, "fail": False}

    def price_of(inst):
        if state["fail"]:
            raise pricing.PriceUnavailable("feed down")
        return state["prices"][inst.symbol]

    monkeypatch.setattr(pricing, "get_price", lambda inst, max_age=3.0: pricing.PriceQuote(price_of(inst), datetime.now(), True))
    monkeypatch.setattr(pricing, "execution_quote", lambda inst, at=None: pricing.ExecQuote(price_of(inst), market_status.now(), "test"))

    def quotes(db, und, exp, contracts, fallback=None, greeks_out=None):
        if state["fail"]:
            return {}, {}
        if greeks_out is not None:          # SAHI's per-unit Greeks from the chain
            for c in contracts:
                greeks_out[(c.exchange, c.token)] = GREEKS.get(c.symbol[-7:], GREEKS["default"])
        return {(c.exchange, c.token): SimpleNamespace(ltp=state["prices"][c.symbol]) for c in contracts}, \
            {(c.exchange, c.token): 13.2 for c in contracts}

    import app.api.basket as basket
    import app.api.derivatives as deriv
    monkeypatch.setattr(deriv, "option_quotes", quotes)
    monkeypatch.setattr(basket, "_spot", lambda db, code: SPOT)          # the spot NSE's file was made at
    monkeypatch.setattr(margin, "live_spot", lambda db, code: SPOT)
    return state


GREEKS = {"25700CE": {"delta": 0.52, "gamma": 0.0011, "theta": -16.5, "vega": 10.2},
          "25700PE": {"delta": -0.48, "gamma": 0.0011, "theta": -16.5, "vega": 10.2},
          "default": {"delta": -0.3, "gamma": 0.0009, "theta": -14.0, "vega": 9.0}}

SAHI_BASKET = [{"symbol": "NIFTY08DEC2625700CE", "side": "SELL", "quantity": LOT},
               {"symbol": "NIFTY08DEC2625700PE", "side": "SELL", "quantity": LOT},
               {"symbol": "NIFTY08DEC2626000PE", "side": "BUY", "quantity": LOT},
               {"symbol": "NIFTY08DEC2625500PE", "side": "BUY", "quantity": LOT}]


def bm(client, auth, acct, legs, **kw):  # noqa: F811
    return client.post(f"/api/accounts/{acct}/basket/margin", json={"legs": legs, **kw}, headers=auth)


def test_basket_margin_endpoint(client, auth, acct, chain):  # noqa: F811
    r = bm(client, auth, acct, SAHI_BASKET)
    assert r.status_code == 200, r.text
    m = r.json()
    assert (m["status"], m["source"], m["required_margin"]) == ("OK", "NSE_SPAN", "225160.65")
    assert D(m["hedge_benefit"]) == D(m["margin_without_hedge"]) - D(m["required_margin"]) > 0
    assert [x["hedge"] for x in m["legs"]] == ["UNHEDGED", "HEDGED", "HEDGE", "BUY"]
    assert all(D(x["individual_margin"]) > 0 and D(x["charges"]) > 0 for x in m["legs"])
    assert D(m["charges"]) == sum(D(x["charges"]) for x in m["legs"])
    assert m["sufficient"] and m["shortfall"] == "0" and m["available_balance"] == "1000000.00"
    assert m["payoff"]["max_profit"] is not None and m["payoff"]["max_loss"] is None     # naked call: unlimited loss
    assert 0 < m["payoff"]["pop"] < 100 and len(m["payoff"]["curve"]) >= 41
    # the position's Greeks: SAHI's per-unit Greeks x signed quantity (sell CE, sell PE, buy PE, buy PE)
    g = m["greeks"]
    assert g["delta"] == round((-0.52 + 0.48 - 0.3 - 0.3) * LOT, 2) and g["theta"] == round((16.5 + 16.5 - 14 - 14) * LOT, 2)
    assert g["vega"] == round((-10.2 - 10.2 + 9 + 9) * LOT, 2) and g["legs_without_iv"] == 0


def test_basket_validation(client, auth, acct, chain):  # noqa: F811
    assert bm(client, auth, acct, []).status_code == 422
    assert bm(client, auth, acct, [{**SAHI_BASKET[0], "quantity": 50}]).status_code == 422          # not a whole lot
    assert bm(client, auth, acct, [{**SAHI_BASKET[0], "symbol": "NOPE"}]).status_code == 404


def test_11_insufficient_balance_shows_shortfall_and_blocks_orders(client, auth, acct, chain):  # noqa: F811
    legs = [{**SAHI_BASKET[0], "quantity": LOT * 6}, {**SAHI_BASKET[1], "quantity": LOT * 6}]          # 6-lot short straddle
    m = bm(client, auth, acct, legs).json()
    assert not m["sufficient"]
    assert D(m["shortfall"]) == D(m["margin_to_block"]) + D(m["charges"]) - D("1000000") > 0
    r = client.post(f"/api/accounts/{acct}/basket/orders", json={"legs": legs}, headers=auth)
    assert r.status_code == 400 and f"Add ₹{m['shortfall']}" in r.json()["detail"]
    assert positions(client, auth, acct) == []


def test_12_market_data_unavailable(client, auth, acct, chain):  # noqa: F811
    chain["fail"] = True
    span.store.clear()
    m = bm(client, auth, acct, SAHI_BASKET).json()
    assert m["status"] == "UNAVAILABLE" and "No price" in m["error"]
    r = client.post(f"/api/accounts/{acct}/basket/orders", json={"legs": SAHI_BASKET}, headers=auth)
    assert r.status_code == 503 and positions(client, auth, acct) == []


def test_12_span_unavailable_is_labelled_estimate(client, auth, acct, chain):  # noqa: F811
    span.store.clear()
    m = bm(client, auth, acct, SAHI_BASKET).json()
    assert (m["status"], m["source"]) == ("ESTIMATE", "FALLBACK") and m["hedge_benefit"] == "0"
    assert any("conservative estimate" in n for n in m["notes"])


def test_12_market_closed_rejects_and_stops(client, auth, acct, chain):  # noqa: F811
    market_status.set_clock(datetime(2026, 12, 5, 10, 0, tzinfo=pricing.IST))            # Saturday
    r = client.post(f"/api/accounts/{acct}/basket/orders", json={"legs": SAHI_BASKET}, headers=auth)
    assert r.status_code == 201
    out = r.json()
    assert out["stopped"] is not None and len(out["orders"]) == 1 and out["orders"][0]["status"] == "REJECTED"
    assert len(out["not_sent"]) == 3 and positions(client, auth, acct) == []


def test_engine_blocks_portfolio_margin_and_rebalances_on_exit(client, auth, acct, chain):  # noqa: F811
    m = bm(client, auth, acct, SAHI_BASKET).json()
    r = client.post(f"/api/accounts/{acct}/basket/orders", json={"legs": SAHI_BASKET, "basket_id": "b1"}, headers=auth)
    assert r.status_code == 201, r.text
    out = r.json()
    assert out["stopped"] is None and [o["side"] for o in out["orders"]] == ["BUY", "BUY", "SELL", "SELL"]   # hedges first
    assert all(o["status"] == "FILLED" for o in out["orders"])
    pos = positions(client, auth, acct)
    blocked = sum(D(p["invested_amount"]) for p in pos)
    assert blocked == D(m["required_margin"])                                   # the preview is exactly what was blocked
    assert balance(client, auth, acct) == D("1000000") - blocked - D(m["charges"])

    # buying back the naked call leaves a fully hedged put side: the extra margin is released on that exit
    call = next(p for p in pos if p["symbol"] == "NIFTY08DEC2625700CE")
    client.post(f"/api/accounts/{acct}/positions/{call['id']}/exit", json={}, headers=auth)
    left = positions(client, auth, acct)
    legs = [margin.Leg(opt(int(p["symbol"][-7:-2]), p["symbol"][-2:]), p["side"], p["quantity"], D(p["avg_price"])) for p in left]
    assert sum(D(p["invested_amount"]) for p in left) == req(legs)[0] < blocked / 2

    # selling both bought puts leaves the sold put naked: more margin is blocked on those exits
    before = sum(D(p["invested_amount"]) for p in left)
    for sym in ("NIFTY08DEC2626000PE", "NIFTY08DEC2625500PE"):
        hedge = next(p for p in positions(client, auth, acct) if p["symbol"] == sym)
        client.post(f"/api/accounts/{acct}/positions/{hedge['id']}/exit", json={}, headers=auth)
    left = positions(client, auth, acct)
    assert [p["symbol"] for p in left] == ["NIFTY08DEC2625700PE"]
    legs = [margin.Leg(opt(int(p["symbol"][-7:-2]), p["symbol"][-2:]), p["side"], p["quantity"], D(p["avg_price"])) for p in left]
    assert sum(D(p["invested_amount"]) for p in left) == req(legs)[0] > before

    # closing everything at the entry prices returns all the money except the charges
    for p in left:
        client.post(f"/api/accounts/{acct}/positions/{p['id']}/exit", json={}, headers=auth)
    assert positions(client, auth, acct) == []
    trades = client.get(f"/api/accounts/{acct}/trades", headers=auth).json()
    charges = sum(D(t["charges"]) for t in trades)
    assert balance(client, auth, acct) == D("1000000") - charges


def test_order_preview_uses_portfolio_margin(client, auth, acct, chain):  # noqa: F811
    body = {"symbol": "NIFTY08DEC2625700CE", "exchange": "NFO", "side": "SELL", "order_type": "MARKET", "product": "NRML",
            "quantity": LOT}
    p = client.post(f"/api/accounts/{acct}/orders/preview", json=body, headers=auth).json()
    total, g = req([leg(25700, "CE", "SELL")])
    assert p["margin_source"] == "NSE_SPAN" and D(p["required_funds"]) == total + D(p["entry_charges"])
    assert not any("approximate" in w or "conservative" in w for w in p["warnings"])


# ---------------------------------------------------------------------------------------------------------------- legacy blocked margin
PUT_SPREAD = [{"symbol": "NIFTY08DEC2625700PE", "side": "SELL", "quantity": LOT * 3},
              {"symbol": "NIFTY08DEC2625500PE", "side": "BUY", "quantity": LOT * 3}]
LONG_CALL = [{"symbol": "NIFTY08DEC2626000CE", "side": "BUY", "quantity": LOT}]


def _legacy_positions(client, auth, acct):  # noqa: F811
    """Open a 3-lot bull put spread while the SPAN file is unavailable (as before hedged margin existed): the sold put blocks the
    old flat 15% of strike x quantity, far more than its hedged SPAN margin. Then today's SPAN file is back."""
    span.store.clear()
    r = client.post(f"/api/accounts/{acct}/basket/orders", json={"legs": PUT_SPREAD, "basket_id": "old"}, headers=auth)
    assert r.status_code == 201 and r.json()["stopped"] is None, r.text
    span.store.install({"NIFTY": _underlying()}, TODAY)
    pos = positions(client, auth, acct)
    legs = [margin.Leg(opt(int(p["symbol"][-7:-2]), p["symbol"][-2:]), p["side"], p["quantity"], D(p["avg_price"])) for p in pos]
    stored = sum(D(p["invested_amount"]) for p in pos)
    assert stored - req(legs)[0] > D("200000")                  # Rs 2.5 lakh+ over-blocked compared with SPAN
    return legs, stored


def test_old_blocked_positions_never_make_req_margin_negative(client, auth, acct, chain):  # noqa: F811
    """The client's bug: a 1-lot long option showed Req margin -Rs 4,02,57,655 because the stale blocked amount was subtracted."""
    held, stored = _legacy_positions(client, auth, acct)
    m = bm(client, auth, acct, LONG_CALL).json()
    premium = D(str(LTP[("20261208", "C", 26000)])) * LOT
    new = [margin.Leg(opt(26000, "CE"), "BUY", LOT, D(str(LTP[("20261208", "C", 26000)])))]
    assert req(held + new)[0] - stored < 0                      # what the old code showed: hugely negative
    assert D(m["margin_to_block"]) == max(D(0), req(held + new)[0] - req(held)[0])
    assert D(0) <= D(m["margin_to_block"]) <= premium * D("1.01")
    assert D(m["funds_needed"]) == D(m["margin_to_block"]) + D(m["charges"]) > 0
    assert m["sufficient"] and D(m["required_margin"]) == q(req(new)[0])

    # the same basket on an account with nothing open (the other client) gives the premium: both now agree
    assert D(m["required_margin"]) >= premium

    # the single-order preview too
    body = {**LONG_CALL[0], "exchange": "NFO", "order_type": "MARKET", "product": "NRML"}
    pv = client.post(f"/api/accounts/{acct}/orders/preview", json=body, headers=auth).json()
    assert D(pv["required_funds"]) - D(pv["entry_charges"]) == D(m["margin_to_block"])
    assert not pv["errors"]


def test_hedge_of_an_open_position_and_closing_it(client, auth, acct, chain):  # noqa: F811
    _legacy_positions(client, auth, acct)
    close = [{"symbol": "NIFTY08DEC2625700PE", "side": "BUY", "quantity": LOT * 3}]       # buying back the sold put
    m = bm(client, auth, acct, close).json()
    assert D(m["margin_to_block"]) == 0 and D(m["funds_needed"]) == D(m["charges"])
    sell_more = [{"symbol": "NIFTY08DEC2625700PE", "side": "SELL", "quantity": LOT}]       # one more naked put lot
    m2 = bm(client, auth, acct, sell_more).json()
    naked = req([leg(25700, "PE", "SELL")])[0]
    assert D(0) < D(m2["margin_to_block"]) <= naked * D("1.01")


def test_span_remark_releases_old_excess_once(client, auth, acct, chain):  # noqa: F811
    from app.trading import engine

    held, stored = _legacy_positions(client, auth, acct)
    before = balance(client, auth, acct)
    pre = bm(client, auth, acct, LONG_CALL).json()
    with SessionLocal() as db:
        assert engine.remark_margins(db) == 1
    pos = positions(client, auth, acct)
    now_blocked = sum(D(p["invested_amount"]) for p in pos)
    assert now_blocked == req(held)[0]                                          # blocked = today's SPAN margin
    assert balance(client, auth, acct) == before + (stored - now_blocked)       # the excess is back in the balance
    with SessionLocal() as db:
        assert engine.remark_margins(db) == 0                                   # idempotent
    assert balance(client, auth, acct) == before + (stored - now_blocked)
    post = bm(client, auth, acct, LONG_CALL).json()
    assert post["margin_to_block"] == pre["margin_to_block"]                    # the preview does not depend on the re-mark

    # placing it now blocks exactly what the preview said
    r = client.post(f"/api/accounts/{acct}/basket/orders", json={"legs": LONG_CALL, "basket_id": "n1"}, headers=auth)
    assert r.status_code == 201 and r.json()["stopped"] is None
    assert balance(client, auth, acct) == before + (stored - now_blocked) - D(post["funds_needed"])


ALL = CONTRACTS + [(25700, "CE")]


@pytest.mark.parametrize("seed", range(10))
def test_random_open_positions_and_baskets_10_rounds(seed, client, auth, acct, chain):  # noqa: F811
    """10 random accounts: positions opened under the old flat rule or under SPAN, then random baskets. Every round checks the preview
    against an independent calculation, then re-marks, places the basket and checks the ledger to the paisa."""
    import random

    from app.trading import engine

    rnd = random.Random(seed)
    contracts = sorted(set(ALL))
    held_spec = rnd.sample(contracts, rnd.randint(1, 2))
    legacy = rnd.random() < 0.7
    if legacy:
        span.store.clear()
    for n, (k, t) in enumerate(held_spec):
        side = rnd.choice(["BUY", "SELL"])
        body = {"symbol": f"NIFTY08DEC26{k}{t}", "side": side, "quantity": LOT, "exchange": "NFO", "order_type": "MARKET",
                "product": "NRML"}
        r = client.post(f"/api/accounts/{acct}/orders", json=body, headers=auth)
        assert r.status_code == 201, r.text
    span.store.install({"NIFTY": _underlying()}, TODAY)

    pos = positions(client, auth, acct)
    held = [margin.Leg(opt(int(p["symbol"][-7:-2]), p["symbol"][-2:]), p["side"], p["quantity"], D(p["avg_price"])) for p in pos]
    by_sym = {p["symbol"]: p["side"] for p in pos}
    for _round in range(3):
        spec = rnd.sample(contracts, rnd.randint(1, 4))
        basket = [{"symbol": f"NIFTY08DEC26{k}{t}", "side": rnd.choice(["BUY", "SELL"]), "quantity": LOT * rnd.randint(1, 2)}
                  for k, t in spec]
        m = bm(client, auth, acct, basket).json()
        assert m["status"] == "OK", m
        new = [margin.Leg(opt(int(b["symbol"][-7:-2]), b["symbol"][-2:]), b["side"], b["quantity"],
                          D(str(LTP[("20261208", b["symbol"][-2], int(b["symbol"][-7:-2]))]))) for b in basket]
        want = max(D(0), req(_same(held + new))[0] - req(_same(held))[0])
        assert D(m["margin_to_block"]) == want >= 0, (seed, basket)
        assert D(m["funds_needed"]) == D(m["margin_to_block"]) + D(m["charges"])
        assert D(m["required_margin"]) == req(_same(new))[0]
        if len(basket) == 1:
            pv = client.post(f"/api/accounts/{acct}/orders/preview", json={**basket[0], "exchange": "NFO", "order_type": "MARKET",
                                                                           "product": "NRML"}, headers=auth).json()
            if by_sym.get(basket[0]["symbol"]) in (None, basket[0]["side"]):          # not a reducing order
                assert D(pv["required_funds"]) - D(pv["entry_charges"]) == want, (seed, basket)

    with SessionLocal() as db:
        engine.remark_margins(db)
    assert sum(D(p["invested_amount"]) for p in positions(client, auth, acct)) == req(_same(held))[0]
    with SessionLocal() as db:
        assert engine.remark_margins(db) == 0

    # place a basket that does not touch an open contract from the other side, and check the ledger
    free = [c for c in contracts if f"NIFTY08DEC26{c[0]}{c[1]}" not in by_sym]
    if not free:
        return
    spec = rnd.sample(free, rnd.randint(1, len(free)))
    basket = [{"symbol": f"NIFTY08DEC26{k}{t}", "side": rnd.choice(["BUY", "SELL"]), "quantity": LOT} for k, t in spec]
    m = bm(client, auth, acct, basket).json()
    if not m["sufficient"]:
        return
    bal = balance(client, auth, acct)
    r = client.post(f"/api/accounts/{acct}/basket/orders", json={"legs": basket, "basket_id": f"r{seed}"}, headers=auth)
    assert r.status_code == 201 and r.json()["stopped"] is None, r.text
    new = [margin.Leg(opt(int(b["symbol"][-7:-2]), b["symbol"][-2:]), b["side"], b["quantity"],
                      D(str(LTP[("20261208", b["symbol"][-2], int(b["symbol"][-7:-2]))]))) for b in basket]
    moved = req(_same(held + new))[0] - req(_same(held))[0]          # the real change of the portfolio margin (negative = release)
    assert bal - balance(client, auth, acct) == moved + D(m["charges"])
    assert bal - balance(client, auth, acct) <= D(m["funds_needed"])      # never more than the preview said
    assert sum(D(p["invested_amount"]) for p in positions(client, auth, acct)) == req(_same(held + new))[0]


def _same(legs):
    """One Instrument object per contract, so the same contract nets out as it does in the app (ids come from the symbol)."""
    seen: dict = {}
    out = []
    for lg in legs:
        inst = seen.setdefault(lg.inst.symbol, lg.inst)
        out.append(margin.Leg(inst, lg.side, lg.qty, lg.price))
    return out


# ---------------------------------------------------------------------------------------------------------------- SPAN file
RA = "".join(f"<a>{v}</a>" for v in [1.0] * 14 + [2.0, -2.0])
SPN = f"""<?xml version="1.0"?>
<spanFile><created>202612032229</created><pointInTime><date>20261204</date><clearingOrg>
<ccDef><cc>NIFTY</cc><pfLink><pfCode>NIFTY</pfCode></pfLink><somTiers><tier><rate><r>1</r><val>0</val></rate></tier></somTiers>
<dSpread><spread>1</spread><rate><r>1</r><val>457.0</val></rate><pLeg><cc>NIFTY</cc><pe>20261208</pe><rs>A</rs><i>1.0</i></pLeg>
<pLeg><cc>NIFTY</cc><pe>20261229</pe><rs>B</rs><i>1.0</i></pLeg></dSpread></ccDef>
<phyPf><pfCode>NIFTY</pfCode><phy><p>25648.5</p><scanRate><r>1</r><priceScan>2385.31</priceScan></scanRate></phy></phyPf>
<futPf><pfCode>NIFTY</pfCode><fut><pe>20261229</pe><p>25789.30</p><ra><r>1</r>{RA}<d>1.0</d></ra></fut></futPf>
<oopPf><pfCode>NIFTY</pfCode><undPf><pfCode>NIFTY</pfCode></undPf><series><pe>20261208</pe>
<opt><o>C</o><k>25700.00</k><p>169.6</p><d>0.49</d><ra><r>1</r>{RA}<d>0.4922</d></ra></opt></series></oopPf>
</clearingOrg></pointInTime></spanFile>"""


def test_span_file_download_parse_and_lookup(tmp_path):
    import io
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("nsccl.20261204.i02.spn", SPN)
    asked = []

    def fetch(url):
        asked.append(url)
        if url.endswith("nsccl.20261204.i2.zip"):
            return buf.getvalue()
        if "ael_04122026" in url:
            return b"Sr No.,Symbol,Instrument Type,Normal ELM Margin%,Additional ELM%,Total applicable ELM%\n1,ABB,OTH,3.5,0,3.5\n"
        return None                                                         # NSE answers 404 for files not published yet

    st = span.SpanStore(root=tmp_path, fetch=fetch)
    assert st.refresh(TODAY) is True
    assert st.status(TODAY)["file"] == "20261204.i2" and not st.status(TODAY)["stale"]
    u = st.underlying("NIFTY")
    assert u.spot == 25648.5 and u.spreads == [[457.0, "20261208", 1.0, "20261229", 1.0]]
    assert u.option(date(2026, 12, 8), "C", 25700) == (169.6, 0.4922, [1.0] * 14 + [2.0, -2.0])
    assert u.future(date(2026, 12, 29))[0] == 25789.30 and st.elm_pct("ABB", "OTM") == 3.5
    n = len(asked)
    assert st.refresh(TODAY) is False and len(asked) - n == 4                # only newer versions (i6..i3) are probed
    fresh = span.SpanStore(root=tmp_path)
    assert fresh.load_cached() and fresh.underlying("NIFTY").option(date(2026, 12, 8), "C", 25700)[0] == 169.6
