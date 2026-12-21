"""Minimal client for the SAHI Paper Trading API (docs: http://<server>/api-docs.html, docs/ALGO_API.md).

    pip install requests websockets
    set SAHI_API_KEY=sahi_...            (PowerShell: $env:SAHI_API_KEY="sahi_...")
    python sahi_algo.py

Register a key in the app: Profile -> API apps. Paper trading only: orders are simulated on your virtual portfolio.
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from typing import Any, Callable

import requests
import websockets

BASE = os.environ.get("SAHI_BASE_URL", "http://65.2.73.71")


class SahiError(RuntimeError):
    def __init__(self, status: int, detail: Any):
        super().__init__(f"{status}: {detail}")
        self.status, self.detail = status, detail


class Sahi:
    def __init__(self, api_key: str | None = None, base: str = BASE):
        self.base = base.rstrip("/")
        self.s = requests.Session()
        self.s.headers["X-API-Key"] = api_key or os.environ["SAHI_API_KEY"]

    # ---- plumbing
    def _call(self, method: str, path: str, **kw) -> Any:
        for attempt in range(4):
            r = self.s.request(method, f"{self.base}/api{path}", timeout=15, **kw)
            if r.status_code in (429, 503) and attempt < 3:        # rate limit / no fresh price: back off and retry
                time.sleep(0.5 * 2 ** attempt)
                continue
            if r.status_code >= 400:
                try:
                    detail = r.json().get("detail")
                except ValueError:
                    detail = r.text
                raise SahiError(r.status_code, detail)
            return r.json()

    # ---- market data
    def search(self, q: str, limit: int = 10) -> list[dict]:
        return self._call("GET", "/instruments/search", params={"q": q, "limit": limit})

    def quote(self, symbol: str, exchange: str = "NSE") -> dict:
        return self._call("GET", f"/market/quote/{symbol}", params={"exchange": exchange})

    def candles(self, symbol: str, timeframe: str = "5m", exchange: str = "NSE") -> list[dict]:
        return self._call("GET", "/market/candles", params={"symbol": symbol, "timeframe": timeframe, "exchange": exchange})["candles"]

    def ticks(self, keys: list[str]) -> dict:
        return self._call("GET", "/market/ticks", params={"s": ",".join(keys)})["ticks"]

    def expiries(self, underlying: str) -> dict:
        return self._call("GET", f"/derivatives/{underlying}/expiries")

    def option_chain(self, underlying: str, expiry: str, window: int | None = 10) -> dict:
        params = {"expiry": expiry, **({"window": window} if window else {})}
        return self._call("GET", f"/derivatives/{underlying}/chain", params=params)

    # ---- trading
    def accounts(self) -> list[dict]:
        return self._call("GET", "/accounts")

    def place_order(self, account_id: int, **order) -> dict:
        """symbol, side, quantity, order_type=MARKET|LIMIT|SL|SL-M|AUTO, exchange, product, limit_price, trigger_price,
        stop_loss, target, validity, idempotency_key. Check the returned status: a refused order is REJECTED."""
        return self._call("POST", f"/accounts/{account_id}/orders", json=order)

    def preview(self, account_id: int, **order) -> dict:
        return self._call("POST", f"/accounts/{account_id}/orders/preview", json=order)

    def orders(self, account_id: int, status: str = "all") -> list[dict]:
        return self._call("GET", f"/accounts/{account_id}/orders", params={"status": status})

    def order(self, account_id: int, order_id: int) -> dict:
        return self._call("GET", f"/accounts/{account_id}/orders/{order_id}")

    def cancel(self, account_id: int, order_id: int) -> dict:
        return self._call("POST", f"/accounts/{account_id}/orders/{order_id}/cancel")

    def positions(self, account_id: int) -> list[dict]:
        return self._call("GET", f"/accounts/{account_id}/positions")

    def exit(self, account_id: int, position_id: int, quantity: int | None = None, idempotency_key: str | None = None) -> dict:
        return self._call("POST", f"/accounts/{account_id}/positions/{position_id}/exit",
                          json={"quantity": quantity, "idempotency_key": idempotency_key})

    def set_levels(self, account_id: int, position_id: int, stop_loss: float | None = None, target: float | None = None) -> dict:
        return self._call("PATCH", f"/accounts/{account_id}/positions/{position_id}", json={"stop_loss": stop_loss, "target": target})

    def trades(self, account_id: int) -> list[dict]:
        return self._call("GET", f"/accounts/{account_id}/trades")

    # ---- streaming
    async def stream(self, keys: list[str], on_tick: Callable[[str, float], Any],
                     on_orders: Callable[[list[str]], Any] | None = None) -> None:
        """Live ticks for EXCHANGE:TOKEN keys (from quote()["token"] or the option chain), reconnecting with a backoff."""
        url = self.base.replace("https://", "wss://").replace("http://", "ws://") + "/ws/ticks"
        delay = 1
        while True:
            try:
                async with websockets.connect(url, additional_headers={"X-API-Key": self.s.headers["X-API-Key"]}) as ws:
                    await ws.send(json.dumps({"op": "subscribe", "symbols": keys}))
                    delay = 1
                    async for raw in ws:
                        m = json.loads(raw)
                        if m["type"] == "tick":
                            on_tick(m["k"], m["ltp"])
                        elif m["type"] == "orders_changed" and on_orders:
                            on_orders(m["events"])
            except websockets.exceptions.InvalidStatus as e:
                raise SahiError(401, f"WebSocket refused: {e}") from e
            except (OSError, websockets.exceptions.ConnectionClosed) as e:
                if isinstance(e, websockets.exceptions.ConnectionClosed) and e.rcvd and e.rcvd.code == 4401:
                    raise SahiError(401, "API key invalid or revoked") from e
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30)


if __name__ == "__main__":
    api = Sahi()
    acc = api.accounts()[0]
    print(f"Portfolio {acc['name']} · balance {acc['balance']}")
    q = api.quote("RELIANCE")
    print("RELIANCE", q["ltp"])
    print("open positions:", len(api.positions(acc["id"])))
    asyncio.run(api.stream([f"NSE:{q['token']}"], on_tick=lambda k, p: print(k, p),
                           on_orders=lambda ev: print("orders:", ev)))
