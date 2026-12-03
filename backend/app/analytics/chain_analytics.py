"""Option chain analytics: max pain, ATM IV, PCR, OI change and the ATM straddle (pure functions; the API layer fetches the data).

Times are "IST wall clock as UTC" epoch seconds, like the chart candles."""
from __future__ import annotations

from bisect import bisect_right
from datetime import date, datetime, time as dtime

import pandas as pd

from app.analytics import options_math

RATE, DIV = 0.065, 0.0
EXPIRY_CLOSE = dtime(15, 30)
CHANGE_WINDOWS = (5, 10, 15, 30, 60)   # minutes, "Last: 5 Min / 10 Min / ..."


def max_pain(rows: list[tuple[float, int, int]]) -> float | None:
    """rows: [(strike, call OI, put OI)]. The expiry price at which option buyers' total payoff (what writers pay) is smallest."""
    rows = [r for r in rows if r[1] or r[2]]
    if not rows:
        return None
    best, best_pay = None, None
    for s, _, _ in rows:
        pay = sum(max(0.0, s - k) * c + max(0.0, k - s) * p for k, c, p in rows)
        if best_pay is None or pay < best_pay:
            best, best_pay = s, pay
    return best


def years_to_expiry(expiry: date, at_epoch_ist: float) -> float:
    """Time from an IST-wall-clock epoch to the expiry close (15:30), in years (calendar days / 365)."""
    end = datetime.combine(expiry, EXPIRY_CLOSE)
    end_epoch = (end - datetime(1970, 1, 1)).total_seconds()
    return max(0.0, (end_epoch - at_epoch_ist) / (365 * 86400))


def atm_iv(spot: float | None, strike: float, call: float | None, put: float | None, t: float) -> float | None:
    """Average implied volatility (%) of the ATM call and put; one side alone when the other has no valid IV."""
    if not spot or t <= 0:
        return None
    ivs = [v for v in (
        options_math.implied_vol(call, spot, strike, t, RATE, DIV, True) if call else None,
        options_math.implied_vol(put, spot, strike, t, RATE, DIV, False) if put else None,
    ) if v is not None]
    return round(sum(ivs) / len(ivs), 2) if ivs else None


def ist_epoch(ts: str) -> int:
    """'2026-12-03T15:15:00+05:30' -> epoch seconds of that IST wall time treated as UTC (chart time)."""
    return int(pd.Timestamp(str(ts)[:19]).tz_localize("UTC").timestamp())


class Series:
    """A step series (time -> value): the value at t is the last point at or before t."""

    def __init__(self, points: list[tuple[int, float]]):
        pts = sorted(points)
        self.t = [p[0] for p in pts]
        self.v = [p[1] for p in pts]

    def at(self, t: int) -> float | None:
        i = bisect_right(self.t, t) - 1
        return self.v[i] if i >= 0 else None

    @property
    def last(self) -> float | None:
        return self.v[-1] if self.v else None


def pcr_series(calls: list[Series], puts: list[Series], times: list[int]) -> list[tuple[int, float]]:
    """Put OI / call OI summed over the strikes, at each time (only where every series has started)."""
    out = []
    for t in times:
        c = [s.at(t) for s in calls]
        p = [s.at(t) for s in puts]
        if any(x is None for x in c + p):
            continue
        tc = sum(c)
        if tc > 0:
            out.append((t, round(sum(p) / tc, 4)))
    return out


def oi_change(series: Series, minutes: int) -> float | None:
    """OI now minus OI `minutes` before the last point."""
    if not series.t:
        return None
    then = series.at(series.t[-1] - minutes * 60)
    return None if then is None else series.last - then


def day_change(series: Series, session_start: int) -> float | None:
    """OI now minus the last OI of the previous session (the last point before today's session start)."""
    if not series.t:
        return None
    prev = series.at(session_start - 1)
    return None if prev is None else series.last - prev
