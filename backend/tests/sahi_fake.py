"""Test helpers: SAHI quote rows (integer paise) and a fake for the provider's batched quote call."""
from app.market_data import sahi


def paise(v) -> int | None:
    return None if v is None else int(round(float(v) * 100))


def quote_row(ltp, close=None, volume: int = 0, oi: int = 0, prev_oi: int = 0, **extra) -> dict:
    """A SAHI quote row from rupee values (the shape GET /v1/marketdata/quotes returns per id)."""
    row = {"last_trade_price": paise(ltp), "prev_close_price": paise(ltp if close is None else close), "volume_today": volume,
           "open_interest": oi, "prev_open_interest": prev_oi}
    row.update(extra)
    return row


def install_quotes(monkeypatch, feed: dict) -> dict:
    """sahi.provider.quotes answers from `feed` (id -> quote row). Returns a counter: {"n": calls, "ids": [ids of each call]}."""
    calls = {"n": 0, "ids": []}

    def fake(tokens):
        ids = [str(t) for t in tokens]
        calls["n"] += 1
        calls["ids"].append(ids)
        return {t: feed[t] for t in ids if t in feed}

    monkeypatch.setattr(sahi.provider, "quotes", fake)
    return calls
