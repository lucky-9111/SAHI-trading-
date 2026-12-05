"""Portfolio (hedged) F&O margin: the one place the app calculates F&O margin. The basket, the order preview and the engine all call it.

Required margin of a portfolio of one underlying = max(SPAN + exposure, premium of the bought options), where
* SPAN = max(scan risk + calendar spread charge, short option minimum), all from NSE Clearing's SPAN file (app.trading.span):
  scan risk is the worst loss of ALL the legs together over the exchange's 16 scenarios, so a bought option offsets a sold one
  exactly as much as the exchange says, for any mix of strikes, CE / PE, expiries and quantities (partial hedges included);
* exposure = the ELM rate x notional of every sold option and every net futures position (index 2%, +2% on a short index option's
  expiry day; stock derivatives from NSE's ELM file, 5.25% for a deep out-of-the-money stock option);
* bought options never need less than their premium, which is actually paid.
This matches SAHI's own basket margin (see app.trading.span).

When the SPAN file has no data for a leg (no file yet, NSE unreachable, MCX, a contract listed after the file) the group falls back to
the old per-leg rule (`charges.required_cash`: no hedge benefit, so never LESS margin than the exchange's) and says so: `source`
is "FALLBACK" with the reason, and the UI shows it as an estimate.
"""
from __future__ import annotations

import logging
import math
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Position
from app.models.market import Instrument
from app.trading import market_status as ms
from app.trading import span
from app.trading.charges import estimate_charges, q2, required_cash

log = logging.getLogger(__name__)

INDEX_CODES = {"NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50", "SENSEX", "BANKEX"}
STOCK_ELM_DEFAULT = (3.5, 5.25)   # NSE's normal / deep-OTM stock ELM, used only when the ELM file has no row for the stock


@dataclass
class Leg:
    inst: Instrument
    side: str                 # BUY / SELL
    qty: int                  # units (not lots)
    price: Decimal            # premium / contract price used for premium, notional and charges
    product: str = "NRML"
    ref: object = None        # caller's handle (position, basket index)

    @property
    def sign(self) -> int:
        return 1 if self.side == "BUY" else -1


@dataclass
class Group:
    underlying: str
    source: str               # NSE_SPAN or FALLBACK
    required: Decimal
    span: Decimal = Decimal(0)
    scan: Decimal = Decimal(0)
    spread_charge: Decimal = Decimal(0)
    exposure: Decimal = Decimal(0)
    premium: Decimal = Decimal(0)
    note: str | None = None
    legs: list = field(default_factory=list)


def _d(x: float) -> Decimal:
    return q2(Decimal(str(round(x, 4))))


def applies(inst: Instrument) -> bool:
    """Portfolio margin is used for NSE F&O (the SPAN file is NSE's); everything else keeps its own rule."""
    return inst.instrument_type in ("FUT", "OPT") and inst.exchange == "NFO"


def _fallback(code: str, legs: list[Leg], note: str) -> Group:
    req = sum((required_cash(lg.inst.instrument_type, lg.side, lg.price, lg.qty, lg.inst.strike) for lg in legs), Decimal(0))
    prem = sum((q2(lg.price * lg.qty) for lg in legs if lg.side == "BUY" and lg.inst.instrument_type == "OPT"), Decimal(0))
    return Group(code, "FALLBACK", q2(req), premium=prem, note=note, legs=legs)


def live_spot(db: Session | None, code: str) -> float | None:
    """The underlying's last live tick (no network call), else None."""
    try:
        from app.api.derivatives import INDEX_UNDERLYINGS
        from app.api.market import INDEX_BY_KEY
        from app.live import runtime

        if code in INDEX_UNDERLYINGS:
            _n, ex, tok = INDEX_BY_KEY[INDEX_UNDERLYINGS[code]]
        elif db is not None:
            eq = db.scalar(select(Instrument).where(Instrument.exchange == "NSE", Instrument.symbol == code,
                                                    Instrument.instrument_type == "EQ"))
            if eq is None:
                return None
            ex, tok = eq.exchange, eq.token
        else:
            return None
        t = runtime.store.get(ex, tok)
        return float(t.ltp) if t is not None and t.ltp else None
    except Exception:  # noqa: BLE001 (a missing tick must never break a margin calculation)
        return None


def _elm_pct(code: str, leg: Leg, ref_price: float, today: date) -> float:
    if code in INDEX_CODES:
        pct = span.INDEX_ELM_PCT
        if leg.inst.instrument_type == "OPT" and leg.inst.expiry == today:
            pct += span.EXPIRY_DAY_EXTRA_ELM
        return pct
    otm = False
    if leg.inst.instrument_type == "OPT" and leg.inst.strike is not None and ref_price > 0:
        k = float(leg.inst.strike)
        otm = (k > ref_price * (1 + span.DEEP_OTM_PCT)) if leg.inst.option_type == "CE" else (k < ref_price * (1 - span.DEEP_OTM_PCT))
    pct = span.store.elm_pct(code, "OTM" if otm else "OTH")
    return pct if pct is not None else STOCK_ELM_DEFAULT[1 if otm else 0]


def _net(legs: list[Leg]) -> list[Leg]:
    """Legs of the same contract net out (buy 2 lots + sell 1 lot = buy 1 lot), as the resulting position would."""
    by: dict = {}
    for lg in legs:
        k = lg.inst.id if lg.inst.id is not None else id(lg.inst)
        by.setdefault(k, []).append(lg)
    out = []
    for group in by.values():
        if len(group) == 1:
            out.append(group[0])
            continue
        net = sum(lg.sign * lg.qty for lg in group)
        if net == 0:
            continue
        side = "BUY" if net > 0 else "SELL"
        same = [lg for lg in group if lg.side == side]
        px = q2(sum((lg.price * lg.qty for lg in same), Decimal(0)) / sum(lg.qty for lg in same))
        out.append(Leg(group[0].inst, side, abs(net), px, group[0].product, group[0].ref))
    return out


def group_margin(code: str, legs: list[Leg], today: date, spot: float | None = None) -> Group:
    """Margin of the legs of ONE underlying, as one portfolio."""
    legs = _net(legs)
    if not legs:
        return Group(code, "NSE_SPAN", Decimal(0))
    if any(lg.inst.exchange != "NFO" for lg in legs):
        return _fallback(code, legs, "Exchange SPAN data is available for NSE F&O only")
    u = span.store.underlying(code)
    if u is None:
        why = "NSE SPAN data is not loaded yet" if not span.store.available() else f"{code} is not in today's NSE SPAN file"
        return _fallback(code, legs, why)
    recs = []
    for lg in legs:
        if lg.inst.expiry is None:
            return _fallback(code, legs, f"{lg.inst.symbol} has no expiry")
        rec = u.future(lg.inst.expiry) if lg.inst.instrument_type == "FUT" else \
            u.option(lg.inst.expiry, "C" if lg.inst.option_type == "CE" else "P", float(lg.inst.strike or 0))
        if rec is None:
            return _fallback(code, legs, f"{lg.inst.symbol} is not in the NSE SPAN file yet")
        recs.append(rec)

    losses = [0.0] * 16
    deltas: dict[str, float] = {}
    for lg, (_p, delta, ra) in zip(legs, recs):
        q = lg.sign * lg.qty
        for i in range(16):
            losses[i] += q * ra[i]
        pe = lg.inst.expiry.strftime("%Y%m%d")
        deltas[pe] = deltas.get(pe, 0.0) + q * delta
    scan = max(0.0, max(losses))

    spread = 0.0                                   # calendar spread charge, in the exchange's priority order
    for rate, pa, ia, pb, ib in u.spreads:
        da, db_ = deltas.get(pa, 0.0), deltas.get(pb, 0.0)
        if da == 0 or db_ == 0 or (da > 0) == (db_ > 0):
            continue
        n = min(abs(da) / ia, abs(db_) / ib)
        spread += n * rate
        deltas[pa] = da - math.copysign(n * ia, da)
        deltas[pb] = db_ - math.copysign(n * ib, db_)
    som = u.som_rate * sum(lg.qty for lg in legs if lg.side == "SELL" and lg.inst.instrument_type == "OPT")
    span_m = max(scan + spread, som)

    ref = spot or u.spot
    exposure = 0.0
    fut_net: dict[str, tuple[float, Leg]] = {}
    for lg in legs:
        if lg.inst.instrument_type == "OPT":
            if lg.side == "SELL":
                exposure += _elm_pct(code, lg, u.spot, today) / 100 * ref * lg.qty
        else:
            pe = lg.inst.expiry.isoformat()
            net, _ = fut_net.get(pe, (0.0, lg))
            fut_net[pe] = (net + lg.sign * lg.qty, lg)
    for net, lg in fut_net.values():
        exposure += _elm_pct(code, lg, u.spot, today) / 100 * float(lg.price) * abs(net)
    premium = sum(float(lg.price) * lg.qty for lg in legs if lg.side == "BUY" and lg.inst.instrument_type == "OPT")
    required = max(span_m + exposure, premium)
    return Group(code, "NSE_SPAN", _d(required), span=_d(span_m), scan=_d(scan), spread_charge=_d(spread), exposure=_d(exposure),
                 premium=_d(premium), legs=legs)


def requirement(legs: list[Leg], today: date | None = None, spots: dict | None = None) -> tuple[Decimal, list[Group]]:
    """Total margin of any legs (grouped by underlying; underlyings never offset each other)."""
    today = today or ms.now().astimezone(span.IST).date()
    by: dict[str, list[Leg]] = {}
    for lg in legs:
        by.setdefault(lg.inst.underlying or lg.inst.symbol, []).append(lg)
    groups = [group_margin(code, ls, today, (spots or {}).get(code)) for code, ls in by.items()]
    return q2(sum((g.required for g in groups), Decimal(0))), groups


# ---------------------------------------------------------------------------------------------------------------- hedges
HEDGE_SOURCES = {("SELL", "CE"): [("BUY", "CE")], ("SELL", "PE"): [("BUY", "PE")],
                 ("BUY", "FUT"): [("BUY", "PE"), ("SELL", "FUT")], ("SELL", "FUT"): [("BUY", "CE"), ("BUY", "FUT")]}


def _kind(lg: Leg) -> str:
    return "FUT" if lg.inst.instrument_type == "FUT" else (lg.inst.option_type or "")


def hedges(legs: list[Leg]) -> list[dict]:
    """Which quantity of each risky leg (sold option, future) is covered by an offsetting leg of the same underlying: a bought
    option of the same type caps a sold option's loss, a bought put / sold future covers a long future, and so on. Greedy by quantity,
    so partial hedges show as such. Informational: the margin itself always comes from SPAN on the whole portfolio."""
    out = [{"status": "BUY", "covered_qty": 0} for _ in legs]
    pools: dict[tuple, list[list]] = {}
    for i, lg in enumerate(legs):
        pools.setdefault((lg.inst.underlying, lg.side, _kind(lg)), []).append([i, lg.qty])
    for i, lg in enumerate(legs):
        key = (lg.side, _kind(lg))
        if key not in HEDGE_SOURCES:
            continue
        need, got = lg.qty, 0
        for src in HEDGE_SOURCES[key]:
            for item in pools.get((lg.inst.underlying, *src), []):
                if item[0] == i or need <= 0:
                    continue
                take = min(item[1], need)
                if take > 0:
                    item[1] -= take
                    need -= take
                    got += take
                    if out[item[0]]["status"] in ("BUY", "UNHEDGED"):
                        out[item[0]]["status"] = "HEDGE"
                    out[item[0]]["covered_qty"] += take       # for a hedge leg: the quantity of other legs it covers
        out[i] = {"status": "HEDGED" if got >= lg.qty else "PARTIAL" if got else "UNHEDGED", "covered_qty": got}
    for i, lg in enumerate(legs):
        if out[i]["status"] == "BUY" and lg.inst.instrument_type == "FUT":
            out[i]["status"] = "UNHEDGED"
    return out


HEDGE_LABEL = {"HEDGED": "Hedged", "PARTIAL": "Partly hedged", "UNHEDGED": "Unhedged", "HEDGE": "Hedge leg", "BUY": "Premium only"}


# ---------------------------------------------------------------------------------------------------------------- positions
def position_legs(db: Session, account_id: int, underlying: str, exchange: str = "NFO",
                  exclude_id: int | None = None) -> list[Leg]:
    rows = db.execute(select(Position, Instrument).join(Instrument, Instrument.id == Position.instrument_id)
                      .where(Position.account_id == account_id, Position.status == "OPEN", Instrument.underlying == underlying,
                             Instrument.exchange == exchange, Instrument.instrument_type.in_(("FUT", "OPT")))).all()
    return [Leg(inst, p.side, p.quantity, q2(p.entry_value / p.quantity) if p.quantity else Decimal(0), p.product, ref=p)
            for p, inst in rows if p.id != exclude_id and p.quantity > 0]


def blocked(legs: list[Leg]) -> Decimal:
    """What the ledger has blocked on these legs' positions (stored, so it may be from an older SPAN file or the old flat rule)."""
    return q2(sum((lg.ref.invested_amount for lg in legs if isinstance(lg.ref, Position)), Decimal(0)))


def added_margin(held: list[Leg], new: list[Leg], spots: dict | None = None, today: date | None = None) -> Decimal:
    """Margin the new legs add to what is already open: requirement(open + new) - requirement(open), both calculated now from the
    same SPAN file and spots, never below zero. This is the "Req margin" of a basket or an order. It never uses the stored blocked
    amounts: a position blocked under the old flat rule (or an older SPAN file) would otherwise make it hugely negative."""
    if not held:
        return requirement(new, today, spots)[0]
    after = requirement(held + new, today, spots)[0]
    before = requirement(held, today, spots)[0]
    return max(Decimal(0), q2(after - before))


@dataclass
class Plan:
    """Margin after a change, split over the positions: `delta` is what the ledger must move (positive = block more)."""
    source: str
    required: Decimal
    delta: Decimal
    alloc: list = field(default_factory=list)     # (leg, amount) for every leg, the new / grown position included
    note: str | None = None
    added: Decimal | None = None                  # margin this order adds to what is open (both from today's SPAN), never < 0


def plan(db: Session, legs: list[Leg], today: date | None = None) -> Plan:
    """Margin of these legs (all open positions of one underlying after a change) and its split over them, in proportion to what each
    would need alone (a hedge leg carries little, the sold leg most)."""
    code = legs[0].inst.underlying or legs[0].inst.symbol
    total, groups = requirement(legs, today, {code: live_spot(db, code)})
    g = groups[0]
    alone = [requirement([lg], today)[0] for lg in legs]
    weight = sum(alone, Decimal(0))
    alloc, left = [], total
    for i, (lg, w) in enumerate(zip(legs, alone)):
        amt = left if i == len(legs) - 1 else (q2(total * w / weight) if weight > 0 else q2(total / len(legs)))
        amt = max(Decimal(0), min(amt, left))
        alloc.append((lg, amt))
        left -= amt
    return Plan(g.source, total, q2(total - blocked(legs)), alloc, g.note)


def fill_plan(db: Session, account_id: int, inst: Instrument, side: str, product: str, qty: int, price: Decimal,
              pos: Position | None) -> Plan | None:
    """Plan for opening / adding `qty` of `inst` at `price`; None when portfolio margin does not apply (the old rule is used)."""
    if not applies(inst) or not inst.underlying:
        return None
    legs = position_legs(db, account_id, inst.underlying, inst.exchange, exclude_id=pos.id if pos else None)
    before = position_legs(db, account_id, inst.underlying, inst.exchange)        # what is open now, the grown position included
    if pos is not None:
        total_qty = pos.quantity + qty
        avg = q2((pos.entry_value + price * qty) / total_qty)
        legs.append(Leg(inst, side, total_qty, avg, product, ref=pos))
    else:
        legs.append(Leg(inst, side, qty, price, product, ref="new"))
    p = plan(db, legs)                      # delta counts what is already blocked, the grown position's old margin included
    if p.source != "NSE_SPAN":
        return None
    prior = requirement(before, None, {inst.underlying: live_spot(db, inst.underlying)})[0] if before else Decimal(0)
    p.added = max(Decimal(0), q2(p.required - prior))
    return p


def rebalance(db: Session, account_id: int, underlying: str, exchange: str = "NFO") -> Plan | None:
    """After an exit: margin of what is still open, re-split. None when nothing is open or SPAN data is unavailable."""
    legs = position_legs(db, account_id, underlying, exchange)
    if not legs:
        return None
    p = plan(db, legs)
    return p if p.source == "NSE_SPAN" else None


# ---------------------------------------------------------------------------------------------------------------- payoff
def _ncdf(x: float) -> float:
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def payoff(legs: list[Leg], spot: float, iv_pct: float | None, now: datetime | None = None) -> dict | None:
    """P&L at the nearest expiry (legs expiring later are valued at intrinsic there, an approximation shown as such): max profit / loss
    (None = unlimited), breakevens, probability of profit (lognormal around the spot with the legs' implied volatility) and a curve."""
    if not legs or spot <= 0:
        return None
    now = now or datetime.now(timezone.utc)
    expiries = [lg.inst.expiry for lg in legs if lg.inst.expiry]
    if not expiries:
        return None
    exp = min(expiries)
    t_years = max((datetime(exp.year, exp.month, exp.day, 10, 0, tzinfo=timezone.utc) - now).total_seconds() / 86400, 0.25) / 365
    sigma = (iv_pct or 15.0) / 100

    def pnl(s: float) -> float:
        tot = 0.0
        for lg in legs:
            px = float(lg.price)
            if lg.inst.instrument_type == "FUT":
                tot += lg.sign * lg.qty * (s - px)
            else:
                k = float(lg.inst.strike or 0)
                intrinsic = max(0.0, s - k) if lg.inst.option_type == "CE" else max(0.0, k - s)
                tot += lg.sign * lg.qty * (intrinsic - px)
        return tot

    strikes = sorted({float(lg.inst.strike) for lg in legs if lg.inst.strike is not None})
    hi_s = max([spot * 3, *(k * 2 for k in strikes)])
    points = sorted({0.0, *strikes, hi_s})
    vals = [pnl(s) for s in points]
    slope_up = pnl(hi_s + 1) - pnl(hi_s)
    max_profit = None if slope_up > 1e-9 else max(vals)
    max_loss = None if slope_up < -1e-9 else min(vals)
    breakevens = []
    for (a, va), (b, vb) in zip(zip(points, vals), zip(points[1:], vals[1:])):
        if va == 0:
            breakevens.append(a)
        elif (va < 0) != (vb < 0) and vb != 0:
            breakevens.append(a + (b - a) * (-va) / (vb - va))
    sd = sigma * math.sqrt(t_years)
    lo, hi = spot * math.exp(-6 * sd), spot * math.exp(6 * sd)
    n = 600
    prob = 0.0
    prev_s, prev_c = lo, _ncdf((math.log(lo / spot) + 0.5 * sd * sd) / sd)
    for i in range(1, n + 1):
        s = lo + (hi - lo) * i / n
        c = _ncdf((math.log(s / spot) + 0.5 * sd * sd) / sd)
        if pnl((prev_s + s) / 2) > 0:
            prob += c - prev_c
        prev_s, prev_c = s, c
    # the chart window, as the SAHI app draws it: the spot +/- 3%, with every strike's kink as an exact point
    span_lo, span_hi = spot * 0.97, spot * 1.03
    xs = sorted({*(span_lo + (span_hi - span_lo) * i / 40 for i in range(41)), *(k for k in strikes if span_lo < k < span_hi)})
    curve = [[round(x, 2), round(pnl(x), 2)] for x in xs]
    return {"max_profit": None if max_profit is None else round(max_profit, 2),
            "max_loss": None if max_loss is None else round(-min(max_loss, 0.0), 2),
            "breakevens": [round(b, 2) for b in breakevens if b > 0], "pop": round(prob * 100, 1), "expiry": exp.isoformat(),
            "mixed_expiry": len(set(expiries)) > 1, "curve": curve, "spot": round(spot, 2), "iv": round(sigma * 100, 2)}


def charges_for(legs: list[Leg]) -> list[Decimal]:
    return [estimate_charges(lg.product, lg.side, q2(lg.price * lg.qty), lg.inst.instrument_type, lg.inst.exchange) for lg in legs]


def order_cash(db: Session, account_id: int, inst: Instrument, side: str, product: str, qty: int, price: Decimal,
               pos: Position | None) -> tuple[Decimal, Plan | None]:
    """Cash an opening order blocks: the change of the underlying's portfolio margin (NSE F&O with SPAN data), else the old rule."""
    p = fill_plan(db, account_id, inst, side, product, qty, price, pos)
    if p is not None:
        return p.delta, p
    return required_cash(inst.instrument_type, side, price, qty, inst.strike), None


def apply_alloc(p: Plan, new_pos: Position | None = None) -> None:
    """Write a plan's split onto the positions (`new_pos` receives the share of the leg that was not yet a position)."""
    for lg, amt in p.alloc:
        target = lg.ref if isinstance(lg.ref, Position) else new_pos
        if target is not None:
            target.invested_amount = amt
