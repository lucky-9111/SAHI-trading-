"""Market-data provider interface + candle utilities. Nothing here ever fabricates prices."""
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Protocol

import pandas as pd

IST_OFFSET_SECONDS = 19800  # chart times are shifted so the browser axis shows IST


class ProviderError(Exception):
    """Base for provider failures. `code` maps to an HTTP status in the API layer."""
    code = 502


class NotConfigured(ProviderError):
    code = 503


class RateLimited(ProviderError):
    code = 429


class NoData(ProviderError):
    code = 404


@dataclass(frozen=True)
class Candle:
    time: int  # epoch seconds, IST-shifted
    open: float
    high: float
    low: float
    close: float
    volume: int


class MarketDataProvider(Protocol):
    def status(self) -> dict: ...
    def get_candles(self, exchange: str, token: str, interval: str, start: datetime, end: datetime) -> list[list]: ...


# timeframe -> (Angel interval, max days per request, lookback days we ask for, resample rule)
TIMEFRAMES: dict[str, tuple[str, int, int, str | None]] = {
    "1m": ("ONE_MINUTE", 30, 5, None),
    "2m": ("ONE_MINUTE", 30, 5, "2min"),
    "3m": ("THREE_MINUTE", 60, 10, None),
    "5m": ("FIVE_MINUTE", 100, 20, None),
    "10m": ("TEN_MINUTE", 100, 30, None),
    "15m": ("FIFTEEN_MINUTE", 200, 60, None),
    "25m": ("FIVE_MINUTE", 100, 20, "25min"),
    "30m": ("THIRTY_MINUTE", 200, 90, None),
    "75m": ("FIFTEEN_MINUTE", 200, 60, "75min"),
    "125m": ("FIVE_MINUTE", 100, 20, "125min"),
    "1h": ("ONE_HOUR", 400, 180, None),
    "4h": ("ONE_HOUR", 400, 180, "240min"),
    "1d": ("ONE_DAY", 2000, 730, None),
    "1w": ("ONE_DAY", 2000, 1825, "W-FRI"),
    "1M": ("ONE_DAY", 2000, 1950, "ME"),
}
# native Angel intervals a custom "Nm" timeframe can be built from (largest first): (minutes, interval, max days, lookback)
_BASES = [(60, "ONE_HOUR", 400, 180), (30, "THIRTY_MINUTE", 200, 90), (15, "FIFTEEN_MINUTE", 200, 60),
          (10, "TEN_MINUTE", 100, 30), (5, "FIVE_MINUTE", 100, 20), (3, "THREE_MINUTE", 60, 10), (1, "ONE_MINUTE", 30, 5)]
MAX_CUSTOM_MINUTES = 375   # one NSE session


def timeframe_spec(timeframe: str) -> tuple[str, int, int, str | None] | None:
    """The fetch plan of a timeframe: a listed one, or any "<N>m" (custom interval, N = 1..375) resampled from the largest
    native interval that divides N. None when the timeframe is not supported."""
    if timeframe in TIMEFRAMES:
        return TIMEFRAMES[timeframe]
    if len(timeframe) > 1 and timeframe.endswith("m") and timeframe[:-1].isdigit():
        n = int(timeframe[:-1])
        if 1 <= n <= MAX_CUSTOM_MINUTES:
            mins, interval, max_days, lookback = next(b for b in _BASES if n % b[0] == 0)
            return interval, max_days, lookback, None if n == mins else f"{n}min"
    return None


def window_for(timeframe: str, now: datetime) -> tuple[str, datetime, datetime, str | None]:
    spec = timeframe_spec(timeframe)
    if spec is None:
        raise KeyError(timeframe)
    interval, max_days, lookback, rule = spec
    return interval, now - timedelta(days=min(lookback, max_days)), now, rule


def rows_to_candles(rows: list[list], rule: str | None = None, session_open: str = "9h15min") -> list[Candle]:
    """rows: [[iso_timestamp, o, h, l, c, v], ...] as returned by the provider."""
    if not rows:
        return []
    df = pd.DataFrame(rows, columns=["t", "open", "high", "low", "close", "volume"])
    df["t"] = pd.to_datetime(df["t"].astype(str).str.slice(0, 19))  # drop tz suffix: already IST wall time
    df = df.drop_duplicates("t").sort_values("t").set_index("t")
    df = df.astype({"open": float, "high": float, "low": float, "close": float, "volume": float})
    if rule:
        # intraday bins start at the session open (09:15 NSE, 09:00 MCX), like the broker's 75m / 125m candles
        kw = {"origin": "start_day", "offset": session_open} if rule.endswith("min") else {}
        df = df.resample(rule, **kw).agg(
            {"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}).dropna()
    out = []
    for ts, r in df.iterrows():
        epoch = int(pd.Timestamp(ts).tz_localize("UTC").timestamp())  # wall-clock IST treated as UTC
        out.append(Candle(epoch, r.open, r.high, r.low, r.close, int(r.volume)))
    return out
