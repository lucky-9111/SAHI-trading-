"""Instrument master sync from SAHI's public scrip master CSV (no credentials; SAHI rebuilds it daily around 06:00 IST).

* `token` holds SAHI's ``instrument_id`` (the CSV's ``id``): every market-data call and the tick stream address instruments by it.
* `symbol` keeps the established format (RELIANCE, NIFTY29DEC26FUT, JIOFIN29DEC26217.5CE, GOLD04DEC26FUT) so URLs, orders and positions
  keep working; SAHI's own symbol goes to `trading_symbol`.
* Existing rows are matched on their natural key (stock: exchange + symbol; derivative: underlying + expiry + strike + option type) and
  updated in place, so nothing that references them breaks. A row of a synced kind that is missing from today's master gets an empty
  token: it is not tradable any more, and an id that might belong to another instrument must never be priced.
"""
import csv
import io
import logging
import urllib.request
from datetime import date, datetime
from decimal import Decimal, InvalidOperation

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models.market import Instrument

log = logging.getLogger(__name__)
SCRIP_MASTER_URL = "https://assets.sahi.com/external/instruments.csv"
SOURCE_KEY = "instrument_master_source"     # application_settings: which provider's ids the token column holds
SOURCE = "sahi"
DERIV_TYPES = {"FUTIDX": "FUT", "FUTSTK": "FUT", "OPTIDX": "OPT", "OPTSTK": "OPT"}

# MCX futures we list. A lot is stored in the unit the price is quoted in (SAHI lot x price multiplier, which can be a fraction), so
# price x quantity is always rupees: GOLD is quoted per 10 g and its 1 kg lot is 1 x 100 = 100 units; GOLDM 100 x 0.1 = 10;
# ALUMINIUM is quoted per kg and its 5 t lot is 5 x 1000 = 5000 units; CRUDEOIL is quoted per barrel and its lot is 100 barrels.
# Their options (OPTFUT: options on the future) are stored too, with the same lot rule.
MCX_UNDERLYINGS = {"GOLD", "GOLDM", "GOLDTEN", "GOLDGUINEA", "GOLDPETAL", "SILVER", "SILVERM", "SILVERMIC", "CRUDEOIL", "CRUDEOILM",
                   "NATURALGAS", "NATGASMINI", "COPPER", "ZINC", "ZINCMINI", "LEAD", "LEADMINI", "ALUMINIUM", "ALUMINI", "NICKEL",
                   "MENTHAOIL", "CARDAMOM", "COTTON", "ELECDMBL", "STEELREBAR"}
# NSE commodity derivatives (SAHI's NCOM segment) we list, under a name of their own so they never mix with the MCX contracts of the
# same commodity: NSE's CRUDEOIL is CRUDEOILNSE here (exchange NCOM). Same lot rule as MCX (lot x price multiplier: 1 x 100 barrels).
NCOM_UNDERLYINGS = {"CRUDEOIL": "CRUDEOILNSE"}


def download_scrip_master(url: str = SCRIP_MASTER_URL, timeout: int = 300) -> list[dict]:
    req = urllib.request.Request(url, headers={"User-Agent": "sahi-paper-trading"})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 (fixed https URL)
        text = r.read().decode("utf-8-sig")
    return list(csv.DictReader(io.StringIO(text, newline="")))


def _dec(v, default: str = "0") -> Decimal:
    try:
        return Decimal(str(v).strip() or default)
    except InvalidOperation:
        return Decimal(default)


def _expiry(v: str) -> date | None:
    try:
        return datetime.strptime(str(v).strip(), "%d-%m-%Y").date()
    except ValueError:
        return None


def _tick(r: dict) -> Decimal:
    t = _dec(r.get("tick_size"), "0.05")
    return (t if t > 0 else Decimal("0.05")).quantize(Decimal("0.0001"))


def strike_text(k: Decimal) -> str:
    """220.00 -> '220', 217.50 -> '217.5' (as in NIFTY29DEC2626000CE / JIOFIN29DEC26217.5CE)."""
    return format(k.normalize(), "f")


def canonical_symbol(underlying: str, expiry: date, itype: str, strike: Decimal | None = None, option_type: str | None = None) -> str:
    head = f"{underlying}{expiry.strftime('%d%b%y').upper()}"
    return head + ("FUT" if itype == "FUT" else f"{strike_text(strike)}{option_type}")


def _put(db: Session, existing: dict, key: tuple, new: dict, fields: dict) -> Instrument:
    inst = existing.get(key)
    if inst is None:
        inst = Instrument(**new)
        db.add(inst)
        existing[key] = inst
    for k, v in fields.items():
        setattr(inst, k, v)
    return inst


def _retire(rows: list[Instrument], seen: set[int]) -> int:
    """Clear the token of rows that are not in today's master (never priced on a possibly reused id)."""
    n = 0
    for inst in rows:
        if id(inst) not in seen and inst.token:
            inst.token = ""
            n += 1
    return n


def sync_nse_equities(db: Session, rows: list[dict]) -> int:
    """Upsert NSE cash-segment stocks and ETFs of the EQ series. Returns the number of rows processed."""
    current = list(db.scalars(select(Instrument).where(Instrument.exchange == "NSE", Instrument.instrument_type == "EQ")))
    existing = {("NSE", i.symbol): i for i in current}
    seen: set[int] = set()
    n = 0
    for r in rows:
        if r.get("segment") != "NSE" or r.get("instrument_type") not in ("STK", "ETF") or r.get("series") != "EQ":
            continue
        symbol = (r.get("symbol") or "").strip()
        if not symbol or not str(r.get("id", "")).strip().isdigit():
            continue
        inst = _put(db, existing, ("NSE", symbol), {"exchange": "NSE", "symbol": symbol, "instrument_type": "EQ"},
                    {"trading_symbol": symbol, "token": str(r["id"]).strip(), "name": (r.get("company_name") or "").strip() or None,
                     "lot_size": max(1, int(_dec(r.get("lot_size"), "1"))), "tick_size": _tick(r)})
        seen.add(id(inst))
        n += 1
    retired = _retire(current, seen)
    db.commit()
    if retired:
        log.info("instrument master: %s NSE stocks not in today's master lost their token", retired)
    return n


def sync_derivatives(db: Session, rows: list[dict], today: date | None = None) -> int:
    """Upsert NSE index / stock futures and options that have not expired."""
    today = today or date.today()
    current = list(db.scalars(select(Instrument).where(Instrument.exchange == "NFO", Instrument.instrument_type.in_(["FUT", "OPT"]))))
    existing = {(i.underlying, i.expiry, i.strike if i.instrument_type == "OPT" else None, i.option_type, i.instrument_type): i
                for i in current}
    seen: set[int] = set()
    n = 0
    for r in rows:
        itype = DERIV_TYPES.get(r.get("instrument_type") or "")
        if r.get("segment") != "NFO" or not itype:
            continue
        expiry = _expiry(r.get("expiry_date") or "")
        und = (r.get("underlying_symbol") or "").strip().upper()
        if expiry is None or expiry < today or not und or not str(r.get("id", "")).strip().isdigit():
            continue
        strike = _dec(r.get("strike_price")).quantize(Decimal("0.01")) if itype == "OPT" else None
        opt = (r.get("option_type") or "").strip().upper() if itype == "OPT" else None
        if itype == "OPT" and opt not in ("CE", "PE"):
            continue
        key = (und, expiry, strike, opt, itype)
        inst = _put(db, existing, key,
                    {"exchange": "NFO", "symbol": canonical_symbol(und, expiry, itype, strike, opt), "instrument_type": itype},
                    {"trading_symbol": (r.get("symbol") or "").strip(), "token": str(r["id"]).strip(), "underlying": und, "expiry": expiry,
                     "strike": strike, "option_type": opt, "lot_size": max(1, int(_dec(r.get("lot_size"), "1"))), "tick_size": _tick(r)})
        seen.add(id(inst))
        n += 1
    _retire(current, seen)                    # expired contracts too: they are never priced again
    db.commit()
    return n


def sync_mcx(db: Session, rows: list[dict], today: date | None = None) -> int:
    """Upsert MCX commodity futures and their options (no expired contracts) for the underlyings above."""
    return _sync_commodity(db, rows, "MCX", {u: u for u in MCX_UNDERLYINGS}, today)


def sync_ncom(db: Session, rows: list[dict], today: date | None = None) -> int:
    """Upsert NSE commodity futures and options (exchange NCOM) for NCOM_UNDERLYINGS, under their own names."""
    return _sync_commodity(db, rows, "NCOM", NCOM_UNDERLYINGS, today)


def _sync_commodity(db: Session, rows: list[dict], segment: str, names: dict[str, str], today: date | None) -> int:
    """Futures (FUT*) and options on futures (OPTFUT) of one commodity segment; `names` maps SAHI's underlying to ours."""
    today = today or date.today()
    current = list(db.scalars(select(Instrument).where(Instrument.exchange == segment, Instrument.instrument_type.in_(["FUT", "OPT"]))))
    existing = {(i.underlying, i.expiry, i.strike if i.instrument_type == "OPT" else None, i.option_type, i.instrument_type): i
                for i in current}
    seen: set[int] = set()
    n = 0
    for r in rows:
        kind = str(r.get("instrument_type") or "")
        itype = "FUT" if kind.startswith("FUT") else "OPT" if kind == "OPTFUT" else None
        if r.get("segment") != segment or itype is None:
            continue
        und = names.get((r.get("underlying_symbol") or "").strip().upper(), "")
        expiry = _expiry(r.get("expiry_date") or "")
        if not und or expiry is None or expiry < today or not str(r.get("id", "")).strip().isdigit():
            continue
        strike = _dec(r.get("strike_price")).quantize(Decimal("0.01")) if itype == "OPT" else None
        opt = (r.get("option_type") or "").strip().upper() if itype == "OPT" else None
        if itype == "OPT" and (opt not in ("CE", "PE") or not strike):
            continue
        lot = max(1, int((_dec(r.get("lot_size"), "1") * _dec(r.get("price_multiplier"), "1")).to_integral_value()))
        inst = _put(db, existing, (und, expiry, strike, opt, itype),
                    {"exchange": segment, "symbol": canonical_symbol(und, expiry, itype, strike, opt), "instrument_type": itype},
                    {"trading_symbol": (r.get("symbol") or "").strip(), "token": str(r["id"]).strip(), "underlying": und, "expiry": expiry,
                     "strike": strike, "option_type": opt, "lot_size": lot, "tick_size": _tick(r)})
        seen.add(id(inst))
        n += 1
    _retire(current, seen)
    db.commit()
    return n


def needs_sync(db: Session) -> bool:
    """True when a kind of instrument is missing (MCX options included), or the token column still holds another provider's ids."""
    eq = db.scalar(select(func.count()).select_from(Instrument).where(Instrument.instrument_type == "EQ")) or 0
    fut = db.scalar(select(func.count()).select_from(Instrument).where(Instrument.instrument_type == "FUT")) or 0
    mcx = db.scalar(select(func.count()).select_from(Instrument).where(Instrument.exchange == "MCX")) or 0
    mcx_opt = db.scalar(select(func.count()).select_from(Instrument).where(Instrument.exchange == "MCX", Instrument.instrument_type == "OPT")) or 0
    return eq == 0 or fut == 0 or mcx == 0 or mcx_opt == 0 or not ids_ready(db)


def ids_ready(db: Session) -> bool:
    """The token column holds SAHI instrument ids (set after the first sync from SAHI's master)."""
    from app.models import ApplicationSetting

    row = db.get(ApplicationSetting, SOURCE_KEY)
    return row is not None and row.value == SOURCE


def mark_ready(db: Session) -> None:
    from app.models import ApplicationSetting

    row = db.get(ApplicationSetting, SOURCE_KEY)
    if row is None:
        db.add(ApplicationSetting(key=SOURCE_KEY, value=SOURCE))
    else:
        row.value = SOURCE
    db.commit()


def count_instruments(db: Session) -> int:
    return db.scalar(select(func.count()).select_from(Instrument)) or 0


def sync_from_provider() -> int:
    """Download SAHI's master and store stocks, F&O contracts and MCX futures and options. Own session so it can run in a background thread."""
    from app.database.session import SessionLocal
    from app.market_data import sahi

    rows = download_scrip_master()
    nse = sum(1 for r in rows if r.get("segment") == "NSE")
    if len(rows) < 20000 or nse < 1000:       # a truncated download must not retire thousands of instruments
        raise RuntimeError(f"SAHI scrip master looks incomplete ({len(rows)} rows, {nse} NSE rows); nothing was changed")
    with SessionLocal() as db:
        n = sync_nse_equities(db, rows)
        d = sync_derivatives(db, rows)
        m = sync_mcx(db, rows) + sync_ncom(db, rows)
        mark_ready(db)
    sahi.provider.ids_ready = True
    from app.live import runtime

    if runtime.pipeline is not None:          # the live pipeline names ticks by token: give it the new ids, and subscribe them
        runtime.pipeline.load_index()
        runtime.pipeline.refresh_subscriptions()
    log.info("Instrument master synced from SAHI: %s NSE stocks, %s F&O contracts, %s commodity futures and options", n, d, m)
    return n + d + m
