import hashlib
import re
import threading
import time
from datetime import datetime, timedelta, timezone

from fastapi import Depends, Header, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.security import decode_token
from app.database.session import get_db
from app.models import TradingAccount, User
from app.models.admin import ApiKey, UserSession

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
TOUCH_EVERY = timedelta(seconds=30)

# ---- API keys (registered API apps, for algos) ------------------------------------------------------------------------------------
KEY_PREFIX = "sahi_"
# What a key may reach: market data, instruments, F&O, the user's trading accounts (orders, positions, trades), watchlists,
# notifications, strategies. Never sign-in / password / key management, admin or developer tools.
KEY_PATHS = ("/api/market", "/api/instruments", "/api/derivatives", "/api/accounts", "/api/strategies", "/api/watchlists",
             "/api/notifications", "/api/auth/me")
# Inside those, writes a key may never make: moving virtual funds, opening accounts, risk / order settings, syncing the master.
KEY_DENIED_WRITES = re.compile(r"^/api/accounts/?$|/deposit$|/withdraw$|/risk$|/order-settings$|^/api/instruments/sync")
# POSTs that only calculate (allowed to a read-only key)
KEY_READ_POSTS = re.compile(r"/orders/preview$|/basket/margin$|^/api/derivatives/analyze$")
KEY_RATE = 10.0          # requests per second per key (burst KEY_BURST): the market data behind it is itself rate-limited
KEY_BURST = 30.0
_buckets: dict[int, list[float]] = {}
_bucket_lock = threading.Lock()


def hash_key(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def _rate_ok(key_id: int) -> bool:
    now = time.monotonic()
    with _bucket_lock:
        tokens, at = _buckets.get(key_id, [KEY_BURST, now])
        tokens = min(KEY_BURST, tokens + (now - at) * KEY_RATE)
        if tokens < 1:
            _buckets[key_id] = [tokens, now]
            return False
        _buckets[key_id] = [tokens - 1, now]
        return True


def key_owner(db: Session, key: str) -> tuple[User, ApiKey] | None:
    """(user, key row) of a live API key: not revoked, its user still active. None otherwise."""
    if not key.startswith(KEY_PREFIX):
        return None
    row = db.scalar(select(ApiKey).where(ApiKey.key_hash == hash_key(key)))
    if row is None or row.revoked_at is not None:
        return None
    user = db.get(User, row.user_id)
    if not user or not user.is_active:
        return None
    return user, row


def _key_user(request: Request, key: str, db: Session) -> User:
    found = key_owner(db, key)
    if found is None:
        raise HTTPException(401, "Invalid or revoked API key")
    user, row = found
    path, method = request.url.path, request.method
    if not path.startswith(KEY_PATHS):
        raise HTTPException(403, "API keys cannot use this endpoint")
    if method not in SAFE_METHODS:
        if KEY_DENIED_WRITES.search(path):
            raise HTTPException(403, "API keys cannot change funds, accounts or risk settings")
        if row.scope != "trade" and not KEY_READ_POSTS.search(path):
            raise HTTPException(403, "This API key is read-only: register a key with the 'trade' permission to place orders")
    if not _rate_ok(row.id):
        raise HTTPException(429, f"Rate limit: at most {KEY_RATE:g} requests per second per API key")
    now = datetime.now(timezone.utc)
    if row.last_used_at is None or now - _utc(row.last_used_at) > TOUCH_EVERY:
        row.last_used_at = now
        row.last_ip = (request.client.host if request.client else "")[:64]
        db.commit()
    user._read_only = False
    user._session_id = None
    user._api_key_id = row.id
    user._api_account_id = row.account_id
    return user


def _utc(t: datetime) -> datetime:
    return t.replace(tzinfo=timezone.utc) if t.tzinfo is None else t


def session_alive(db: Session, sid, user_id) -> bool:
    """True while this sign-in session is live: not signed out or revoked, not expired, and its user is still active."""
    sess = db.get(UserSession, sid) if sid is not None else None
    if not sess or sess.user_id != user_id or sess.revoked_at is not None or _utc(sess.expires_at) < datetime.now(timezone.utc):
        return False
    user = db.get(User, user_id)
    return bool(user and user.is_active)


def current_user(request: Request, authorization: str = Header(default=""), x_api_key: str = Header(default=""),
                 db: Session = Depends(get_db)) -> User:
    """The signed-in user. The token must name a live session: signed out, revoked by an admin, expired or a disabled user -> 401.
    A read-only "view as" session can only read (GET). An `X-API-Key` header (a registered API app) is the other way in."""
    scheme, _, token = authorization.partition(" ")
    if x_api_key or token.startswith(KEY_PREFIX):
        return _key_user(request, x_api_key or token, db)
    data = decode_token(token) if scheme.lower() == "bearer" else None
    if not data or "sid" not in data:
        raise HTTPException(401, "Not authenticated")
    if not session_alive(db, data["sid"], data["sub"]):
        raise HTTPException(401, "Your session has ended. Please sign in again.")
    sess = db.get(UserSession, data["sid"])
    now = datetime.now(timezone.utc)
    user = db.get(User, data["sub"])
    if sess.read_only and request.method not in SAFE_METHODS:
        raise HTTPException(403, "Read-only view: changes are not allowed while viewing as another user")
    if now - _utc(sess.last_seen) > TOUCH_EVERY:
        sess.last_seen = now
        db.commit()
    user._read_only = bool(sess.read_only)
    user._session_id = sess.id
    return user


def owned_account(account_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)) -> TradingAccount:
    """Authorization: an account is only reachable by its owner (portfolio separation)."""
    acc = db.get(TradingAccount, account_id)
    if not acc or acc.user_id != user.id:
        raise HTTPException(404, "Account not found")
    locked = getattr(user, "_api_account_id", None)
    if locked is not None and locked != acc.id:
        raise HTTPException(403, "This API key is limited to another trading account")
    return acc
