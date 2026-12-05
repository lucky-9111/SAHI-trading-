"""Options analytics of an underlying and expiry: summary (LTP, future, OI support / resistance, max pain, India VIX, ATM IV),
open interest by strike, change in OI, and the ATM straddle / PCR / ATM IV through time.

The summary is quick (quotes only). The history needs the broker's OI history and candles of 11 strikes (~25 candle
calls the first time, two a second), so it is a separate request, cached for two minutes per underlying and expiry."""
import threading
import time
from datetime import date, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.analytics import chain_analytics as ca
from app.api.deps import current_user
from app.api.derivatives import COMMODITY_EXCHANGES, INDEX_UNDERLYINGS, _contracts, atm_reference, future_for, option_quotes
from app.api.market import INDEX_BY_KEY, INDIA_VIX
from app.database.session import get_db
from app.market_data import sahi
from app.market_data.provider import ProviderError, rows_to_candles
from app.models import User
from app.models.market import Instrument
from app.trading import pricing

router = APIRouter(prefix="/api/derivatives", tags=["analytics"])
WINDOW = 5                       # strikes on each side of ATM: 11 strikes, like the broker's analytics
VIX = INDIA_VIX                  # (exchange, SAHI id) of India VIX
HISTORY_TTL = 120.0
LOOKBACK_DAYS = 4                # covers a weekend / holiday back to the previous session
SPAN_MINUTES = 24 * 60 + 35      # charts show the last 24 h 35 min (previous day 14:55 -> today 15:30)

_hist_cache: dict[tuple[str, date], tuple[float, dict]] = {}
_hist_locks: dict[tuple[str, date], threading.Lock] = {}


def _spot_spec(db: Session, u: str, expiry: date | None = None) -> tuple[str, str]:
    """The underlying price the analytics use: the index, the NSE stock, or for a commodity the future that expiry's options are on."""
    if _contracts(db, u, "FUT", COMMODITY_EXCHANGES):
        f = future_for(db, u, expiry or date.today())
        if f is not None and f.token:
            return f.exchange, f.token
    if u in INDEX_UNDERLYINGS:
        _n, ex, tok = INDEX_BY_KEY[INDEX_UNDERLYINGS[u]]
        return ex, tok
    eq = db.scalar(select(Instrument).where(Instrument.exchange == "NSE", Instrument.symbol == u, Instrument.instrument_type == "EQ"))
    if not eq:
        raise HTTPException(404, f"{u} has no cash market")
    return eq.exchange, eq.token


def _expiry_contracts(db: Session, u: str, expiry: date) -> list[Instrument]:
    cs = [c for c in _contracts(db, u, "OPT") if c.expiry == expiry]
    if not cs:
        raise HTTPException(404, "No option contracts for this expiry")
    return cs


SR_SIDE = 2                      # OI support / resistance: the biggest put / call OI within ATM +/- 2 strikes


def _window(contracts: list[Instrument], ref: float | None, side: int) -> tuple[float | None, list]:
    """(ATM strike, strikes within `side` of it). ref = the ATM reference price (future, else spot)."""
    strikes = sorted({c.strike for c in contracts})
    spot = ref
    if spot is None:
        mid = len(strikes) // 2
        return None, strikes[max(0, mid - side): mid + side + 1]
    atm = min(strikes, key=lambda k: abs(float(k) - spot))
    i = strikes.index(atm)
    return float(atm), strikes[max(0, i - side): i + side + 1]


def _pct(q) -> float | None:
    return float(q.pct) if q is not None else None


@router.get("/{underlying}/analytics")
def summary(underlying: str, expiry: date = Query(...), _: User = Depends(current_user), db: Session = Depends(get_db)):
    u = underlying.upper()
    contracts = _expiry_contracts(db, u, expiry)
    sp = _spot_spec(db, u, expiry)
    fut = future_for(db, u, expiry)
    try:
        q = pricing.get_quotes([sp, VIX] + ([(fut.exchange, fut.token)] if fut else []))
    except pricing.PriceUnavailable as e:
        raise HTTPException(503, f"Market data unavailable: {e}")
    spot_q, vix_q = q.get(sp), q.get(VIX)
    spot = float(spot_q.ltp) if spot_q else None
    fut_px = q[(fut.exchange, fut.token)].ltp if fut and (fut.exchange, fut.token) in q else None
    ref = float(fut_px) if fut_px else spot
    atm, near = _window(contracts, ref, WINDOW)
    shown = [c for c in contracts if c.strike in near]
    oq, ivs = option_quotes(db, u, expiry, shown)        # SAHI's option chain: OI and implied volatility of every leg
    by = {(c.strike, c.option_type): oq.get((c.exchange, c.token)) for c in shown}
    iv_by = {(c.strike, c.option_type): ivs.get((c.exchange, c.token)) for c in shown}
    oi_of = lambda k, t: (by.get((k, t)).oi if by.get((k, t)) else 0)  # noqa: E731
    rows = [{"strike": float(k), "call_oi": oi_of(k, "CE"), "put_oi": oi_of(k, "PE")} for k in near]
    tc, tp = sum(r["call_oi"] for r in rows), sum(r["put_oi"] for r in rows)
    ai = next((i for i, r in enumerate(rows) if r["strike"] == atm), len(rows) // 2)
    band = rows[max(0, ai - SR_SIDE): ai + SR_SIDE + 1]
    resistance = max(band, key=lambda r: r["call_oi"])["strike"] if any(r["call_oi"] for r in band) else None
    support = max(band, key=lambda r: r["put_oi"])["strike"] if any(r["put_oi"] for r in band) else None
    atm_k = next((k for k in near if float(k) == atm), None)
    ce, pe = by.get((atm_k, "CE")), by.get((atm_k, "PE"))
    # ATM IV: the broker's own implied volatility of the ATM call and put; our Black-Scholes estimate when it sends none
    broker_ivs = [v for v in (iv_by.get((atm_k, "CE")), iv_by.get((atm_k, "PE"))) if v]
    now_ist = (datetime.now(pricing.IST).replace(tzinfo=None) - datetime(1970, 1, 1)).total_seconds()
    iv = round(sum(broker_ivs) / len(broker_ivs), 2) if broker_ivs else (
        ca.atm_iv(spot, atm, float(ce.ltp) if ce else None, float(pe.ltp) if pe else None, ca.years_to_expiry(expiry, now_ist)) if atm else None)
    return {
        "underlying": u, "expiry": expiry.isoformat(),
        "spot": {"ltp": spot, "pct": _pct(spot_q)},
        "future": float(q[(fut.exchange, fut.token)].ltp) if fut and (fut.exchange, fut.token) in q else None,
        "vix": {"ltp": float(vix_q.ltp), "pct": _pct(vix_q)} if vix_q else None,
        "atm_strike": atm, "atm_iv": iv,
        "max_pain": ca.max_pain([(r["strike"], r["call_oi"], r["put_oi"]) for r in rows]),
        "oi_support": support, "oi_resistance": resistance,
        "rows": rows, "total_call_oi": tc, "total_put_oi": tp, "pcr": round(tp / tc, 2) if tc else None, "strikes": len(rows),
    }


def _build_history(db: Session, u: str, expiry: date) -> dict:
    contracts = _expiry_contracts(db, u, expiry)
    sp = _spot_spec(db, u, expiry)
    spot_q = pricing.get_quotes([sp]).get(sp)
    ref = atm_reference(db, u, expiry, spot_q.ltp if spot_q else None)
    atm, near = _window(contracts, float(ref) if ref is not None else None, WINDOW)
    now = datetime.now(pricing.IST).replace(tzinfo=None)
    start = now - timedelta(days=LOOKBACK_DAYS)
    near_cs = sorted((c for c in contracts if c.strike in near), key=lambda c: (c.strike, c.option_type))

    def candles(ex: str, tok: str):
        try:
            return rows_to_candles(sahi.provider.get_candles(ex, tok, "5m", start, now))
        except ProviderError:
            return []

    price = candles(*sp)
    if not price:
        raise HTTPException(503, "Market data unavailable: no price history for the underlying")
    atm_k = next((k for k in near if float(k) == atm), None)
    atm_ce = next((c for c in near_cs if c.strike == atm_k and c.option_type == "CE"), None)
    atm_pe = next((c for c in near_cs if c.strike == atm_k and c.option_type == "PE"), None)
    ce = ca.Series([(c.time, c.close) for c in candles(atm_ce.exchange, atm_ce.token)]) if atm_ce else ca.Series([])
    pe = ca.Series([(c.time, c.close) for c in candles(atm_pe.exchange, atm_pe.token)]) if atm_pe else ca.Series([])

    oi_series: dict[tuple, ca.Series] = {}
    for c in near_cs:
        try:
            pts = sahi.provider.get_oi_history(c.exchange, c.token, "5m", start, now)
        except ProviderError:
            continue
        if pts:
            oi_series[(c.strike, c.option_type)] = ca.Series([(ca.ist_epoch(p["time"]), float(p["oi"])) for p in pts if p.get("oi") is not None])

    last_t = price[-1].time
    times = [c.time for c in price if c.time >= last_t - SPAN_MINUTES * 60]
    spot_s = ca.Series([(c.time, c.close) for c in price])
    straddle, iv = [], []
    for t in times:
        a, b = ce.at(t), pe.at(t)
        if a is None or b is None:
            continue
        straddle.append((t, round(a + b, 2)))
        v = ca.atm_iv(spot_s.at(t), atm, a, b, ca.years_to_expiry(expiry, t)) if atm else None
        if v is not None:
            iv.append((t, v))
    keys = [k for k in near if (k, "CE") in oi_series and (k, "PE") in oi_series]
    calls = [oi_series[(k, "CE")] for k in keys]
    puts = [oi_series[(k, "PE")] for k in keys]
    pcr = ca.pcr_series(calls, puts, times)

    session_start = (last_t // 86400) * 86400 + 9 * 3600 + (0 if sp[0] in COMMODITY_EXCHANGES else 15 * 60)    # commodities open 09:00
    def rows_for(fn) -> list[dict]:
        out = []
        for k in near:
            c, p = oi_series.get((k, "CE")), oi_series.get((k, "PE"))
            out.append({"strike": float(k), "call": fn(c) if c else None, "put": fn(p) if p else None})
        return out

    changes = {}
    for n in ca.CHANGE_WINDOWS:
        rows = rows_for(lambda s, n=n: ca.oi_change(s, n))
        cs, ps = sum(r["call"] or 0 for r in rows), sum(r["put"] or 0 for r in rows)
        then = ca.pcr_series(calls, puts, [max(s.t[-1] for s in calls) - n * 60]) if calls else []
        changes[str(n)] = {"rows": rows, "call": cs, "put": ps,
                           "pcr_change": round(pcr[-1][1] - then[0][1], 2) if pcr and then else None}
    return {
        "underlying": u, "expiry": expiry.isoformat(), "atm_strike": atm, "strikes": len(near),
        "price": [{"t": c.time, "v": c.close} for c in price if c.time >= times[0]] if times else [],
        "straddle": [{"t": t, "v": v} for t, v in straddle], "atm_iv": [{"t": t, "v": v} for t, v in iv],
        "pcr": [{"t": t, "v": v} for t, v in pcr],
        "oi_change": changes, "day_change": rows_for(lambda s: ca.day_change(s, session_start)),
    }


@router.get("/{underlying}/analytics/history")
def history(underlying: str, expiry: date = Query(...), _: User = Depends(current_user), db: Session = Depends(get_db)):
    u = underlying.upper()
    key = (u, expiry)
    hit = _hist_cache.get(key)
    if hit and time.time() - hit[0] <= HISTORY_TTL:
        return hit[1]
    lock = _hist_locks.setdefault(key, threading.Lock())
    with lock:                                   # one build at a time per underlying + expiry; the others wait for it
        hit = _hist_cache.get(key)
        if hit and time.time() - hit[0] <= HISTORY_TTL:
            return hit[1]
        try:
            data = _build_history(db, u, expiry)
        except pricing.PriceUnavailable as e:
            raise HTTPException(503, f"Market data unavailable: {e}")
        if len(_hist_cache) > 50:
            _hist_cache.clear()
        _hist_cache[key] = (time.time(), data)
        return data
