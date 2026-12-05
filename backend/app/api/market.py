import time
from datetime import datetime
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import current_user
from app.database.session import get_db
from app.market_data import sahi, sectors
from app.market_data.indices import INDEX_BY_KEY, INDIA_VIX, INDICES  # noqa: F401  (INDIA_VIX re-exported for the analytics)
from app.market_data.provider import ProviderError, rows_to_candles, timeframe_spec, window_for
from app.models import User
from app.models.market import Instrument
from app.trading import pricing

router = APIRouter(prefix="/api/market", tags=["market"])

LISTS = {
    "popular": ["RELIANCE", "TCS", "INFY", "HDFCBANK", "ICICIBANK", "SBIN", "ITC", "LT", "BHARTIARTL",
                "AXISBANK", "KOTAKBANK", "HINDUNILVR", "TATAMOTORS", "MARUTI", "SUNPHARMA", "WIPRO"],
    "etfs": ["NIFTYBEES", "SETFNIF50", "NIFTYIETF", "HDFCNIFTY", "BANKBEES", "SETFNIFBK", "BANKIETF", "PSUBNKBEES", "JUNIORBEES",
             "ITBEES", "LIQUIDBEES", "LIQUIDIETF", "GOLDBEES", "HDFCGOLD", "GOLDIETF", "SILVERBEES", "SILVERIETF", "HDFCSILVER"],
}


def trend_label(pct: float) -> str:
    """Based only on today's % change vs previous close."""
    if pct >= 1.5:
        return "Strong uptrend"
    if pct >= 0.25:
        return "Uptrend"
    if pct <= -1.5:
        return "Strong downtrend"
    if pct <= -0.25:
        return "Downtrend"
    return "Sideways"


def quote_dict(q: pricing.Quote) -> dict:
    return {"ltp": str(q.ltp), "prev_close": str(q.prev_close), "change": str(q.change), "pct": str(q.pct),
            "volume": q.volume}


def stock_rows(db: Session, symbols: list[str]) -> list[dict]:
    insts = db.scalars(select(Instrument).where(Instrument.exchange == "NSE", Instrument.instrument_type == "EQ",
                                                Instrument.symbol.in_(symbols))).all()
    by_sym = {i.symbol: i for i in insts}
    ordered = [by_sym[s] for s in symbols if s in by_sym]
    try:
        quotes = pricing.get_quotes([(i.exchange, i.token) for i in ordered])
    except pricing.PriceUnavailable as e:
        raise HTTPException(503, f"Market data unavailable: {e}")
    rows = []
    for i in ordered:
        q = quotes.get((i.exchange, i.token))
        info = sectors.info(i.symbol)
        rows.append({"symbol": i.symbol, "exchange": i.exchange, "token": i.token, "instrument_id": i.id,
                     "name": info[0] if info else None,
                     **(quote_dict(q) if q else {"ltp": None, "prev_close": None, "change": None, "pct": None,
                                                  "volume": None})})
    return rows


@router.get("/status")
def status(_: User = Depends(current_user)):
    return sahi.provider.status()


@router.get("/sessions")
def sessions(_: User = Depends(current_user)):
    """Market status per exchange (OPEN / PRE_OPEN / POST_CLOSE / CLOSED / WEEKEND / HOLIDAY) from the backend clock and the exchange
    calendar. The app's order execution uses exactly this; the browser clock is never consulted."""
    from app.trading import market_status

    rows = market_status.all_statuses()
    return {"server_time": rows[0].server_time.isoformat(), "exchanges": [r.as_dict() for r in rows]}


@router.get("/overview")
def overview(_: User = Depends(current_user)):
    """Index cards + trend labels. Every number comes from the provider; nothing is simulated."""
    try:
        quotes = pricing.get_quotes([(e, t) for _, _, e, t in INDICES])
    except pricing.PriceUnavailable as e:
        raise HTTPException(503, f"Market data unavailable: {e}")
    rows = []
    for key, name, ex, tok in INDICES:
        q = quotes.get((ex, tok))
        if q:
            rows.append({"key": key, "name": name, "exchange": ex, "token": tok, **quote_dict(q),
                         "trend": trend_label(float(q.pct))})
    return {"indices": rows, "market_open": pricing.is_market_open(),
            "as_of": datetime.now(pricing.IST).isoformat(), "status": sahi.provider.status()}


@router.get("/quote/{symbol}")
def one_quote(symbol: str, exchange: str = "NSE", _: User = Depends(current_user), db: Session = Depends(get_db)):
    rows = stock_rows_for(db, symbol.upper(), exchange.upper())
    return rows


def stock_rows_for(db: Session, symbol: str, exchange: str) -> dict:
    inst = db.scalar(select(Instrument).where(Instrument.exchange == exchange, Instrument.symbol == symbol,
                                              Instrument.instrument_type == "EQ"))
    if not inst:
        raise HTTPException(404, "Unknown instrument")
    try:
        q = pricing.get_quotes([(inst.exchange, inst.token)]).get((inst.exchange, inst.token))
    except pricing.PriceUnavailable as e:
        raise HTTPException(503, f"Market data unavailable: {e}")
    i = sectors.info(inst.symbol)
    return {"symbol": inst.symbol, "exchange": inst.exchange, "token": inst.token, "instrument_id": inst.id,
            "name": i[0] if i else None,
            **(quote_dict(q) if q else {"ltp": None, "prev_close": None, "change": None, "pct": None, "volume": None})}


# Index names on the trade page (NIFTY, BANKNIFTY...) -> the index key of the quote API
TRADE_INDEX = {"NIFTY": "NIFTY50", "BANKNIFTY": "BANKNIFTY", "FINNIFTY": "FINNIFTY", "MIDCPNIFTY": "MIDCPNIFTY", "SENSEX": "SENSEX"}


SNAPSHOT_TTL = 2.0
SNAPSHOT_STALE_MAX = 30.0
_snap_cache: dict[tuple[str, str], tuple[float, dict]] = {}


def _full_row(ex: str, token: str) -> dict | None:
    """The broker's full quote row (paise), cached 2 s: every open stock page polls it and SAHI allows one quote call a second."""
    hit = _snap_cache.get((ex, token))
    if hit and time.time() - hit[0] <= SNAPSHOT_TTL:
        return hit[1]
    try:
        row = sahi.provider.quotes([token]).get(token)
    except ProviderError:
        if hit and time.time() - hit[0] <= SNAPSHOT_STALE_MAX:   # a busy broker: a few seconds old beats an error
            return hit[1]
        raise
    if row:
        _snap_cache[(ex, token)] = (time.time(), row)
    return row


def _num(v) -> float | None:
    """Integer paise -> rupees; 0 / missing (no trade yet, no circuit for an index) -> None."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return round(f / 100, 2) if f > 0 else None


def _depth_levels(rows) -> list[dict]:
    """The best 5 levels of one side, padded with empty levels."""
    rows = list(rows or [])[:5]
    out = []
    for lv in rows + [{}] * (5 - len(rows)):
        p = _num(lv.get("price"))
        out.append({"price": p, "qty": int(lv.get("qty") or 0) if p else 0, "orders": int(lv.get("num_orders") or 0) if p else 0})
    return out


@router.get("/snapshot/{symbol}")
def snapshot(symbol: str, exchange: str = "NSE", _: User = Depends(current_user), db: Session = Depends(get_db)):
    """Market depth (best 5 bids / offers with total buy / sell quantity) and the live snapshot (day and 52-week range, open,
    previous close, volume, average price, circuit limits, open interest) of a stock, future, option or index.
    Straight from the broker's FULL quote; a field the broker did not send is null."""
    sym, ex = symbol.upper(), exchange.upper()
    if sym in TRADE_INDEX or sym in INDEX_BY_KEY:
        _name, ex, token = INDEX_BY_KEY[TRADE_INDEX.get(sym, sym)]
        is_index = True
    else:
        inst = db.scalar(select(Instrument).where(Instrument.exchange == ex, Instrument.symbol == sym)
                         .order_by(Instrument.instrument_type != "EQ"))
        if not inst:
            raise HTTPException(404, "Unknown instrument")
        ex, token, is_index = inst.exchange, inst.token, False
    try:
        row = _full_row(ex, str(token))
    except ProviderError as e:
        raise HTTPException(503, f"Market data unavailable: {e}")
    if not row:
        raise HTTPException(503, "Market data unavailable: no quote returned")
    return {
        "symbol": sym, "exchange": ex, "is_index": is_index,
        "ltp": _num(row.get("last_trade_price")), "open": _num(row.get("open_price")), "high": _num(row.get("high_price")),
        "low": _num(row.get("low_price")), "prev_close": _num(row.get("prev_close_price")),
        "week52_high": _num(row.get("yearly_high")), "week52_low": _num(row.get("yearly_low")),
        "volume": int(row.get("volume_today") or 0), "avg_price": _num(row.get("average_price")),
        "upper_circuit": _num(row.get("dpr_upper")), "lower_circuit": _num(row.get("dpr_lower")),
        "oi": int(row.get("open_interest") or 0),
        "total_buy_qty": int(row.get("total_buy_qty") or 0), "total_sell_qty": int(row.get("total_sell_qty") or 0),
        "bids": [] if is_index else _depth_levels(row.get("best_buys")), "asks": [] if is_index else _depth_levels(row.get("best_sells")),
        "as_of": datetime.now(pricing.IST).isoformat(),
    }


@router.get("/similar/{symbol}")
def similar(symbol: str, _: User = Depends(current_user), db: Session = Depends(get_db)):
    """Other stocks of the same industry with live quotes ("Similar Stocks" on the stock page)."""
    i = sectors.info(symbol)
    if not i:
        return {"symbol": symbol.upper(), "name": None, "full_name": None, "industry": None, "items": []}
    rows = stock_rows(db, sectors.peers(symbol))
    for r in rows:
        r["name"] = sectors.info(r["symbol"])[0]
    return {"symbol": symbol.upper(), "name": i[0], "full_name": i[1], "industry": i[2], "items": rows}


def _nearest_futures(db: Session, underlyings: list[str], exchange: str) -> list[tuple[str, Instrument]]:
    today = datetime.now(pricing.IST).date()
    out = []
    for u in underlyings:
        f = db.scalar(select(Instrument).where(Instrument.exchange == exchange, Instrument.instrument_type == "FUT",
                                               Instrument.underlying == u, Instrument.expiry >= today).order_by(Instrument.expiry))
        if f:
            out.append((u, f))
    return out


def _future_rows(db: Session, pairs: list[tuple[str, Instrument]], link_exchange: str | None = None) -> list[dict]:
    if not pairs:
        return []
    try:
        quotes = pricing.get_quotes([(f.exchange, f.token) for _, f in pairs])
    except pricing.PriceUnavailable as e:
        raise HTTPException(503, f"Market data unavailable: {e}")
    empty = {"ltp": None, "prev_close": None, "change": None, "pct": None, "volume": None}
    rows = []
    for u, f in pairs:
        q = quotes.get((f.exchange, f.token))
        rows.append({"symbol": u, "exchange": link_exchange or f.exchange, "feed_exchange": f.exchange, "token": f.token,
                     "instrument_id": f.id, "contract": f.symbol,
                     "expiry": f.expiry.isoformat() if f.expiry else None, "lot_size": f.lot_size,
                     **(quote_dict(q) if q else empty)})
    return rows


@router.get("/commodities")
def commodities(_: User = Depends(current_user), db: Session = Depends(get_db)):
    """Nearest-expiry MCX future of every listed commodity, with its live quote."""
    from app.market_data.instrument_master import MCX_UNDERLYINGS

    order = ["GOLD", "GOLDM", "SILVER", "SILVERM", "CRUDEOIL", "CRUDEOILM", "NATURALGAS", "COPPER", "ZINC", "ALUMINIUM", "LEAD", "NICKEL"]
    names = order + sorted(MCX_UNDERLYINGS - set(order))
    return {"items": _future_rows(db, _nearest_futures(db, names, "MCX")),
            "market_open": pricing.is_market_open(exchange="MCX")}


FNO_INDEX = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"]


@router.get("/fno")
def fno(_: User = Depends(current_user), db: Session = Depends(get_db)):
    """Nearest-expiry futures of the four indices and the popular F&O stocks, with live quotes."""
    stocks = [s for s in LISTS["popular"] if db.scalar(select(Instrument.id).where(
        Instrument.exchange == "NFO", Instrument.instrument_type == "FUT", Instrument.underlying == s).limit(1))]
    return {"indices": _future_rows(db, _nearest_futures(db, FNO_INDEX, "NFO"), "NSE"),
            "stocks": _future_rows(db, _nearest_futures(db, stocks, "NFO"), "NSE"),
            "market_open": pricing.is_market_open()}


@router.get("/ticks")
def ticks(s: str = Query(..., description="comma separated EXCHANGE:TOKEN, e.g. NSE:2885,MCX:575691"),
          _: User = Depends(current_user)):
    """Latest pushed price of each token, read from memory (no broker call). The browser prefers the /ws/ticks websocket; this is its fallback.
    Asking for a token keeps it subscribed for a couple of minutes."""
    from app.live import runtime

    specs = []
    for part in s.split(",")[:60]:
        ex, _, tok = part.partition(":")
        if ex and tok.isalnum():
            specs.append((ex.upper(), tok))
    runtime.touch(specs)
    out = {}
    for ex, tok in specs:
        t = runtime.store.get(ex, tok)
        if t is not None:
            out[f"{ex}:{tok}"] = {"ltp": t.ltp, "age": round(runtime.store.age(ex, tok) or 0.0, 1), "ts": int(t.exchange_ts.timestamp() * 1000),
                                  "state": runtime.store.state(ex, tok)}
    pl = runtime.pipeline
    return {"ticks": out, "feed": pl.feed_status() if pl else {"state": "closed", "last_tick_age_s": None},
            "as_of": datetime.now(pricing.IST).isoformat()}


@router.get("/lists/{name}")
def market_list(name: str, _: User = Depends(current_user), db: Session = Depends(get_db)):
    if name not in LISTS:
        raise HTTPException(404, "Unknown list")
    return {"name": name, "items": stock_rows(db, LISTS[name]), "market_open": pricing.is_market_open()}


# Stock scanners (Watchlist > Stock Scanners). NIFTY 50 as listed in 2026 (TATAMOTORS / TMPV: whichever the scrip master has);
# "top200" is every larger stock this app knows the company name of (sectors.STOCKS).
NIFTY50 = ["ADANIENT", "ADANIPORTS", "APOLLOHOSP", "ASIANPAINT", "AXISBANK", "BAJAJ-AUTO", "BAJFINANCE", "BAJAJFINSV", "BEL",
           "BHARTIARTL", "CIPLA", "COALINDIA", "DRREDDY", "EICHERMOT", "ETERNAL", "GRASIM", "HCLTECH", "HDFCBANK", "HDFCLIFE",
           "HINDALCO", "HINDUNILVR", "ICICIBANK", "INDIGO", "INFY", "ITC", "JIOFIN", "JSWSTEEL", "KOTAKBANK", "LT", "M&M", "MARUTI",
           "MAXHEALTH", "NESTLEIND", "NTPC", "ONGC", "POWERGRID", "RELIANCE", "SBILIFE", "SBIN", "SHRIRAMFIN", "SUNPHARMA",
           "TATACONSUM", "TMPV", "TATAMOTORS", "TATASTEEL", "TCS", "TECHM", "TITAN", "TRENT", "ULTRACEMCO", "WIPRO"]
SCAN_UNIVERSES = {"nifty50": NIFTY50, "top200": list(sectors.STOCKS)}
SCAN_TTL = 20.0
SCAN_LIMIT = 25
_scan_cache: dict[str, tuple[float, list[dict]]] = {}


def scan(rows: list[dict], kind: str) -> list[dict]:
    """gainers: up the most today; losers: down the most; active: the most traded value (volume x price)."""
    priced = [r for r in rows if r["pct"] is not None and r["ltp"] is not None]
    if kind == "gainers":
        out = sorted((r for r in priced if float(r["pct"]) > 0), key=lambda r: -float(r["pct"]))
    elif kind == "losers":
        out = sorted((r for r in priced if float(r["pct"]) < 0), key=lambda r: float(r["pct"]))
    else:
        out = sorted((r for r in priced if r["volume"]), key=lambda r: -(r["volume"] * float(r["ltp"])))
    return out[:SCAN_LIMIT]


@router.get("/scanner/{kind}")
def scanner(kind: str, universe: str = "nifty50", _: User = Depends(current_user), db: Session = Depends(get_db)):
    if kind not in ("gainers", "losers", "active"):
        raise HTTPException(404, "Unknown scanner")
    if universe not in SCAN_UNIVERSES:
        raise HTTPException(404, "Unknown universe")
    hit = _scan_cache.get(universe)
    if hit and time.time() - hit[0] <= SCAN_TTL:
        rows = hit[1]
    else:
        rows = stock_rows(db, SCAN_UNIVERSES[universe])
        _scan_cache[universe] = (time.time(), rows)
    return {"kind": kind, "universe": universe, "items": scan(rows, kind), "market_open": pricing.is_market_open()}


@router.get("/recent")
def recent(items: str = Query(..., max_length=2000, description="comma separated EXCHANGE:SYMBOL, newest first"),
           _: User = Depends(current_user), db: Session = Depends(get_db)):
    """Rows for the Recently viewed list: stocks, indices (NIFTY, SENSEX...) and the nearest future of a commodity, in the order asked."""
    asked: list[tuple[str, str]] = []
    for part in items.split(",")[:20]:
        ex, _sep, sym = part.strip().partition(":")
        if ex and sym:
            asked.append((ex.upper(), sym.upper()))
    plan: list[tuple[dict, tuple[str, str]]] = []      # (row without quote, (feed exchange, token))
    for ex, sym in asked:
        key = TRADE_INDEX.get(sym, sym)
        if key in INDEX_BY_KEY:
            name, iex, tok = INDEX_BY_KEY[key]
            plan.append(({"symbol": sym, "exchange": iex, "token": tok, "instrument_id": -int(tok), "name": key, "kind": "index"}, (iex, tok)))
        elif ex in ("MCX", "NCOM", "NFO", "BFO"):
            fut = _nearest_futures(db, [sym], ex)
            if fut:
                f = fut[0][1]
                plan.append(({"symbol": sym, "exchange": ex, "token": f.token, "instrument_id": f.id, "name": None, "kind": "future",
                              "contract": f.symbol, "expiry": f.expiry.isoformat() if f.expiry else None}, (f.exchange, f.token)))
        else:
            inst = db.scalar(select(Instrument).where(Instrument.exchange == ex, Instrument.symbol == sym, Instrument.instrument_type == "EQ"))
            if inst:
                info = sectors.info(inst.symbol)
                plan.append(({"symbol": inst.symbol, "exchange": inst.exchange, "token": inst.token, "instrument_id": inst.id,
                              "name": info[0] if info else None, "kind": "stock"}, (inst.exchange, inst.token)))
    try:
        quotes = pricing.get_quotes([spec for _, spec in plan]) if plan else {}
    except pricing.PriceUnavailable:
        quotes = {}
    empty = {"ltp": None, "prev_close": None, "change": None, "pct": None, "volume": None}
    return {"items": [{**row, **(quote_dict(quotes[spec]) if spec in quotes else empty)} for row, spec in plan]}


@router.get("/candles")
def candles(symbol: str, timeframe: str = Query("15m"), exchange: str = "NSE",
            _: User = Depends(current_user), db: Session = Depends(get_db)):
    if timeframe_spec(timeframe) is None:
        raise HTTPException(422, "timeframe must be a listed interval (1m, 5m, 1h, 1d...) or N minutes like 7m (up to 375m)")
    if symbol.upper() in INDEX_BY_KEY:
        _name, ex, token = INDEX_BY_KEY[symbol.upper()]
        label = symbol.upper()
    else:
        inst = db.scalar(select(Instrument).where(
            Instrument.exchange == exchange.upper(), Instrument.symbol == symbol.upper(),
            Instrument.instrument_type.in_(["EQ", "FUT", "OPT"])))
        if not inst:
            raise HTTPException(404, "Unknown instrument")
        ex, token, label = inst.exchange, inst.token, inst.symbol
    now = datetime.now(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
    interval, start, end, rule = window_for(timeframe, now)
    try:
        rows = sahi.provider.get_candles(ex, token, interval, start, end)
    except ProviderError as e:
        raise HTTPException(e.code, str(e))
    data = rows_to_candles(rows, rule, "9h" if ex in ("MCX", "NCOM") else "9h15min")
    return {"symbol": label, "exchange": ex, "token": token, "timeframe": timeframe, "source": "SAHI Trade API",
            "candles": [c.__dict__ for c in data], "status": sahi.provider.status()}
