"""Day-on-day change of open interest. The broker sends only the current OI, so the last OI seen each trading day is kept
(table oi_snapshots) and today's OI is compared with the previous trading day's."""
from datetime import date, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.market import OiSnapshot
from app.trading import pricing

_written: dict[tuple[str, str], tuple[date, int]] = {}   # what is already stored, so an unchanged OI is not written again


def record_and_change(db: Session, items: list[tuple[str, str, int]], now: datetime | None = None,
                      market_open: bool | None = None) -> dict[tuple[str, str], float | None]:
    """items: [(exchange, token, current OI)]. While the market is open today's OI is stored. Returns the % change of each
    contract's OI against its previous trading day (None when that day is unknown or its OI was 0)."""
    now = now or datetime.now(pricing.IST)
    today = now.date()
    if market_open is None:
        market_open = pricing.is_market_open(now, "NFO")
    if not items:
        return {}
    tokens = {t for _, t, _ in items}
    rows = db.scalars(select(OiSnapshot).where(OiSnapshot.token.in_(tokens)).order_by(OiSnapshot.day.desc())).all()
    hist: dict[tuple[str, str], list[OiSnapshot]] = {}
    for r in rows:
        hist.setdefault((r.exchange, r.token), []).append(r)
    out: dict[tuple[str, str], float | None] = {}
    dirty = False
    for ex, tok, oi in items:
        past = hist.get((ex, tok), [])
        if market_open and oi > 0:
            if _written.get((ex, tok)) != (today, oi):
                cur = next((r for r in past if r.day == today), None)
                if cur:
                    cur.oi = oi
                else:
                    db.add(OiSnapshot(exchange=ex, token=tok, day=today, oi=oi))
                _written[(ex, tok)] = (today, oi)
                dirty = True
            prev = next((r for r in past if r.day < today), None)
        else:
            # closed: the OI is the last session's. If that session is stored (today's row, or the newest row has this OI),
            # compare with the row before it; otherwise the newest row is already the session before.
            if past and (past[0].day == today or past[0].oi == oi):
                prev = past[1] if len(past) > 1 else None
            else:
                prev = past[0] if past else None
        out[(ex, tok)] = round((oi - prev.oi) / prev.oi * 100, 2) if prev and prev.oi and oi else None
    if dirty:
        db.commit()
    return out
