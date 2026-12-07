"""Option-chain basket: hedged margin preview and placing all legs. The margin comes from app.trading.margin (the same calculation the
engine blocks), so the preview and the order can never disagree."""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from decimal import Decimal
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import owned_account
from app.api.trading import order_out
from app.database.session import get_db
from app.live import runtime
from app.models import TradingAccount
from app.models.market import Instrument
from app.services import accounts as acct
from app.trading import engine, margin, market_status, pricing, span
from app.trading.charges import q2

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/accounts/{account_id}/basket", tags=["basket"])
MAX_LEGS = 20


class LegIn(BaseModel):
    symbol: str = Field(min_length=1, max_length=50)
    exchange: str = "NFO"
    side: Literal["BUY", "SELL"]
    quantity: int = Field(gt=0, le=1_000_000)


class BasketIn(BaseModel):
    legs: list[LegIn] = Field(min_length=1, max_length=MAX_LEGS)
    product: Literal["INTRADAY", "NRML"] = "NRML"
    basket_id: str | None = Field(default=None, max_length=40)     # idempotency: the same basket id never places twice


def s(x) -> str | None:
    return None if x is None else str(x)


def _instruments(db: Session, legs: list[LegIn]) -> list[Instrument]:
    out = []
    for lg in legs:
        inst = db.scalar(select(Instrument).where(Instrument.exchange == lg.exchange.upper(), Instrument.symbol == lg.symbol.upper()))
        if inst is None:
            raise HTTPException(404, f"Unknown contract {lg.symbol}")
        if inst.instrument_type not in ("OPT", "FUT"):
            raise HTTPException(422, f"{inst.symbol} is not a futures or options contract")
        if lg.quantity % (inst.lot_size or 1):
            raise HTTPException(422, f"{inst.symbol}: quantity must be a multiple of the lot size ({inst.lot_size})")
        out.append(inst)
    return out


def _prices(db: Session, insts: list[Instrument], greeks: dict[int, dict] | None = None) -> tuple[dict[int, Decimal], dict[int, float], list[str]]:
    """Live price (and implied volatility) of each contract: one option-chain call per (underlying, expiry), quotes for futures. A leg
    without a live price uses the SPAN file's price and is reported in `notes`. `greeks` receives SAHI's per-unit Greeks of each option."""
    from app.api.derivatives import option_quotes

    prices: dict[int, Decimal] = {}
    ivs: dict[int, float] = {}
    notes: list[str] = []
    groups: dict[tuple, list[Instrument]] = {}
    for i in insts:
        if i.instrument_type == "OPT":
            groups.setdefault((i.underlying, i.expiry), []).append(i)
    for (und, exp), group in groups.items():
        try:
            got: dict = {}
            quotes, iv = option_quotes(db, und, exp, group, greeks_out=got)
            if greeks is not None:
                for i in group:
                    if (i.exchange, i.token) in got:
                        greeks[i.id] = got[(i.exchange, i.token)]
        except Exception as e:  # noqa: BLE001 (market data down: fall through to the SPAN price)
            log.warning("basket prices for %s %s unavailable: %s", und, exp, e)
            quotes, iv = {}, {}
        for i in group:
            q = quotes.get((i.exchange, i.token))
            if q is not None and q.ltp > 0:
                prices[i.id] = q.ltp
            if iv.get((i.exchange, i.token)):
                ivs[i.id] = iv[(i.exchange, i.token)]
    futs = [i for i in insts if i.instrument_type == "FUT" and i.id not in prices]
    if futs:
        try:
            qs = pricing.get_quotes([(i.exchange, i.token) for i in futs])
            for i in futs:
                q = qs.get((i.exchange, i.token))
                if q is not None and q.ltp > 0:
                    prices[i.id] = q.ltp
        except pricing.PriceUnavailable:
            pass
    for i in insts:
        if i.id in prices:
            continue
        u = span.store.underlying(i.underlying or "")
        rec = None
        if u is not None and i.expiry is not None:
            rec = u.future(i.expiry) if i.instrument_type == "FUT" else \
                u.option(i.expiry, "C" if i.option_type == "CE" else "P", float(i.strike or 0))
        if rec is not None:
            prices[i.id] = q2(Decimal(str(rec[0])))
            notes.append(f"{i.symbol}: no live price, using the exchange's last SPAN price")
    return prices, ivs, notes


def _spot(db: Session, code: str) -> float | None:
    sp = margin.live_spot(db, code)
    if sp:
        return sp
    try:
        from app.api.derivatives import _spot as spot_info

        v = spot_info(db, code).get("ltp")
        if v:
            return float(v)
    except Exception:  # noqa: BLE001
        pass
    u = span.store.underlying(code)
    return u.spot if u else None


def evaluate(db: Session, acc: TradingAccount, body: BasketIn) -> dict:
    insts = _instruments(db, body.legs)
    sahi_greeks: dict[int, dict] = {}
    prices, ivs, notes = _prices(db, insts, sahi_greeks)
    missing = [i.symbol for i in insts if i.id not in prices]
    legs = [margin.Leg(i, lg.side, lg.quantity, prices.get(i.id, Decimal(0)), body.product, ref=n)
            for n, (i, lg) in enumerate(zip(insts, body.legs))]
    codes = sorted({i.underlying or i.symbol for i in insts})
    spots = {c: _spot(db, c) for c in codes}
    status = span.store.status(market_status.now().astimezone(pricing.IST).date())   # the engine's clock (pinned in tests)
    balance = acct.get_balance(db, acc.id)
    base = {"computed_at": datetime.now(timezone.utc).isoformat(), "span_file": status, "available_balance": s(balance)}
    if missing:
        return {**base, "status": "UNAVAILABLE", "source": None, "error": "No price for " + ", ".join(missing) +
                ". Margin cannot be calculated right now.", "legs": [], "notes": notes}

    total, groups = margin.requirement(legs, spots=spots)
    individual = [margin.requirement([lg], spots=spots)[0] for lg in legs]
    hedge = margin.hedges(legs)
    charges = margin.charges_for(legs)
    sum_ind = q2(sum(individual, Decimal(0)))
    total_charges = q2(sum(charges, Decimal(0)))

    # "Req margin": what the basket adds to what is already open in these underlyings, both sides calculated now from the same SPAN
    # file (a hedge of an open position adds less, never below zero). The stored blocked amounts are NOT used here: positions blocked
    # under the old flat rule or an older SPAN file made this hugely negative (-Rs 4 crore for a Rs 1,073 long put).
    held = [lg for c in codes for lg in margin.position_legs(db, acc.id, c)]
    to_block = margin.added_margin(held, legs, spots) if held else total
    need = q2(to_block + total_charges)
    # the engine moves the ledger by requirement(open + new) - what is blocked now; check funds against whichever is larger
    ledger = q2(margin.requirement(held + legs, spots=spots)[0] - margin.blocked(held)) if held else total
    shortfall = max(Decimal(0), q2(max(to_block, ledger) + total_charges - balance))

    sources = {g.source for g in groups}
    source = sources.pop() if len(sources) == 1 else "MIXED"
    group_notes = [f"{g.underlying}: {g.note}" for g in groups if g.note]
    if source == "NSE_SPAN":
        state = "STALE" if status.get("stale") else "OK"
        if state == "STALE":
            notes.append(f"Using NSE's SPAN file of {status['date']} (today's is not published yet)")
    else:
        state = "ESTIMATE"
        notes.append("Exchange SPAN data unavailable: this is a conservative estimate without hedge benefit. It may be higher "
                     "than the exchange margin.")
    pay = None
    if len(codes) == 1 and spots.get(codes[0]):
        leg_ivs = [ivs[i.id] for i in insts if i.id in ivs]
        pay = margin.payoff(legs, spots[codes[0]], sum(leg_ivs) / len(leg_ivs) if leg_ivs else None)
    greeks = _greeks(legs, ivs, spots, sahi_greeks) if pay is not None else None
    log.info("basket margin account=%s legs=%d source=%s required=%s benefit=%s", acc.id, len(legs), source, total, sum_ind - total)
    return {
        **base, "status": state, "source": source, "notes": notes + group_notes,
        "legs": [{"index": n, "symbol": lg.inst.symbol, "side": lg.side, "quantity": lg.qty, "lots": lg.qty // (lg.inst.lot_size or 1),
                  "lot_size": lg.inst.lot_size, "ltp": s(lg.price), "iv": ivs.get(lg.inst.id),
                  "individual_margin": s(ind), "charges": s(ch), "hedge": h["status"], "hedge_label": margin.HEDGE_LABEL[h["status"]],
                  "covered_qty": h["covered_qty"]}
                 for n, (lg, ind, ch, h) in enumerate(zip(legs, individual, charges, hedge))],
        "required_margin": s(total), "margin_without_hedge": s(sum_ind), "hedge_benefit": s(max(Decimal(0), q2(sum_ind - total))),
        "span": s(q2(sum((g.span for g in groups), Decimal(0)))), "exposure": s(q2(sum((g.exposure for g in groups), Decimal(0)))),
        "premium": s(q2(sum((g.premium for g in groups), Decimal(0)))),
        "charges": s(total_charges), "margin_to_block": s(to_block), "funds_needed": s(need),
        "shortfall": s(shortfall), "sufficient": shortfall == 0, "payoff": pay, "greeks": greeks,
    }


def _greeks(legs: list[margin.Leg], ivs: dict[int, float], spots: dict[str, float | None], given: dict[int, dict]) -> dict | None:
    """The basket's Greeks for the whole position (per-unit Greeks x signed quantity), as the SAHI app shows them: delta in underlying
    units, theta in rupees per day, vega in rupees per volatility point. Each option uses SAHI's own Greeks from the option chain; one
    without them falls back to Black-Scholes at its implied volatility (to 15:30 IST on expiry day); one without an IV either is left
    out (and counted), never priced at an invented volatility. Futures add delta 1 per unit."""
    from app.analytics import options_math as bs
    from app.analytics.payoff import DIV, RATE

    now = datetime.now(timezone.utc)
    g = {"delta": 0.0, "theta": 0.0, "gamma": 0.0, "vega": 0.0}
    skipped = 0
    for lg in legs:
        i = lg.inst
        sp = spots.get(i.underlying or i.symbol)
        if not sp or i.expiry is None:
            skipped += 1
            continue
        if i.instrument_type == "FUT":
            g["delta"] += lg.sign * lg.qty
            continue
        one = given.get(i.id)
        if one and all(isinstance(one.get(k), (int, float)) for k in g):
            for k in g:
                g[k] += float(one[k]) * lg.qty * lg.sign
            continue
        iv = ivs.get(i.id)
        if not iv:
            skipped += 1
            continue
        close = datetime(i.expiry.year, i.expiry.month, i.expiry.day, 10, 0, tzinfo=timezone.utc)    # 15:30 IST
        t = max((close - now).total_seconds(), 60.0) / (365 * 86400)
        one = bs.greeks(float(sp), float(i.strike or 0), t, RATE, DIV, iv / 100.0, i.option_type == "CE")
        for k in g:
            g[k] += one[k] * lg.qty * lg.sign
    return {"delta": round(g["delta"], 2), "theta": round(g["theta"], 2), "gamma": round(g["gamma"], 4), "vega": round(g["vega"], 2),
            "legs_without_iv": skipped}


@router.post("/margin")
def basket_margin(body: BasketIn, acc: TradingAccount = Depends(owned_account), db: Session = Depends(get_db)):
    """Hedged margin of a basket: per-leg margin and hedge status, the combined requirement, hedge benefit, charges, and the shortfall
    against this account's balance (taking its open positions into account)."""
    return evaluate(db, acc, body)


@router.post("/orders", status_code=201)
def place_basket(body: BasketIn, acc: TradingAccount = Depends(owned_account), db: Session = Depends(get_db)):
    """Check the whole basket's margin first, then place every leg as a market order, bought legs first (so a sold leg never has to
    carry naked margin while its hedge is still on the way). Stops at the first leg that is rejected; later legs are not sent."""
    m = evaluate(db, acc, body)
    if m["status"] == "UNAVAILABLE":
        raise HTTPException(503, m.get("error") or "Margin cannot be calculated right now")
    if not m["sufficient"]:
        raise HTTPException(400, f"Insufficient funds: this basket needs ₹{m['funds_needed']} (margin ₹{m['margin_to_block']} + charges "
                                 f"₹{m['charges']}), available ₹{m['available_balance']}. Add ₹{m['shortfall']}.")
    insts = _instruments(db, body.legs)
    order = sorted(range(len(body.legs)), key=lambda n: 0 if body.legs[n].side == "BUY" else 1)
    placed, stopped = [], None
    for n in order:
        lg, inst = body.legs[n], insts[n]
        key = f"basket-{body.basket_id}-{n}" if body.basket_id else None
        try:
            o = engine.place_order(db, acc, inst, side=lg.side, order_type="MARKET", product=body.product, quantity=lg.quantity,
                                   limit_price=None, stop_loss=None, target=None, strategy_id=None, idempotency_key=key)
        except engine.TradingError as e:
            stopped = {"index": n, "symbol": inst.symbol, "error": str(e)}
            break
        except pricing.PriceUnavailable as e:
            stopped = {"index": n, "symbol": inst.symbol, "error": f"No market price: {e}"}
            break
        placed.append({"index": n, **order_out(db, o)})
        if o.status == "REJECTED":
            stopped = {"index": n, "symbol": inst.symbol, "error": o.reject_reason or "Rejected"}
            break
    runtime.notify_user(acc.user_id, {"type": "orders_changed", "events": [f"basket {len(placed)} orders"]})
    sent = {p["index"] for p in placed}
    return {"orders": placed, "stopped": stopped, "not_sent": [body.legs[n].symbol for n in order if n not in sent and
                                                              (stopped is None or n != stopped["index"])],
            "margin": {k: m[k] for k in ("required_margin", "hedge_benefit", "charges", "source", "status")}}
