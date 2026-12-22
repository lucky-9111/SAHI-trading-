"""SAHI Trade API provider (docs.sahi.com): quotes, LTP, candles (with open interest), the option chain, and the access token the live
tick stream uses. Keys come from env only (SAHI_KEY_ID / SAHI_SECRET / SAHI_TOTP_SECRET) and never leave the backend.

* Auth: a TOTP key mints a bearer token with the current authenticator code (no daily dashboard click). A token lasts until the next
  06:00 IST and a key may mint at most 100 a trading day, so the token is kept and reused, and a failed mint is not retried in a loop.
* Identity: every instrument is addressed by SAHI's integer ``instrument_id`` (the ``token`` column of our instrument master).
* Prices arrive as integer paise. ``quotes()`` / ``option_chain()`` return SAHI's rows as they are (paise); the other methods return rupees.
* Rate limits are per user and per endpoint (quotes and LTP 1/s, candles and option chain 2/s). The START of each call is spaced per
  endpoint; the network call itself runs outside that lock, so a slow request never holds up another endpoint.
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

from app.core.config import get_settings
from app.market_data.provider import NoData, NotConfigured, ProviderError, RateLimited

log = logging.getLogger(__name__)

# Use the OS certificate store (fixes CERTIFICATE_VERIFY_FAILED behind antivirus / proxy TLS inspection).
try:
    import truststore

    truststore.inject_into_ssl()
except Exception:  # pragma: no cover
    log.warning("truststore unavailable; using default CA bundle")

AUTH_URL = "https://apis.sahi.com/api/v1/apikeys/token"
API_BASE = "https://direct.sahi.com"
IST = timezone(timedelta(hours=5, minutes=30))
_EPOCH = datetime(1970, 1, 1)
MAX_IDS = 100                    # ids per quotes / LTP call
TIMEOUT = 15                     # seconds per request
# minimum seconds between the starts of two calls to one endpoint (documented limits, with a little slack)
GAPS = {"quotes": 1.05, "ltp": 1.05, "candles": 0.55, "optionchain": 0.55, "expiries": 0.25}
RATE_RETRY_WAITS = (1.5, 3.0)    # patient retries after a 429 (the per-second window), outside every lock
MINT_RETRY_AFTER = 30.0          # after a refused mint, wait this long before minting again (100 mints a day)
TOKEN_MARGIN = 120.0             # mint a new token this long before the current one expires
CANDLE_TTL = 20.0                # intraday candles: one chart opened twice must not cost two calls
DAILY_CANDLE_TTL = 300.0         # daily candles (D / W / M charts)
OI_TTL = 120.0                   # OI history (5-minute points)
CHAIN_TTL = 3.0                  # option chain: every open chain / analytics view polls it
STALE_CANDLES_MAX = 6 * 3600     # while SAHI is not answering, an older copy of the same chart beats "Chart unavailable"
MAX_PAGES = 6                    # candle pages (2500 candles each) per request


def rupees(paise) -> Decimal | None:
    """Integer paise -> rupees (None stays None)."""
    return None if paise is None else Decimal(int(paise)) / 100


def epoch_ms(at: datetime) -> int:
    """A naive datetime is IST wall clock (how the API layer builds its windows); an aware one is converted."""
    if at.tzinfo is None:
        return int((at - _EPOCH - timedelta(hours=5, minutes=30)).total_seconds() * 1000)
    return int(at.timestamp() * 1000)


def ist_iso(ms: int) -> str:
    """Epoch ms -> '2026-12-03T09:15:00+05:30' (the row format rows_to_candles reads)."""
    return datetime.fromtimestamp(ms / 1000, IST).strftime("%Y-%m-%dT%H:%M:%S+05:30")


def _error_text(raw: bytes) -> tuple[str, str, dict]:
    """(code, message, body) of a SAHI error body; never echoes a token."""
    try:
        body = json.loads(raw or b"{}")
    except ValueError:
        return "", raw[:200].decode(errors="replace"), {}
    err = body.get("error") if isinstance(body.get("error"), dict) else body
    code = str(err.get("code") or err.get("error") or "")
    msg = str(err.get("message") or err.get("detail") or "")
    body.pop("access_token", None)
    return code, msg, body


class SahiProvider:
    # False while the instrument master still holds another provider's ids (the first start after switching to SAHI): an old
    # exchange token read as a SAHI id could name a different instrument, so nothing is priced until the master is synced.
    ids_ready = True

    def __init__(self, transport=None):
        # tests: transport(method, url, body, headers) -> (status, headers, body) replaces the network
        self._transport = transport
        self._token: str | None = None
        self._token_exp = 0.0
        self._mint_failed_at = 0.0
        self._last_error: str | None = None
        self._last_ok: float | None = None
        self._auth_lock = threading.Lock()
        self._space_locks = {name: threading.Lock() for name in GAPS}
        self._last_start: dict[str, float] = {}
        self._cache: dict[tuple, tuple[float, object]] = {}
        self._candle_last: dict[tuple, tuple[float, int, list]] = {}  # (token, size, oi) -> (fetched at, from ms, rows)
        self._key_locks: dict[tuple, threading.Lock] = {}
        self._key_locks_guard = threading.Lock()

    # ------------------------------------------------------------------ state
    @staticmethod
    def configured() -> bool:
        s = get_settings()
        return all([s.sahi_key_id, s.sahi_secret, s.sahi_totp_secret])

    def status(self) -> dict:
        if not self.configured():
            return {"state": "DISCONNECTED", "reason": "SAHI API keys are not set in backend/.env", "last_updated": None}
        if self._last_error and not self._last_ok:
            return {"state": "DISCONNECTED", "reason": self._last_error, "last_updated": None}
        if not self._last_ok:
            return {"state": "DISCONNECTED", "reason": "No successful request yet", "last_updated": None}
        reason = self._last_error if self._last_error else "SAHI Trade API: quotes, candles and option chain"
        return {"state": "CONNECTED", "reason": reason, "last_updated": datetime.fromtimestamp(self._last_ok).isoformat()}

    def refresh(self) -> None:
        """Forget the token so the next call mints a new one (once a day before the open, or when a stream says it expired)."""
        with self._auth_lock:
            self._token = None
            self._mint_failed_at = 0.0

    def access_token(self) -> str:
        """A valid bearer token (minted when needed). The live tick stream borrows it."""
        return self._ensure_token()

    # ------------------------------------------------------------------ transport + auth
    def _send(self, method: str, url: str, body: bytes | None, headers: dict) -> tuple[int, dict, bytes]:
        if self._transport is not None:
            return self._transport(method, url, body, headers)
        req = urllib.request.Request(url, data=body, method=method, headers={"User-Agent": "sahi-paper-trading", **headers})
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:  # noqa: S310 (fixed https hosts)
                return r.status, dict(r.headers), r.read()
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers or {}), e.read()
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            reason = getattr(e, "reason", e)
            raise ProviderError(f"Request failed: {type(reason).__name__ if not isinstance(reason, str) else reason}") from e

    def _ensure_token(self) -> str:
        with self._auth_lock:
            if self._token and time.time() < self._token_exp - TOKEN_MARGIN:
                return self._token
            if not self.configured():
                raise NotConfigured("SAHI API keys are not set in backend/.env (SAHI_KEY_ID, SAHI_SECRET, SAHI_TOTP_SECRET)")
            if self._mint_failed_at and time.time() - self._mint_failed_at < MINT_RETRY_AFTER:
                raise ProviderError(self._last_error or "SAHI login failed; retrying shortly")
            self._mint()
            return self._token  # type: ignore[return-value]

    def _mint(self) -> None:
        import pyotp

        s = get_settings()
        totp_secret = re.sub(r"\s+", "", s.sahi_totp_secret).upper()
        for env_name, value in (("SAHI_KEY_ID", s.sahi_key_id.strip()), ("SAHI_SECRET", s.sahi_secret.strip()), ("SAHI_TOTP_SECRET", totp_secret)):
            if not (value.isascii() and value.isprintable() and " " not in value):
                self._last_error = f"{env_name} in backend/.env has invalid characters; copy the real value again"
                self._mint_failed_at = time.time()
                raise ProviderError(self._last_error)
        try:
            code = pyotp.TOTP(totp_secret).now()
        except Exception as e:  # noqa: BLE001  (not a valid base32 key)
            self._last_error = "SAHI_TOTP_SECRET is not a valid authenticator key (use the Setup key shown with the QR code)"
            self._mint_failed_at = time.time()
            raise ProviderError(self._last_error) from e
        body = json.dumps({"key_id": s.sahi_key_id.strip(), "secret": s.sahi_secret.strip(), "totp": code}).encode()
        t0 = time.perf_counter()
        status, headers, raw = self._send("POST", AUTH_URL, body, {"Content-Type": "application/json", "Accept": "application/json"})
        if status != 200:
            err_code, msg, err_body = _error_text(raw)
            hint = f" (SAHI server time {err_body.get('server_time')}; check this computer's clock)" if err_code == "InvalidTotp" else ""
            self._last_error = f"SAHI login refused: HTTP {status} {err_code} {msg}".strip() + hint
            self._mint_failed_at = time.time()
            self._metric("token", t0, "rate_limited" if status == 429 else "error", self._last_error)
            if status == 429:
                raise RateLimited(self._last_error)
            raise ProviderError(self._last_error)
        data = json.loads(raw)
        exp = time.time() + float(data.get("expires_in") or 3600)
        try:
            exp = datetime.fromisoformat(str(data["expires_at"])).timestamp()
        except (KeyError, ValueError):
            pass
        self._token, self._token_exp, self._last_error, self._mint_failed_at = data["access_token"], exp, None, 0.0
        self._metric("token", t0, "ok")
        log.info("SAHI API token minted (valid until %s, scopes: %s)", data.get("expires_at"), data.get("scope"))

    def _space(self, name: str) -> None:
        """Wait until this endpoint may start another call (its per-second limit), then claim the slot."""
        lock = self._space_locks.get(name)
        if lock is None:
            lock = self._space_locks.setdefault(name, threading.Lock())
        with lock:
            wait = GAPS.get(name, 0.2) - (time.time() - self._last_start.get(name, 0.0))
            if wait > 0:
                time.sleep(wait)
            self._last_start[name] = time.time()

    def _get(self, path: str, params: dict, name: str) -> dict:
        for attempt in (1, 2):
            token = self._ensure_token()
            self._space(name)
            t0 = time.perf_counter()
            url = f"{API_BASE}{path}?{urllib.parse.urlencode(params, doseq=True)}"
            try:
                status, headers, raw = self._send("GET", url, None, {"Authorization": f"Bearer {token}", "Accept": "application/json"})
            except ProviderError as e:
                self._last_error = str(e)
                self._metric(name, t0, "error", str(e))
                raise
            if status == 200:
                self._last_ok, self._last_error = time.time(), None
                self._metric(name, t0, "ok")
                return json.loads(raw or b"{}")
            code, msg, _ = _error_text(raw)
            if status == 401 and attempt == 1:             # expired / revoked token: mint once and retry
                with self._auth_lock:
                    if self._token == token:
                        self._token = None
                continue
            if status == 429:
                after = headers.get("Retry-After") or headers.get("retry-after")
                self._metric(name, t0, "rate_limited", f"{code} {msg}")
                raise RateLimited(f"SAHI rate limit hit, retry in {after or 'a few'} seconds")
            text = f"SAHI {path}: HTTP {status} {code} {msg}".strip()
            self._last_error = text
            self._metric(name, t0, "error", text)
            if status == 404:
                raise NoData(text)
            raise ProviderError(text)
        raise ProviderError("SAHI token could not be renewed")

    def _request(self, path: str, params: dict, name: str) -> dict:
        """_get with patient retries on a 429 (the per-second window passes quickly)."""
        for wait in RATE_RETRY_WAITS:
            try:
                return self._get(path, params, name)
            except RateLimited:
                time.sleep(wait)
        return self._get(path, params, name)

    @staticmethod
    def _metric(name: str, t0: float, outcome: str, error: str = "") -> None:
        from app.admin import metrics

        metrics.broker(name, (time.perf_counter() - t0) * 1000, outcome, error)

    # ------------------------------------------------------------------ caches
    def _fresh(self, key: tuple, ttl: float):
        hit = self._cache.get(key)
        return hit[1] if hit and time.time() - hit[0] <= ttl else None

    def _put(self, key: tuple, value) -> None:
        if len(self._cache) > 400:
            self._cache.clear()
        self._cache[key] = (time.time(), value)

    def _key_lock(self, key: tuple) -> threading.Lock:
        """One fetch per identical request at a time: a burst of identical chart opens costs one call."""
        with self._key_locks_guard:
            if len(self._key_locks) > 400:
                self._key_locks = {k: v for k, v in self._key_locks.items() if v.locked()}
            return self._key_locks.setdefault(key, threading.Lock())

    # ------------------------------------------------------------------ market data
    def _check_ids(self) -> None:
        if not self.ids_ready:
            raise ProviderError("The instrument list is being updated from SAHI; prices are back in a minute")

    def quotes(self, tokens) -> dict[str, dict]:
        """SAHI quote rows (paise) keyed by instrument id string. Ids SAHI does not know are simply absent."""
        self._check_ids()
        ids = [str(t) for t in dict.fromkeys(str(t).strip() for t in tokens) if str(t).isdigit()]
        out: dict[str, dict] = {}
        for i in range(0, len(ids), MAX_IDS):
            res = self._request("/v1/marketdata/quotes", {"i": ids[i:i + MAX_IDS]}, "quotes")
            out.update(res.get("data") or {})
        return out

    def get_ltp(self, exchange: str, token: str) -> Decimal:
        """Last traded price in rupees (NoData when SAHI has none)."""
        self._check_ids()
        res = self._request("/v1/marketdata/ltp", {"i": [str(token)]}, "ltp")
        row = (res.get("data") or {}).get(str(token)) or {}
        if not row.get("last_trade_price"):
            raise NoData("No price returned")
        return rupees(row["last_trade_price"])  # type: ignore[return-value]

    def _fetch_candles(self, token: str, size: str, start: datetime, end: datetime, oi: bool) -> list[list]:
        """Raw SAHI candles [ts_ms, o, h, l, c, v(, oi)] over the window, paging backwards while SAHI says there is more."""
        frm, to = epoch_ms(start), epoch_ms(end)
        out: list[list] = []
        for _ in range(MAX_PAGES):
            params = {"instrument_id": str(token), "size": size, "from": frm, "to": to}
            if oi:
                params["oi"] = "true"
            res = self._request("/v1/marketdata/candles", params, "candles")
            page = (res.get("data") or res).get("candles") or []
            out = page + out
            if not (res.get("data") or res).get("has_more") or not page:
                break
            to = int(page[0][0]) - 1
        return out

    def _candles_cached(self, exchange: str, token: str, size: str, start: datetime, end: datetime, oi: bool) -> list[list]:
        self._check_ids()
        key = ("oi" if oi else "c", exchange, str(token), size, start.date().isoformat(), end.date().isoformat())
        ttl = OI_TTL if oi else (DAILY_CANDLE_TTL if size == "1d" else CANDLE_TTL)
        hit = self._fresh(key, ttl)
        if hit is not None:
            return hit  # type: ignore[return-value]
        with self._key_lock(key):
            hit = self._fresh(key, ttl)
            if hit is not None:
                return hit  # type: ignore[return-value]
            frm = epoch_ms(start)
            try:
                raw = self._fetch_candles(token, size, start, end, oi)
            except ProviderError as e:
                if isinstance(e, NoData):
                    raise
                last = self._candle_last.get((str(token), size, oi))
                if last and time.time() - last[0] <= STALE_CANDLES_MAX and last[1] <= frm:
                    log.warning("SAHI candle call failed (%s); serving the last good %s candles of %s", e, size, token)
                    return last[2]
                raise
            if not raw:
                raise NoData("No candles returned for this range")
            self._put(key, raw)
            if len(self._candle_last) > 500:
                self._candle_last.clear()
            self._candle_last[(str(token), size, oi)] = (time.time(), frm, raw)
            return raw

    def get_candles(self, exchange: str, token: str, interval: str, start: datetime, end: datetime) -> list[list]:
        """Rows [iso_ist_time, open, high, low, close, volume] in rupees. `interval` is a SAHI size: 1m 3m 5m 15m 30m 1h 1d."""
        raw = self._candles_cached(exchange, token, interval, start, end, False)
        if interval == "1d":
            raw = self._with_today(exchange, token, raw, end)
        return [[ist_iso(c[0]), c[1] / 100, c[2] / 100, c[3] / 100, c[4] / 100, c[5]] for c in raw]

    def _with_today(self, exchange: str, token: str, raw: list[list], end: datetime) -> list[list]:
        """SAHI's daily candles end at the last finished session: today's candle only appears after the day is over. While a
        chart asks up to today, build today's candle from today's 15-minute candles (open of the first, high / low of all,
        close of the latest, volume summed), so D / W / M charts show the running day like the broker's app."""
        today = datetime.now(IST).date()
        end_day = end.astimezone(IST).date() if end.tzinfo else end.date()
        if not raw or end_day < today or datetime.fromtimestamp(raw[-1][0] / 1000, IST).date() >= today:
            return raw
        try:
            intraday = self._candles_cached(exchange, token, "15m", datetime.combine(today, datetime.min.time()), end, False)
        except ProviderError:
            return raw                                         # no trades yet today (or a holiday): nothing to add
        rows = [c for c in intraday if datetime.fromtimestamp(c[0] / 1000, IST).date() == today]
        if not rows:
            return raw
        day = [rows[0][0], rows[0][1], max(c[2] for c in rows), min(c[3] for c in rows), rows[-1][4], sum(c[5] or 0 for c in rows)]
        return raw + [day]

    def get_oi_history(self, exchange: str, token: str, interval: str, start: datetime, end: datetime) -> list[dict]:
        """Open interest over time from the candles' OI column: [{"time": iso_ist, "oi": 7292050}, ...]."""
        raw = self._candles_cached(exchange, token, interval, start, end, True)
        return [{"time": ist_iso(c[0]), "oi": c[6]} for c in raw if len(c) > 6 and c[6] is not None]

    def option_chain(self, underlying_id: str, expiry: date | None = None) -> dict:
        """SAHI's chain of one expiry: {"underlying_id", "expiry", "last_price", "strikes": [{"strike", "ce", "pe"}]} (paise).
        Each leg carries OI, previous OI, volume, previous close, best bid / ask, implied volatility and Greeks."""
        self._check_ids()
        key = ("chain", str(underlying_id), expiry.isoformat() if expiry else "")
        hit = self._fresh(key, CHAIN_TTL)
        if hit is not None:
            return hit  # type: ignore[return-value]
        with self._key_lock(key):
            hit = self._fresh(key, CHAIN_TTL)
            if hit is not None:
                return hit  # type: ignore[return-value]
            params = {"underlying_id": str(underlying_id)}
            if expiry:
                params["expiry"] = expiry.isoformat()
            res = self._request("/v1/marketdata/optionchain", params, "optionchain")
            data = res.get("data") or res
            self._put(key, data)
            return data


provider = SahiProvider()
