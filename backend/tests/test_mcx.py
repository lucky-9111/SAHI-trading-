from datetime import date, datetime
from decimal import Decimal

from app.market_data import instrument_master as im
from app.models.market import Instrument
from app.trading import pricing
from app.trading.charges import estimate_charges
from tests.conftest import register
from tests.test_instruments import sahi_row

def _mcx(id, und, expiry, lot, mult, itype="FUTBLN", tick="1.00"):
    return sahi_row(id, f"{und}{expiry}", segment="MCX", instrument_type=itype, series="", underlying_symbol=und, expiry_date=expiry,
                    lot_size=lot, price_multiplier=mult, tick_size=tick)


# SAHI scrip master rows: a lot is converted to price units with the price multiplier (GOLD 1 x 100, GOLDM 100 x 0.1)
ROWS = [
    _mcx(575691, "GOLD", "04-06-2027", "1", "100"),
    _mcx(575011, "GOLDM", "04-12-2026", "100", "0.1"),
    _mcx(584774, "CRUDEOIL", "21-06-2027", "100", "1", itype="FUTENR"),
    _mcx(1, "KAPAS", "30-11-2026", "4", "1", itype="FUTAGR"),     # not an underlying we list
    _mcx(2, "ZINC", "30-10-2025", "5", "1000", itype="FUTBAS"),   # expired
]


def test_sync_mcx_units_and_filters():
    from app.database.session import SessionLocal, Base, engine
    Base.metadata.drop_all(engine); Base.metadata.create_all(engine)
    with SessionLocal() as db:
        assert im.sync_mcx(db, ROWS, today=date(2026, 11, 27)) == 3
        lots = {i.underlying: i.lot_size for i in db.query(Instrument).filter(Instrument.exchange == "MCX")}
        assert lots == {"GOLD": 100, "GOLDM": 10, "CRUDEOIL": 100}      # GOLD per-10g units, not the 1 kg contract lot


def test_mcx_hours_and_charges():
    ist = pricing.IST
    night = datetime(2026, 11, 27, 21, 0, tzinfo=ist)       # Friday 21:00
    assert pricing.is_market_open(night, "MCX") and not pricing.is_market_open(night, "NSE")
    assert not pricing.is_market_open(datetime(2026, 11, 28, 12, 0, tzinfo=ist), "MCX")   # Saturday
    assert pricing.session_close(night, "MCX").hour == 23
    sell = estimate_charges("NRML", "SELL", Decimal(1000000), "FUT", "MCX")
    nse = estimate_charges("NRML", "SELL", Decimal(1000000), "FUT", "NFO")
    assert sell > 0 and sell != nse


def test_commodities_and_fno_endpoints(client, monkeypatch):
    from app.database.session import SessionLocal
    h = register(client)
    with SessionLocal() as db:
        im.sync_mcx(db, ROWS, today=date(2026, 11, 27)); db.commit()
    monkeypatch.setattr(pricing, "get_quotes", lambda specs, ttl=10: {})
    r = client.get("/api/market/commodities", headers=h)
    assert r.status_code == 200
    names = [x["symbol"] for x in r.json()["items"]]
    assert names[:3] == ["GOLD", "GOLDM", "CRUDEOIL"] and r.json()["items"][0]["exchange"] == "MCX"
    assert client.get("/api/market/fno", headers=h).status_code == 200
    ex = client.get("/api/derivatives/GOLD/expiries", headers=h).json()
    assert ex["chart_exchange"] == "MCX" and ex["futures"][0]["exchange"] == "MCX"
    assert any(x["symbol"] == "GOLD" and x["exchange"] == "MCX" for x in client.get("/api/instruments/search?q=gol", headers=h).json())


def test_live_ticks_endpoint(client):
    import datetime as dt
    from app.live import runtime
    from app.live.tick import Tick
    h = register(client)
    ts = dt.datetime.now(dt.timezone.utc)
    runtime.store.update(Tick("575691", "GOLD", "MCX", 125114.0, 0, ts, 0.0))
    runtime.store.update(Tick("2885", "RELIANCE", "NSE", 1394.5, 0, ts, 0.0))
    r = client.get("/api/market/ticks?s=MCX:575691,NSE:2885,NSE:1", headers=h).json()
    assert r["ticks"]["MCX:575691"]["ltp"] == 125114.0 and r["ticks"]["NSE:2885"]["ltp"] == 1394.5
    assert "NSE:1" not in r["ticks"] and r["feed"]["state"] == "closed"
    assert client.get("/health").json()["mode"] == "off"
