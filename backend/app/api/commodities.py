"""Home > Commodities, laid out like the SAHI app's tab: top traded commodities, live market trends, the commodity scalper and option
chain cards, commodity categories, the most traded futures, and the chart of one commodity (price, open interest, change in open
interest, ATM straddle). Every number is a live SAHI quote or SAHI candles; nothing is simulated."""
from datetime import date, datetime, timedelta
from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.analytics import chain_analytics as ca
from app.api.deps import current_user
from app.api.market import INDEX_BY_KEY, INDICES, quote_dict, trend_label
from app.database.session import get_db
from app.market_data import sahi
from app.market_data.provider import ProviderError, rows_to_candles
from app.models import User
from app.models.market import Instrument
from app.trading import pricing

router = APIRouter(prefix="/api/market/commodity", tags=["commodities"])

TOP = ["CRUDEOILM", "CRUDEOIL", "GOLDM", "NATGASMINI", "SILVERM", "NATURALGAS"]           # Top Traded Commodity
TREND_INDICES = ["NIFTY50", "SENSEX"]                                                      # Live Market Trends: two indices,
TREND_COMMODITIES = ["CRUDEOILM", "NATGASMINI", "GOLDM", "SILVERM"]                        # then four commodities
MORE_TRENDS = ["CRUDEOIL", "NATURALGAS", "GOLD", "SILVER", "COPPER", "ALUMINIUM", "ZINC", "NICKEL", "ELECDMBL"]   # "View all"
# Commodity Scalper / Option Chain cards: (our underlying, its exchange, the venue the card names); NSE's crude oil is CRUDEOILNSE
DERIVATIVES = [("CRUDEOILM", "MCX", "MCX"), ("NATGASMINI", "MCX", "MCX"), ("GOLDM", "MCX", "MCX"), ("SILVERM", "MCX", "MCX"),
               ("CRUDEOIL", "MCX", "MCX"), ("NATURALGAS", "MCX", "MCX"), ("CRUDEOILNSE", "NCOM", "NSE")]
# key, label, the commodity whose nearest future gives the category's % change, the commodities the category lists
CATEGORIES = [
    ("crudeoil", "Crude Oil", "CRUDEOIL", ["CRUDEOIL", "CRUDEOILM"]),
    ("naturalgas", "Natural Gas", "NATURALGAS", ["NATURALGAS", "NATGASMINI"]),
    ("gold", "Gold", "GOLD", ["GOLD", "GOLDM", "GOLDPETAL", "GOLDGUINEA", "GOLDTEN"]),
    ("silver", "Silver", "SILVER", ["SILVER", "SILVERM", "SILVERMIC"]),
    ("copper", "Copper", "COPPER", ["COPPER"]),
    ("aluminium", "Aluminium", "ALUMINIUM", ["ALUMINIUM", "ALUMINI"]),
    ("zinc", "Zinc", "ZINC", ["ZINC", "ZINCMINI"]),
    ("electricity", "Electricity", "ELECDMBL", ["ELECDMBL"]),
    ("nickel", "Nickel", "NICKEL", ["NICKEL"]),
    ("lead", "Lead", "LEAD", ["LEAD", "LEADMINI"]),
    ("steel", "Steel", "STEELREBAR", ["STEELREBAR"]),
]
TOP_FUTURES = 6
EMPTY = {"ltp": None, "prev_close": None, "change": None, "pct": None, "volume": None}


def _futures(db: Session) -> dict[str, list[Instrument]]:
    """Every live MCX future, by commodity, nearest expiry first."""
    today = datetime.now(pricing.IST).date()
    rows = db.scalars(select(Instrument).where(Instrument.exchange == "MCX", Instrument.instrument_type == "FUT",
                                               Instrument.expiry >= today, Instrument.token != "")
                      .order_by(Instrument.underlying, Instrument.expiry))
    out: dict[str, list[Instrument]] = {}
    for f in rows:
        out.setdefault(f.underlying or "", []).append(f)
    return out


def _nth(futs: dict[str, list[Instrument]], u: str, n: int) -> Instrument | None:
    """The commodity's n-th future (0 = near month, 1 = next, 2 = far); its farthest when it lists fewer."""
    lst = futs.get(u) or []
    return lst[min(n, len(lst) - 1)] if lst else None


def _row(u: str, f: Instrument, quotes: dict) -> dict:
    q = quotes.get((f.exchange, f.token))
    return {"symbol": u, "exchange": "MCX", "feed_exchange": f.exchange, "token": f.token, "instrument_id": f.id, "contract": f.symbol,
            "expiry": f.expiry.isoformat() if f.expiry else None, "lot_size": f.lot_size, **(quote_dict(q) if q else EMPTY)}


@router.get("/home")
def home(expiry: int = Query(0, ge=0, le=2, description="Top Traded Commodity: 0 near month, 1 next, 2 far"),
         fut_expiry: int | None = Query(None, ge=0, le=2, description="Top Traded Commodity Futures: only this month; omit for all"),
         _: User = Depends(current_user), db: Session = Depends(get_db)):
    futs = _futures(db)
    idx = [(k, *INDEX_BY_KEY[k]) for k in TREND_INDICES if k in INDEX_BY_KEY]
    idx += [(k, name, ex, tok) for k, name, ex, tok in INDICES if k not in TREND_INDICES]
    specs = [(f.exchange, f.token) for lst in futs.values() for f in lst] + [(ex, tok) for _k, _n, ex, tok in idx]
    try:
        quotes = pricing.get_quotes(specs) if specs else {}
    except pricing.PriceUnavailable as e:
        raise HTTPException(503, f"Market data unavailable: {e}")

    top = [_row(u, f, quotes) for u in TOP if (f := _nth(futs, u, expiry))]

    def index_tiles(keys: list[str]) -> list[dict]:
        out = []
        for key, _name, ex, tok in idx:
            q = quotes.get((ex, tok))
            if key in keys and q:
                out.append({"key": key, "symbol": key, "exchange": ex, "feed_exchange": ex, "token": tok, "kind": "index", **quote_dict(q),
                            "trend": trend_label(float(q.pct))})
        return sorted(out, key=lambda t: keys.index(t["key"]))

    def commodity_tiles(names: list[str]) -> list[dict]:
        out = []
        for u in names:
            f = _nth(futs, u, 0)
            q = quotes.get((f.exchange, f.token)) if f else None
            if q:
                out.append({"key": u, **_row(u, f, quotes), "kind": "commodity", "trend": trend_label(float(q.pct))})
        return out

    trends = index_tiles(TREND_INDICES) + commodity_tiles(TREND_COMMODITIES)
    other_idx = [k for k, *_r in idx if k not in TREND_INDICES]
    trends_all = trends + index_tiles(other_idx) + commodity_tiles(MORE_TRENDS)

    categories = []
    for key, label, lead, members in CATEGORIES:
        listed = [u for u in members if futs.get(u)]
        f = _nth(futs, lead, 0) or (_nth(futs, listed[0], 0) if listed else None)
        if f is None:
            continue
        categories.append({"key": key, "label": label, **_row(f.underlying or lead, f, quotes),
                           "members": [_row(u, _nth(futs, u, 0), quotes) for u in listed]})

    pool = []
    for u, lst in futs.items():
        for i, f in enumerate(lst):
            if fut_expiry is None or i == fut_expiry:
                pool.append(_row(u, f, quotes))
    most = sorted((r for r in pool if r["volume"]), key=lambda r: -r["volume"])[:TOP_FUTURES]

    have_options = set(db.execute(select(Instrument.underlying, Instrument.exchange).where(
        Instrument.exchange.in_(["MCX", "NCOM"]), Instrument.instrument_type == "OPT", Instrument.underlying.in_([u for u, _e, _v in DERIVATIVES]),
        Instrument.expiry >= datetime.now(pricing.IST).date(), Instrument.token != "").distinct()).all())
    derivs = [{"symbol": u, "exchange": ex, "venue": venue} for u, ex, venue in DERIVATIVES if (u, ex) in have_options]
    return {"market_open": pricing.is_market_open(exchange="MCX"), "top": top, "trends": trends, "trends_all": trends_all, "categories": categories,
            "futures": most, "scalper": derivs, "option_chain": derivs, "as_of": datetime.now(pricing.IST).isoformat()}


# ------------------------------------------------------------------ chart
PREV_TAIL = 9          # 5-minute candles of the previous session shown (faded) before today's, like the SAHI app (from 23:10)
LOOKBACK_DAYS = 6      # enough to reach the previous session over a weekend or a holiday


def _session_points(pts: list[tuple[int, float]]) -> tuple[list[tuple[int, float]], int | None, float | None]:
    """The last session's points with the tail of the one before it; (points, first time of the last session, last value before it)."""
    if not pts:
        return [], None, None
    last_day = pts[-1][0] // 86400
    today = [p for p in pts if p[0] // 86400 == last_day]
    before = [p for p in pts if p[0] // 86400 < last_day]
    return before[-PREV_TAIL:] + today, today[0][0], (before[-1][1] if before else None)


def _candles(f: Instrument, start: datetime, now: datetime) -> list[tuple[int, float]]:
    try:
        return [(c.time, c.close) for c in rows_to_candles(sahi.provider.get_candles(f.exchange, f.token, "5m", start, now))]
    except ProviderError:
        return []


@router.get("/{underlying}/chart")
def chart(underlying: str, kind: str = Query("price", pattern="^(price|oi|oi_change|straddle)$"),
          _: User = Depends(current_user), db: Session = Depends(get_db)):
    """5-minute points of the commodity's nearest future over its last session (and the end of the one before): its price, its open
    interest, the change of that OI from the previous session's close, or the ATM straddle (ATM call + put of the nearest option expiry)."""
    u = underlying.upper()
    f = _nth(_futures(db), u, 0)
    if f is None:
        raise HTTPException(404, f"{u} has no live future")
    now = datetime.now(pricing.IST).replace(tzinfo=None)
    start = now - timedelta(days=LOOKBACK_DAYS)
    out = {"underlying": u, "kind": kind, "contract": f.symbol, "exchange": f.exchange, "token": f.token}
    if kind == "price":
        pts, t0, ref = _session_points(_candles(f, start, now))
    elif kind in ("oi", "oi_change"):
        try:
            raw = sahi.provider.get_oi_history(f.exchange, f.token, "5m", start, now)
        except ProviderError as e:
            raise HTTPException(e.code if 400 <= e.code < 600 else 503, str(e))
        pts, t0, ref = _session_points([(ca.ist_epoch(p["time"]), float(p["oi"])) for p in raw])
        if kind == "oi_change" and ref is not None:
            pts = [(t, v - ref) for t, v in pts]
            ref = 0.0
        out["token"] = None                  # no live tick moves an OI line
    else:
        today = datetime.now(pricing.IST).date()
        opts = list(db.scalars(select(Instrument).where(Instrument.exchange == "MCX", Instrument.instrument_type == "OPT",
                                                        Instrument.underlying == u, Instrument.expiry >= today, Instrument.token != "")
                               .order_by(Instrument.expiry)))
        if not opts:
            raise HTTPException(404, f"{u} has no options")
        expiry: date = opts[0].expiry
        legs = [o for o in opts if o.expiry == expiry]
        try:
            q = pricing.get_quotes([(f.exchange, f.token)]).get((f.exchange, f.token))
        except pricing.PriceUnavailable:
            q = None
        price = _candles(f, start, now)
        ref_px = Decimal(str(price[-1][1])) if price else (q.ltp if q else None)
        if ref_px is None:
            raise HTTPException(503, "Market data unavailable: no price for the ATM strike")
        atm = min({o.strike for o in legs}, key=lambda k: abs(k - ref_px))
        ce = next((o for o in legs if o.strike == atm and o.option_type == "CE"), None)
        pe = next((o for o in legs if o.strike == atm and o.option_type == "PE"), None)
        if ce is None or pe is None:
            raise HTTPException(404, "No ATM call and put")
        ce_pts, pe_pts = _candles(ce, start, now), _candles(pe, start, now)
        a, b = ca.Series(ce_pts), ca.Series(pe_pts)
        both = sorted({t for t, _v in ce_pts} | {t for t, _v in pe_pts})
        summed = [(t, round(x + y, 2)) for t in both if (x := a.at(t)) is not None and (y := b.at(t)) is not None]
        pts, t0, ref = _session_points(summed)
        out.update({"token": None, "atm_strike": str(atm), "expiry": expiry.isoformat()})
    out.update({"points": [{"t": t, "v": v} for t, v in pts], "session_start": t0, "prev_close": ref})
    return out
