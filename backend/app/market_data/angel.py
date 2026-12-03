"""Angel One SmartAPI provider. Credentials come from env only and never leave the backend."""
import logging
import re
import threading
import time
from datetime import datetime

from app.core.config import get_settings
from app.market_data.provider import NoData, NotConfigured, ProviderError, RateLimited

log = logging.getLogger(__name__)

# Use the OS certificate store (fixes CERTIFICATE_VERIFY_FAILED behind antivirus/proxy TLS inspection).
try:
    import truststore

    truststore.inject_into_ssl()
except Exception:  # pragma: no cover
    log.warning("truststore unavailable; using default CA bundle")


def _silence_sdk_logs():
    """The SmartAPI SDK logs request bodies (client code, MPIN, TOTP) on errors. Never let that reach our logs."""
    try:
        import logzero

        logzero.loglevel(logging.CRITICAL)
        logzero.logger.disabled = True
    except Exception:  # pragma: no cover
        pass


MIN_CALL_GAP = 0.4  # seconds between ANY two Angel calls (quote / ltp endpoints allow ~10 req/s)
# The historical (candle) endpoint is far stricter in practice than its documented 3 req/s: calls 0.5-1.5 s apart are refused with
# "Access denied because of exceeding access rate" (measured 2026-12-01), and the budget is shared by every process on the API key.
HIST_CALL_GAP = 1.1
SESSION_TTL = 6 * 3600
CANDLE_TTL = 20.0         # seconds, intraday candles: the same chart opened twice (or by a re-render) must not cost two Angel calls
OI_TTL = 120.0            # seconds, OI history (5-minute points)
DAILY_CANDLE_TTL = 300.0  # seconds, ONE_DAY candles (D / W / M charts): the past does not change, today's bar moves with live ticks
STALE_CANDLES_MAX = 6 * 3600  # while Angel is rate limiting, an older copy of the same chart beats "Chart unavailable"
RATE_RETRY_WAITS = (1.5, 3.0)  # patient retries after a rate-limit refusal (outside the lock, so other calls keep flowing)
RATE_LIMIT_CODES = {"AB1004", "AB1021"}  # AB1021 = "Too many requests"
_RATE_LIMIT_TEXT = re.compile(r"access rate|rate limit|too many requests|access denied", re.I)


def is_rate_limit(text: str = "", code: str = "") -> bool:
    """Angel's refusal for calling too fast: a non-JSON 403 body ("Access denied because of exceeding access rate"), AB1004 or AB1021.
    Matched on whole phrases: a bare "rate" substring also catches unrelated errors ("generate", "separate") and retries them for nothing."""
    return code in RATE_LIMIT_CODES or bool(_RATE_LIMIT_TEXT.search(text or ""))


class AngelProvider:
    def __init__(self, client_factory=None):
        self._client = None
        self._logged_in_at = 0.0
        self._last_call = 0.0
        self._last_by: dict[str, float] = {}
        self._last_error: str | None = None
        self._last_ok: float | None = None
        self._lock = threading.Lock()
        self._candle_cache: dict[tuple, tuple[float, list]] = {}
        self._candle_last: dict[tuple, tuple[float, str, list]] = {}  # (exchange, token, interval) -> (fetched at, fromdate, rows)
        self._candle_fetch = threading.Lock()  # one candle fetch at a time: a burst of chart opens must not burst Angel
        self._factory = client_factory  # injectable for tests

    @staticmethod
    def configured() -> bool:
        s = get_settings()
        return all([s.angel_api_key, s.angel_client_code, s.angel_password, s.angel_totp_secret])

    def status(self) -> dict:
        if not self.configured():
            return {"state": "DISCONNECTED", "reason": "Angel One credentials are not set in backend/.env",
                    "last_updated": None}
        if self._last_error and not self._last_ok:
            return {"state": "DISCONNECTED", "reason": self._last_error, "last_updated": None}
        # Historical candles are not a live tick feed, so never claim LIVE here.
        state = "DELAYED" if self._last_ok else "DISCONNECTED"
        reason = "Historical candles only (no live tick feed yet)" if self._last_ok else "No successful request yet"
        return {"state": state, "reason": reason,
                "last_updated": datetime.fromtimestamp(self._last_ok).isoformat() if self._last_ok else None}

    def _login(self):
        s = get_settings()
        if not self.configured():
            raise NotConfigured("Angel One credentials are not set in backend/.env")
        for env_name, value in (("ANGEL_API_KEY", s.angel_api_key), ("ANGEL_CLIENT_CODE", s.angel_client_code),
                                ("ANGEL_PASSWORD", s.angel_password), ("ANGEL_TOTP_SECRET", s.angel_totp_secret)):
            if not (value.isascii() and value.isprintable() and " " not in value):
                self._last_error = (f"{env_name} in backend/.env has invalid characters (spaces or non-English "
                                    "symbols). Copy the real value again, not the hidden dots.")
                raise ProviderError(self._last_error)
        try:
            import pyotp
            if self._factory:
                client = self._factory()
            else:
                _silence_sdk_logs()
                from SmartApi import SmartConnect
                _silence_sdk_logs()
                client = SmartConnect(api_key=s.angel_api_key)
            res = client.generateSession(s.angel_client_code, s.angel_password,
                                         pyotp.TOTP(s.angel_totp_secret).now())
        except NotConfigured:
            raise
        except Exception as e:
            self._last_error = f"Login failed: {type(e).__name__}"
            raise ProviderError(self._last_error) from e
        if not res or not res.get("status"):
            msg = (res or {}).get("message", "unknown error")
            self._last_error = f"Angel One login rejected: {msg}"
            raise ProviderError(self._last_error)
        self._client, self._logged_in_at, self._last_error = client, time.time(), None
        log.info("Angel One session established")

    def refresh(self) -> None:
        """Forget the session so the next call logs in again (done once a day before the open). Never called on a 403: that is a rate limit."""
        with self._lock:
            self._client = None

    def session(self):
        """The logged-in SmartConnect client (logs in when needed). Used by the live websocket feed."""
        with self._lock:
            self._ensure()
            return self._client

    def _ensure(self):
        if self._client is None or time.time() - self._logged_in_at > SESSION_TTL:
            self._login()

    def get_candles(self, exchange: str, token: str, interval: str, start: datetime, end: datetime) -> list[list]:
        params = {"exchange": exchange, "symboltoken": token, "interval": interval,
                  "fromdate": start.strftime("%Y-%m-%d %H:%M"), "todate": end.strftime("%Y-%m-%d %H:%M")}
        # Keyed by day, not minute: "now" moves every minute, and a minute-precise key would never hit the cache.
        key = (exchange, token, interval, params["fromdate"][:10], params["todate"][:10])
        ttl = DAILY_CANDLE_TTL if interval == "ONE_DAY" else CANDLE_TTL
        hit = self._fresh_candles(key, ttl)
        if hit is not None:
            return hit
        with self._candle_fetch:
            hit = self._fresh_candles(key, ttl)  # the same chart may have been fetched while we waited
            if hit is not None:
                return hit
            try:
                res = self._request(lambda c: c.getCandleData(params), "candles")
            except RateLimited:
                stale = self._stale_candles(exchange, token, interval, params["fromdate"])
                if stale is not None:
                    log.warning("Angel One rate limited; serving the last good %s candles of token %s", interval, token)
                    return stale
                raise
            except ProviderError as e:
                if isinstance(e, NoData):
                    raise
                # a dropped connection / timeout: the last good chart (a few minutes old at most) beats an error
                stale = self._stale_candles(exchange, token, interval, params["fromdate"])
                if stale is not None:
                    log.warning("Angel One candle call failed (%s); serving the last good %s candles of token %s", e, interval, token)
                    return stale
                raise
            data = res.get("data") or []
            if not data:
                raise NoData("No candles returned for this range")
            if len(self._candle_cache) > 200:
                self._candle_cache.clear()
            if len(self._candle_last) > 500:
                self._candle_last.clear()
            now = time.time()
            self._candle_cache[key] = (now, data)
            self._candle_last[(exchange, token, interval)] = (now, params["fromdate"], data)
            return data

    def get_oi_history(self, exchange: str, token: str, interval: str, start: datetime, end: datetime) -> list[dict]:
        """Open interest of a futures / options contract over time: [{"time": "2026-12-03T15:15:00+05:30", "oi": 7292050.0}, ...].
        Cached like intraday candles (the same strikes are asked for by every analytics view)."""
        params = {"exchange": exchange, "symboltoken": token, "interval": interval,
                  "fromdate": start.strftime("%Y-%m-%d %H:%M"), "todate": end.strftime("%Y-%m-%d %H:%M")}
        key = ("oi", exchange, token, interval, params["fromdate"][:10], params["todate"][:10])
        hit = self._fresh_candles(key, OI_TTL)
        if hit is not None:
            return hit
        res = self._request(lambda c: c.getOIData(params), "oi")
        data = res.get("data") or []
        if len(self._candle_cache) > 200:
            self._candle_cache.clear()
        self._candle_cache[key] = (time.time(), data)
        return data

    def _fresh_candles(self, key: tuple, ttl: float) -> list | None:
        hit = self._candle_cache.get(key)
        return hit[1] if hit and time.time() - hit[0] <= ttl else None

    def _stale_candles(self, exchange: str, token: str, interval: str, fromdate: str) -> list | None:
        """The last good rows of this chart, when recent enough and covering the requested start."""
        last = self._candle_last.get((exchange, token, interval))
        if last and time.time() - last[0] <= STALE_CANDLES_MAX and last[1] <= fromdate:
            return last[2]
        return None

    def get_market_data(self, exchange_tokens: dict[str, list[str]]) -> list[dict]:
        """Batch quotes (up to 50 tokens): ltp, previous close, change, volume."""
        res = self._request(lambda c: c.getMarketData("FULL", exchange_tokens), "quote")
        return (res.get("data") or {}).get("fetched") or []

    def get_ltp(self, exchange: str, trading_symbol: str, token: str):
        from decimal import Decimal

        res = self._request(lambda c: c.ltpData(exchange, trading_symbol, token), "ltp")
        ltp = (res.get("data") or {}).get("ltp")
        if ltp is None:
            raise NoData("No price returned")
        return Decimal(str(ltp))

    def _request(self, call, name: str = "other") -> dict:
        for wait in RATE_RETRY_WAITS:
            try:
                return self._measured(call, name)
            except RateLimited:
                time.sleep(wait)  # outside the provider lock: quotes and other calls keep flowing meanwhile
        return self._measured(call, name)

    def _measured(self, call, name: str) -> dict:
        """One call, recorded for the developer console (count, time, errors, rate limits). Nothing extra is sent to Angel One."""
        from app.admin import metrics

        t0 = time.perf_counter()
        try:
            res = self._request_once(call, name)
        except RateLimited as e:
            metrics.angel(name, (time.perf_counter() - t0) * 1000, "rate_limited", str(e))
            raise
        except ProviderError as e:
            metrics.angel(name, (time.perf_counter() - t0) * 1000, "error", str(e))
            raise
        metrics.angel(name, (time.perf_counter() - t0) * 1000, "ok")
        return res

    def _request_once(self, call, name: str = "other") -> dict:
        """The lock only serialises login and the spacing between call STARTS (Angel's per-second limits). The network call itself
        runs outside it: a slow or timing-out request (a candle fetch can hang for 7 s) must not hold up quotes, chains and orders."""
        for attempt in (1, 2):
            with self._lock:
                self._ensure()
                client = self._client
                now = time.time()
                wait = MIN_CALL_GAP - (now - self._last_call)
                hist = name in ("candles", "oi")   # the historical candle and OI endpoints share one strict budget
                if hist:
                    wait = max(wait, HIST_CALL_GAP - (now - self._last_by.get("hist", 0.0)))
                if wait > 0:
                    time.sleep(wait)
                self._last_call = self._last_by[name] = time.time()
                if hist:
                    self._last_by["hist"] = self._last_call
            try:
                res = call(client)
            except Exception as e:
                if is_rate_limit(str(e)):
                    raise RateLimited("Angel One rate limit hit, retry in a few seconds") from e
                self._last_error = f"Request failed: {type(e).__name__}"
                raise ProviderError(self._last_error) from e
            if res and res.get("status"):
                self._last_ok = time.time()
                return res
            code = str((res or {}).get("errorcode", ""))
            if attempt == 1 and code in ("AG8001", "AG8002", "AB1010"):  # invalid/expired token
                with self._lock:
                    if self._client is client:
                        self._client = None  # force a fresh login (once, even if several calls saw the expiry), retry once
                continue
            if is_rate_limit(str((res or {}).get("message", "")), code):
                raise RateLimited("Angel One rate limit hit, retry in a few seconds")
            raise ProviderError((res or {}).get("message") or "Angel One returned an error")
        raise ProviderError("Angel One session could not be re-established")


provider = AngelProvider()
