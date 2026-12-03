from datetime import date
from decimal import Decimal

from sqlalchemy import select

from app.database.session import SessionLocal
from app.market_data import instrument_master as im
from app.market_data.instrument_master import sync_nse_equities
from app.models.market import Instrument


def sahi_row(id, symbol, segment="NSE", instrument_type="STK", **kw) -> dict:
    """One row of SAHI's scrip master CSV (instruments.csv) with sensible defaults."""
    row = {"id": str(id), "isin": "", "symbol": symbol, "company_name": kw.pop("company_name", ""), "series": kw.pop("series", "EQ"),
           "underlying_symbol": "", "exchange": "NSE" if segment in ("NSE", "NFO") else segment, "segment": segment, "token": str(id),
           "instrument_type": instrument_type, "option_type": "", "expiry_date": "", "strike_price": "0.00", "lot_size": "1",
           "tick_size": "0.05", "freeze_quantity": "0", "price_precision": "2", "price_multiplier": "1"}
    row.update({k: str(v) for k, v in kw.items()})
    return row


# ids are arbitrary in tests (they double as the "token" the rest of the tests use)
ROWS = [
    sahi_row(2885, "RELIANCE", company_name="Reliance Industries", tick_size="0.10"),
    sahi_row(11536, "TCS", company_name="Tata Consultancy Services", tick_size="0.10"),
    sahi_row(1594, "INFY", company_name="Infosys"),
    sahi_row(1, "RELIANCE", segment="BSE", company_name="Reliance Industries"),                     # BSE: not listed
    sahi_row(77, "BADBE", series="BE"),                                                                 # trade-to-trade series: not listed
    sahi_row(9, "NIFTY25JAN27F", segment="NFO", instrument_type="FUTIDX", series="", underlying_symbol="NIFTY",
             expiry_date="25-01-2027", lot_size="65"),
]


def seed():
    with SessionLocal() as db:
        return sync_nse_equities(db, ROWS)


def test_sync_only_nse_equities_and_is_idempotent(client, auth):
    assert seed() == 3
    assert seed() == 3
    assert client.get("/api/instruments/status", headers=auth).json()["count"] == 3
    with SessionLocal() as db:
        rel = db.scalar(select(Instrument).where(Instrument.symbol == "RELIANCE"))
        assert (rel.token, rel.trading_symbol, rel.name, rel.tick_size) == ("2885", "RELIANCE", "Reliance Industries", Decimal("0.1"))


def test_search_ranking_and_case(client, auth):
    seed()
    r = client.get("/api/instruments/search", params={"q": "tcs"}, headers=auth).json()
    assert [x["symbol"] for x in r] == ["TCS"]
    r = client.get("/api/instruments/search", params={"q": "I"}, headers=auth).json()
    assert [x["symbol"] for x in r][0] == "INFY"  # prefix beats substring
    assert client.get("/api/instruments/search", params={"q": "consultancy"}, headers=auth).json()[0]["symbol"] == "TCS"  # company name
    assert client.get("/api/instruments/search", params={"q": "zzzz"}, headers=auth).json() == []


def test_search_requires_auth(client):
    assert client.get("/api/instruments/search", params={"q": "tcs"}).status_code == 401


DERIVS = [
    sahi_row(2026253, "JIOFIN29DEC26F", segment="NFO", instrument_type="FUTSTK", series="", underlying_symbol="JIOFIN",
             expiry_date="29-12-2026", strike_price="-0.01", lot_size="2350", tick_size="0.01"),
    sahi_row(2063588, "JIOFIN29DEC26C217.5", segment="NFO", instrument_type="OPTSTK", series="", underlying_symbol="JIOFIN",
             expiry_date="29-12-2026", strike_price="217.50", option_type="CE", lot_size="2350", tick_size="0.01"),
    sahi_row(2063524, "JIOFIN29DEC26P220", segment="NFO", instrument_type="OPTSTK", series="", underlying_symbol="JIOFIN",
             expiry_date="29-12-2026", strike_price="220.00", option_type="PE", lot_size="2350", tick_size="0.01"),
    sahi_row(1, "OLD01JAN20F", segment="NFO", instrument_type="FUTIDX", series="", underlying_symbol="NIFTY", expiry_date="01-01-2020"),
]
MCX = [
    sahi_row(1867830, "GOLD04DEC26", segment="MCX", instrument_type="FUTBLN", series="", underlying_symbol="GOLD",
             expiry_date="04-12-2026", lot_size="1", price_multiplier="100", tick_size="1.00"),
    sahi_row(1867831, "GOLDM04DEC26", segment="MCX", instrument_type="FUTBLN", series="", underlying_symbol="GOLDM",
             expiry_date="04-12-2026", lot_size="100", price_multiplier="0.1", tick_size="1.00"),
    sahi_row(1922232, "ALUMINIUM31DEC26", segment="MCX", instrument_type="FUTBAS", series="", underlying_symbol="ALUMINIUM",
             expiry_date="31-12-2026", lot_size="5", price_multiplier="1000"),
    sahi_row(5, "POTATO31DEC26", segment="MCX", instrument_type="FUTAGR", series="", underlying_symbol="POTATO", expiry_date="31-12-2026"),
]


def test_derivatives_keep_our_symbols_and_sahi_ids(client):
    today = date(2026, 12, 3)
    with SessionLocal() as db:
        assert im.sync_derivatives(db, DERIVS, today) == 3                  # the expired 2020 future is skipped
        by = {i.symbol: i for i in db.scalars(select(Instrument).where(Instrument.exchange == "NFO"))}
    assert set(by) == {"JIOFIN29DEC26FUT", "JIOFIN29DEC26217.5CE", "JIOFIN29DEC26220PE"}
    ce = by["JIOFIN29DEC26217.5CE"]
    assert (ce.token, ce.trading_symbol, ce.strike, ce.option_type, ce.lot_size) == ("2063588", "JIOFIN29DEC26C217.5", Decimal("217.50"), "CE", 2350)
    assert by["JIOFIN29DEC26FUT"].strike is None and by["JIOFIN29DEC26FUT"].underlying == "JIOFIN"


def test_existing_rows_are_updated_in_place_and_missing_ones_retired(client):
    """A contract synced earlier (with another provider's token) keeps its row id: orders and positions keep pointing at it."""
    today = date(2026, 12, 3)
    with SessionLocal() as db:
        old = Instrument(exchange="NFO", symbol="JIOFIN29DEC26217.5CE", trading_symbol="JIOFIN29DEC26217.5CE", token="105113",
                         instrument_type="OPT", underlying="JIOFIN", expiry=date(2026, 12, 29), strike=Decimal("217.5"), option_type="CE",
                         lot_size=2350)
        gone = Instrument(exchange="NFO", symbol="JIOFIN29DEC26300CE", trading_symbol="JIOFIN29DEC26300CE", token="999",
                          instrument_type="OPT", underlying="JIOFIN", expiry=date(2026, 12, 29), strike=Decimal("300"), option_type="CE",
                          lot_size=2350)
        db.add_all([old, gone])
        db.commit()
        old_id, gone_id = old.id, gone.id
        im.sync_derivatives(db, DERIVS, today)
        assert db.get(Instrument, old_id).token == "2063588"             # same row, SAHI id now
        assert db.get(Instrument, gone_id).token == ""                   # not in today's master: never priced on a stale id


def test_mcx_lot_is_in_price_units(client):
    with SessionLocal() as db:
        assert im.sync_mcx(db, MCX, date(2026, 12, 3)) == 3              # POTATO is not an underlying we list
        lots = {i.underlying: i.lot_size for i in db.scalars(select(Instrument).where(Instrument.exchange == "MCX"))}
    assert lots == {"GOLD": 100, "GOLDM": 10, "ALUMINIUM": 5000}       # 1 x 100, 100 x 0.1, 5 x 1000


def test_ids_ready_marker(client):
    with SessionLocal() as db:
        assert not im.ids_ready(db)
        im.mark_ready(db)
        assert im.ids_ready(db)
    assert im.canonical_symbol("NIFTY", date(2026, 12, 29), "OPT", Decimal("26000.00"), "PE") == "NIFTY29DEC2626000PE"
