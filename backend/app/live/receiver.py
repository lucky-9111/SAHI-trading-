"""Stage 1 of the pipeline: the SAHI tick stream (sahiapi's SahiFeed, quote mode) plus a REST poller for MCX, which the stream does not
carry.

The receiver lives in its own threads. Its only jobs: keep ONE stream alive, subscribe the wanted instruments (quote mode: last price,
volume, OHLC, open interest, previous close), poll the wanted MCX contracts, and hand every raw tick to `on_raw` (which does a thread-safe
`loop.call_soon_threadsafe(queue.put_nowait, ...)`). No database, no business logic in the callback.

Reliability:
* the SDK reconnects a dropped socket by itself and subscribes everything again (subscriptions do not survive a reconnect server-side);
* a fatal close (the token expiring at 06:00 IST above all) ends the stream: a new token is minted and a new stream started, with
  exponential backoff 1, 2, 4 ... 30 s (reset once a stream has delivered data for a while);
* heartbeat: while a wanted exchange is open, silence longer than `stall_s` means the stream is dead -> it is restarted; outside market
  hours silence is normal and is never treated as a failure;
* every start / stop / restart and the number of subscribed instruments are logged; secrets never are.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from typing import Callable

from app.live import calendar
from app.live.tick import FEED_EXCHANGES, POLLED_EXCHANGES, STREAM_EXCHANGES

log = logging.getLogger(__name__)

MAX_TOKENS = int(os.environ.get("FEED_MAX_TOKENS", "900"))    # SAHI: 1000 instruments per stream connection
STALL_S = float(os.environ.get("FEED_STALL_SECONDS", "20"))
POLL_S = float(os.environ.get("FEED_POLL_SECONDS", "3"))      # MCX over REST (SAHI allows one quote call a second for everything)
BACKOFF = (1, 2, 4, 8, 16, 30)
TICK_TYPES = ("ltp_tick", "quote_tick", "depth_tick")


def _ids_ready() -> bool:
    from app.market_data import sahi

    return sahi.provider.ids_ready


class Receiver:
    def __init__(self, on_raw: Callable[[dict], None], on_connect: Callable[[bool], None] | None = None,
                 feed_factory: Callable | None = None, quotes: Callable | None = None, record_path: str | None = None,
                 stall_s: float = STALL_S, watch_s: float = 2.0, poll_s: float = POLL_S, ready: Callable[[], bool] | None = None) -> None:
        self.on_raw = on_raw
        self.on_connect = on_connect                       # called with True after a RE-start (the pipeline backfills the gap)
        self._feed_factory = feed_factory                  # tests: returns an object with the SahiFeed surface
        self._quotes = quotes                              # tests: ids -> {id: quote row}; default: the SAHI REST quotes
        # False while the instrument master still holds the previous provider's ids: nothing is subscribed or polled then, because an
        # old token read as a SAHI id could stream another instrument's price under this one's name
        self._ready = ready or _ids_ready
        self.record_path = record_path or os.environ.get("RECORD_TICKS")
        self.stall_s = stall_s
        self.watch_s = watch_s
        self.poll_s = poll_s
        self._wanted: set[tuple[str, str]] = set()
        self._subscribed: set[tuple[str, str]] = set()     # stream subscriptions (MCX is polled, never subscribed)
        self._lock = threading.Lock()
        self._feed = None
        self._threads: list[threading.Thread] = []
        self._stop = threading.Event()
        self._stream_ok = False
        self._poll_ok_at = 0.0
        self.reconnects = 0
        self.last_msg_at = 0.0
        self.last_error: str | None = None
        self.messages = 0
        self._rec = None

    @property
    def connected(self) -> bool:
        """The stream is up (acknowledged or ticking), or MCX polling answered in the last 15 s."""
        return self._stream_ok or time.time() - self._poll_ok_at < 15

    # ---------------- public ----------------
    def start(self) -> None:
        if any(t.is_alive() for t in self._threads):
            return
        self._stop.clear()
        self._threads = [threading.Thread(target=fn, daemon=True, name=name)
                         for fn, name in ((self._run, "tick-receiver"), (self._watch, "tick-watchdog"), (self._poll, "mcx-poller"))]
        for t in self._threads:
            t.start()

    def stop(self) -> None:
        self._stop.set()
        self._stop_feed()

    def set_wanted(self, wanted: set[tuple[str, str]]) -> None:
        """The full set of (exchange, SAHI id) that should be live; the difference is applied on the open stream."""
        wanted = {(ex, str(tok)) for ex, tok in wanted if ex in FEED_EXCHANGES and str(tok).isdigit()}
        stream = {w for w in wanted if w[0] in STREAM_EXCHANGES}
        if len(stream) > MAX_TOKENS:
            log.warning("feed: %s instruments wanted, the limit is %s; the extra ones are not subscribed", len(stream), MAX_TOKENS)
            keep = set(sorted(stream)[:MAX_TOKENS])
            wanted = {w for w in wanted if w[0] not in STREAM_EXCHANGES or w in keep}
        with self._lock:
            self._wanted = wanted
        self._apply()

    def status(self) -> dict:
        age = (time.time() - self.last_msg_at) if self.last_msg_at else None
        return {"connected": self.connected, "reconnects": self.reconnects, "subscribed": len(self._subscribed), "wanted": len(self._wanted),
                "polled": sum(1 for ex, _ in self._wanted if ex in POLLED_EXCHANGES),
                "last_message_age_s": None if age is None else round(age, 1), "messages": self.messages, "error": self.last_error}

    # ---------------- stream ----------------
    def _apply(self) -> None:
        feed = self._feed
        if feed is None or not self._ready():
            return
        with self._lock:
            want = {w for w in self._wanted if w[0] in STREAM_EXCHANGES}
            add, drop = want - self._subscribed, self._subscribed - want
        try:
            if add:
                feed.subscribe_quote(sorted(int(t) for _, t in add), self._on_data)
            if drop:
                feed.unsubscribe(sorted(int(t) for _, t in drop))
            with self._lock:
                self._subscribed = (self._subscribed | add) - drop
            if add or drop:
                log.info("feed: subscribed %s instruments (+%s -%s)", len(self._subscribed), len(add), len(drop))
        except Exception as e:  # noqa: BLE001
            self.last_error = f"subscribe failed: {type(e).__name__}"
            log.warning("feed: %s", self.last_error)

    def _record(self, data: dict) -> None:
        if self._rec:
            try:
                self._rec.write(json.dumps(data) + "\n")
            except Exception:  # noqa: BLE001
                pass

    def _on_data(self, data: dict, meta: dict) -> None:
        """Runs on the stream's consume() thread: stamp, record, hand off. Nothing else."""
        kind = meta.get("type")
        if kind in TICK_TYPES:
            self.last_msg_at = time.time()
            self.messages += 1
            if not self._stream_ok:
                self._stream_ok, self.last_error = True, None
                log.info("feed: streaming")
            self._record(data)
            self.on_raw(data)
        elif kind == "ack":
            self._stream_ok, self.last_error = True, None
        elif kind == "error":
            self.last_error = f"subscribe refused: {data.get('code')} {data.get('message')}"[:200]

    def _make_feed(self):
        if self._feed_factory:
            return self._feed_factory()
        from sahiapi import SahiAPI, SahiFeed

        from app.market_data import sahi

        return SahiFeed(SahiAPI(sahi.provider.access_token()))

    def _stop_feed(self) -> None:
        feed = self._feed
        if feed is not None:
            try:
                feed.stop()
            except Exception:  # noqa: BLE001
                pass

    def _run(self) -> None:
        attempt = 0
        first = True
        if self.record_path:
            self._rec = open(self.record_path, "a", buffering=1, encoding="utf-8")
        while not self._stop.is_set():
            started = time.time()
            got_before = self.messages
            try:
                feed = self._make_feed()
                with self._lock:
                    self._subscribed = set()
                self._feed = feed
                self.last_msg_at = time.time()
                log.info("feed: started%s", "" if first else f" (restart #{self.reconnects})")
                self._apply()                              # subscribing opens the socket; nothing wanted yet = nothing opened yet
                if not first and self.on_connect:
                    self.on_connect(True)
                feed.consume()                             # blocks: callbacks run here; returns on stop(), raises on a fatal close
            except Exception as e:  # noqa: BLE001
                name = type(e).__name__
                if "AuthExpired" in name or "Authentication" in name:
                    from app.market_data import sahi

                    sahi.provider.refresh()                # the token ran out (06:00 IST): the next start mints a new one
                self.last_error = f"{name}: {str(e)[:100]}"
                log.warning("feed: stopped (%s)", self.last_error)
            self._feed = None
            if self._stream_ok:
                log.warning("feed: disconnected")
            self._stream_ok = False
            if self._stop.is_set():
                break
            attempt = 0 if (time.time() - started > 60 and self.messages > got_before) else attempt + 1
            wait = BACKOFF[min(attempt, len(BACKOFF)) - 1] if attempt else BACKOFF[0]
            self.reconnects += 1
            first = False
            log.info("feed: restarting in %ss", wait)
            if self._stop.wait(wait):
                break
        if self._rec:
            self._rec.close()

    def _watch(self) -> None:
        """No tick for `stall_s` while a wanted stream exchange is open => the stream is dead: stop it, the run loop starts a new one."""
        while not self._stop.wait(self.watch_s):
            with self._lock:
                exchanges = {ex for ex, _ in self._subscribed}
            if self._feed is None or not exchanges:
                continue
            if not any(calendar.is_open(ex) for ex in exchanges):
                continue
            if time.time() - self.last_msg_at > self.stall_s:
                log.warning("feed: no data for %.0fs during market hours, restarting the stream", time.time() - self.last_msg_at)
                self.last_error = "stalled"
                self.last_msg_at = time.time()
                self._stop_feed()

    # ---------------- MCX poller ----------------
    def _poll(self) -> None:
        """MCX (and NSE commodities, NCOM) are not on SAHI's tick stream: their wanted contracts are quoted over REST every `poll_s`
        while the commodity session is open."""
        while not self._stop.wait(self.poll_s):
            with self._lock:
                polled = {tok: ex for ex, tok in self._wanted if ex in POLLED_EXCHANGES}
                ids = sorted(polled)
            if not ids or not calendar.is_open("MCX") or not self._ready():
                continue
            try:
                if self._quotes is not None:
                    rows = self._quotes(ids)
                else:
                    from app.market_data import sahi

                    rows = sahi.provider.quotes(ids)
            except Exception as e:  # noqa: BLE001
                self.last_error = f"MCX quotes failed: {type(e).__name__}"
                continue
            self._poll_ok_at = time.time()
            for tok in ids:
                r = rows.get(tok)
                if r and r.get("last_trade_price"):
                    data = {**r, "instrument_id": int(tok), "exchange_segment": polled[tok]}
                    self.messages += 1
                    self._record(data)
                    self.on_raw(data)
