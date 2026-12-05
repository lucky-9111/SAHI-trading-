from datetime import date
from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import current_user
from app.api.market import INDEX_BY_KEY, quote_dict
from app.database.session import get_db
from app.market_data import sahi
from app.market_data.provider import ProviderError
from app.models import User
from app.models.market import Instrument
from app.trading import pricing

router = APIRouter(prefix="/api/derivatives", tags=["derivatives"])

# F&O index underlyings -> the key of the matching index in api.market.INDICES (for spot price and chart)
INDEX_UNDERLYINGS = {"NIFTY": "NIFTY50", "BANKNIFTY": "BANKNIFTY", "FINNIFTY": "FINNIFTY", "MIDCPNIFTY": "MIDCPNIFTY"}
COMMODITY_EXCHANGES = ("MCX", "NCOM")   # commodity derivatives: priced off their future (MCX, and NSE commodities)
CHAIN_WINDOW = 15  # strikes on each side of ATM that are always shown (and priced by per-contract quotes when SAHI's chain is down)


def _spot(db: Session, underlying: str) -> dict:
    """Spot price, the chart symbol and the spot's (exchange, token) for an underlying. ltp is None when market data is unavailable."""
    mcx = _contracts(db, underlying, "FUT", COMMODITY_EXCHANGES)
    if mcx:   # commodity: its price is the nearest future; chart that contract
        try:
            q = pricing.get_quotes([(mcx[0].exchange, mcx[0].token)]).get((mcx[0].exchange, mcx[0].token))
        except pricing.PriceUnavailable:
            q = None
        return {"ltp": str(q.ltp) if q else None, "prev_close": str(q.prev_close) if q and q.prev_close else None,
                "chart_symbol": mcx[0].symbol, "chart_exchange": mcx[0].exchange, "exchange": mcx[0].exchange, "token": mcx[0].token}
    if underlying in INDEX_UNDERLYINGS:
        key = INDEX_UNDERLYINGS[underlying]
        _name, ex, tok = INDEX_BY_KEY[key]
        chart = {"chart_symbol": key, "chart_exchange": ex}
    else:
        eq = db.scalar(select(Instrument).where(Instrument.exchange == "NSE", Instrument.symbol == underlying,
                                                Instrument.instrument_type == "EQ"))
        if not eq:
            return {"ltp": None, "prev_close": None, "chart_symbol": underlying, "chart_exchange": "NSE", "exchange": None, "token": None}
        ex, tok = eq.exchange, eq.token
        chart = {"chart_symbol": eq.symbol, "chart_exchange": eq.exchange}
    try:
        q = pricing.get_quotes([(ex, tok)]).get((ex, tok))
    except pricing.PriceUnavailable:
        q = None
    return {"ltp": str(q.ltp) if q else None, "prev_close": str(q.prev_close) if q and q.prev_close else None,
            **chart, "exchange": ex, "token": tok}


def atm_reference(db: Session, underlying: str, expiry: date, spot: Decimal | None) -> Decimal | None:
    """The price ATM is measured from: the future of that expiry (or the nearest one), like the broker does (JIOFIN spot 218.34,
    future 219.94 -> ATM 220); the spot when no future has a price."""
    fut = future_for(db, underlying, expiry)
    if fut is not None:
        try:
            q = pricing.get_quotes([(fut.exchange, fut.token)]).get((fut.exchange, fut.token))
        except pricing.PriceUnavailable:
            q = None
        if q is not None and q.ltp > 0:
            return q.ltp
    return spot


def future_for(db: Session, underlying: str, expiry: date) -> Instrument | None:
    """The future an option expiry belongs to: the one of that expiry, else the first that expires after it (an MCX option expires a
    few days before its future: CRUDEOILM 16 Dec options are on the 18 Dec future), else the nearest."""
    futs = _contracts(db, underlying, "FUT")
    return next((f for f in futs if f.expiry == expiry), None) or next((f for f in futs if f.expiry >= expiry), futs[0] if futs else None)


def underlying_spec(db: Session, underlying: str, expiry: date | None = None) -> tuple[str, str] | None:
    """(exchange, SAHI id) of what SAHI's option chain is keyed on: an index, an NSE stock, or for a commodity the future that
    expiry's options are written on (SAHI lists MCX chains under the future, not the commodity). None when there is none."""
    if expiry is not None and _contracts(db, underlying, "FUT", COMMODITY_EXCHANGES):
        f = future_for(db, underlying, expiry)
        return (f.exchange, f.token) if f is not None and f.token else None
    if underlying in INDEX_UNDERLYINGS:
        _name, ex, tok = INDEX_BY_KEY[INDEX_UNDERLYINGS[underlying]]
        return ex, tok
    eq = db.scalar(select(Instrument).where(Instrument.exchange == "NSE", Instrument.symbol == underlying, Instrument.instrument_type == "EQ"))
    return (eq.exchange, eq.token) if eq else None


def option_quotes(db: Session, underlying: str, expiry: date, contracts: list[Instrument],
                  fallback: list[Instrument] | None = None, greeks_out: dict | None = None) -> tuple[dict, dict]:
    """(quotes, implied volatilities) of these option contracts, keyed (exchange, token). One call to SAHI's option chain gives every
    leg's price, OI, previous OI and IV; per-contract quotes (no IV) are the fallback when the chain is unavailable, for `fallback`
    (default: all the contracts) since each 100 of them costs a rate-limited quotes call. The IV dict is empty only on that fallback.
    `greeks_out`, when given, receives SAHI's per-unit Greeks of each contract ({"delta", "gamma", "theta", "vega"}) from the chain."""
    spec = underlying_spec(db, underlying, expiry)
    if spec is not None:
        try:
            ch = sahi.provider.option_chain(spec[1], expiry)
            by_tok = {str(c.token): c for c in contracts}
            quotes, ivs = {}, {}
            for row in ch.get("strikes") or []:
                for side in ("ce", "pe"):
                    leg = row.get(side) or {}
                    c = by_tok.get(str(leg.get("instrument_id")))
                    if c is None:
                        continue
                    quotes[(c.exchange, c.token)] = pricing.quote_from_row(c.exchange, c.token, leg)
                    iv = leg.get("implied_volatility")
                    ivs[(c.exchange, c.token)] = round(float(iv), 2) if iv else None
                    if greeks_out is not None and isinstance(leg.get("greeks"), dict):
                        greeks_out[(c.exchange, c.token)] = leg["greeks"]
            if quotes:
                return quotes, ivs
        except ProviderError:
            pass
    try:
        return pricing.get_quotes([(c.exchange, c.token) for c in (contracts if fallback is None else fallback)]), {}
    except pricing.PriceUnavailable:
        return {}, {}


def oi_change_pct(q) -> float | None:
    """Day-on-day change of open interest in %, from the previous session's OI the broker reports."""
    return round((q.oi - q.prev_oi) / q.prev_oi * 100, 2) if q is not None and q.prev_oi else None


def _contracts(db: Session, underlying: str, itype: str, exchange: str | tuple[str, ...] | None = None) -> list[Instrument]:
    today = date.today()
    q = select(Instrument).where(Instrument.underlying == underlying, Instrument.instrument_type == itype, Instrument.expiry >= today)
    if exchange:
        q = q.where(Instrument.exchange.in_(exchange) if isinstance(exchange, tuple) else Instrument.exchange == exchange)
    return list(db.scalars(q.order_by(Instrument.expiry, Instrument.strike, Instrument.option_type)))


@router.get("/{underlying}/expiries")
def expiries(underlying: str, _: User = Depends(current_user), db: Session = Depends(get_db)):
    u = underlying.upper()
    futs = _contracts(db, u, "FUT")
    opt_expiries = sorted({c.expiry for c in _contracts(db, u, "OPT")})
    if not futs and not opt_expiries:
        raise HTTPException(404, f"{u} has no futures or options")
    quotes = {}
    if futs:
        try:
            quotes = pricing.get_quotes([(f.exchange, f.token) for f in futs])
        except pricing.PriceUnavailable:
            pass
    sp = _spot(db, u)
    return {
        "underlying": u, "is_index": u in INDEX_UNDERLYINGS, "spot": sp["ltp"], "chart_symbol": sp["chart_symbol"],
        "chart_exchange": sp["chart_exchange"],
        # the spot's live feed key (index / stock / commodity future): the option chain's spot line follows its ticks
        "spot_exchange": sp["exchange"], "spot_token": sp["token"], "spot_prev_close": sp["prev_close"],   # day change next to the spot
        "lot_size": (futs[0].lot_size if futs else _contracts(db, u, "OPT")[0].lot_size),
        "futures": [{"instrument_id": f.id, "symbol": f.symbol, "exchange": f.exchange, "token": f.token, "expiry": f.expiry.isoformat(), "lot_size": f.lot_size,
                     **({**quote_dict(quotes[(f.exchange, f.token)]), "oi": quotes[(f.exchange, f.token)].oi}
                        if (f.exchange, f.token) in quotes else {})}
                    for f in futs],
        "option_expiries": [e.isoformat() for e in opt_expiries],
    }


@router.get("/{underlying}/chain")
def chain(underlying: str, expiry: date = Query(...),
          window: int | None = Query(None, ge=1, le=200, description="strikes on each side of ATM; omit for the full chain"),
          _: User = Depends(current_user), db: Session = Depends(get_db)):
    """The option chain of one expiry. Without `window` it lists every strike SAHI's own chain lists (as many as the SAHI app
    shows); with it, only ATM +/- window strikes. If SAHI's chain is unavailable, ATM +/- CHAIN_WINDOW from per-contract quotes."""
    u = underlying.upper()
    contracts = [c for c in _contracts(db, u, "OPT") if c.expiry == expiry]
    if not contracts:
        raise HTTPException(404, "No option contracts for this expiry")
    spot = _spot(db, u)
    strikes = sorted({c.strike for c in contracts})
    atm = None
    ref = atm_reference(db, u, expiry, Decimal(spot["ltp"]) if spot["ltp"] is not None else None)
    i = len(strikes) // 2
    if ref is not None:
        atm = min(strikes, key=lambda k: abs(k - ref))
        i = strikes.index(atm)

    def around(n: int) -> list:
        return strikes[max(0, i - n): i + n + 1]

    near = around(window or CHAIN_WINDOW)
    asked = contracts if window is None else [c for c in contracts if c.strike in near]
    quotes, ivs = option_quotes(db, u, expiry, asked, fallback=[c for c in contracts if c.strike in near])
    if window is None and ivs:
        # the strikes SAHI's chain priced (old far strikes it no longer lists stay out), plus ATM +/- CHAIN_WINDOW in any case
        priced = {c.strike for c in contracts if (c.exchange, c.token) in quotes}
        window_strikes = [k for k in strikes if k in priced or k in near]
    else:
        window_strikes = near
    shown = [c for c in contracts if c.strike in window_strikes]

    def leg(c: Instrument | None):
        if c is None:
            return None
        q = quotes.get((c.exchange, c.token))
        return {"instrument_id": c.id, "symbol": c.symbol, "lot_size": c.lot_size, "token": c.token, "exchange": c.exchange,
                "ltp": str(q.ltp) if q else None, "pct": str(q.pct) if q else None,
                "prev_close": str(q.prev_close) if q else None, "change": str(q.change) if q else None,
                "oi": q.oi if q else None, "volume": q.volume if q else None, "oi_pct": oi_change_pct(q),
                "iv": ivs.get((c.exchange, c.token))}

    by = {(c.strike, c.option_type): c for c in shown}
    return {"underlying": u, "expiry": expiry.isoformat(), "spot": spot["ltp"], "atm_strike": str(atm) if atm else None,
            "lot_size": contracts[0].lot_size,
            "rows": [{"strike": str(k), "ce": leg(by.get((k, "CE"))), "pe": leg(by.get((k, "PE")))} for k in window_strikes]}


# ---- strategy payoff / Greeks analyzer (ported from the algo-main options simulator) -------------------------------------------------------
from datetime import date as _date  # noqa: E402
from typing import Literal  # noqa: E402

from pydantic import BaseModel, Field  # noqa: E402

from app.analytics import payoff as _payoff  # noqa: E402


class LegIn(BaseModel):
    side: Literal["BUY", "SELL"]
    opt: Literal["CE", "PE"]
    strike: float = Field(gt=0)
    qty: int = Field(gt=0, description="units = lots x lot size")
    entry: float = Field(ge=0, description="premium per unit")
    iv: float | None = Field(default=None, gt=0, description="implied volatility in %")
    expiry: _date | None = None


class AnalyzeIn(BaseModel):
    spot: float = Field(gt=0)
    legs: list[LegIn] = Field(min_length=1, max_length=8)
    on: _date | None = None
    iv_shift: float = 0.0
    span_pct: float = Field(default=15.0, gt=0, le=60)


@router.get("/strategy-presets")
def strategy_presets(_: User = Depends(current_user)):
    return [{"name": n, "legs": [{"side": s, "opt": o, "offset": k} for s, o, k in legs]} for n, legs in _payoff.PRESETS.items()]


@router.post("/analyze")
def analyze(body: AnalyzeIn, _: User = Depends(current_user)):
    legs = [l.model_dump() for l in body.legs]
    out = _payoff.payoff(legs, body.spot, body.span_pct)
    out.update(_payoff.greeks(legs, body.spot, body.on or _date.today(), body.iv_shift))
    return out
