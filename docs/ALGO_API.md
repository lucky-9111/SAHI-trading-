# SAHI Paper Trading API (for algos)

Use your paper-trading account from your own code: live prices, candles, the option chain, and paper orders.

- **Full docs:** open `http://<server>/api-docs.html` (today http://65.2.73.71/api-docs.html). Source: `frontend/public/api-docs.html`.
- **Register an app / get a key:** in the app, Profile → **API apps**. The key (`sahi_…`) is shown once; send it as `X-API-Key`.
- **Python client:** [examples/sahi_algo.py](examples/sahi_algo.py).

## How it works (for developers of this repo)

| Piece | Where |
|---|---|
| Key model (`api_keys`: name, scope, prefix, SHA-256 hash, optional account, last used, revoked) | `backend/app/models/admin.py` `ApiKey` |
| Register / list / revoke (browser session only) | `backend/app/api/apikeys.py` (`/api/keys`) |
| Key sign-in, allowed paths, blocked writes, read-only scope, rate limit (10/s, burst 30) | `backend/app/api/deps.py` (`_key_user`) |
| One-portfolio keys | `deps.owned_account`, `api/accounts.py` `list_accounts` |
| WebSocket with a key (`X-API-Key` header or `?api_key=`), re-checked every 30 s | `backend/app/live/ws.py` |
| App screen | `frontend/src/pages/ApiKeysPage.tsx` (route `/api-keys`) |
| Tests | `backend/tests/test_api_keys.py` |

Rules: a key reaches only market data, instruments, F&O, accounts (orders, positions, trades, ledger), watchlists, notifications and
strategies. It can never manage keys, change the password, move funds, create portfolios, change risk / order settings, or use
admin / developer endpoints. `read` keys cannot place, cancel, exit or modify (calculator POSTs are allowed).
