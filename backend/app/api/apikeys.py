"""Register API apps: personal API keys for algos and scripts (docs/ALGO_API.md).

Only a signed-in browser session manages keys (an API key cannot create, list or revoke keys). The key is shown once, at creation;
the server keeps only its SHA-256 hash. A key acts as its user, limited to market data and trading (see app.api.deps.KEY_PATHS);
'read' keys cannot place, modify, cancel or exit; a key can be tied to one trading account."""
import secrets
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import KEY_PREFIX, KEY_RATE, current_user, hash_key
from app.database.session import get_db
from app.models import TradingAccount, User
from app.models.admin import ApiKey

router = APIRouter(prefix="/api/keys", tags=["api keys"])
MAX_KEYS = 10


class KeyIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    scope: Literal["read", "trade"] = "trade"
    account_id: int | None = None


def _browser_only(user: User) -> User:
    if getattr(user, "_api_key_id", None) is not None:
        raise HTTPException(403, "API keys are managed from the app, not with an API key")
    if getattr(user, "_read_only", False):
        raise HTTPException(403, "Not available while viewing as another user")
    return user


def _out(k: ApiKey, accounts: dict[int, str]) -> dict:
    return {"id": k.id, "name": k.name, "scope": k.scope, "prefix": k.prefix + "…", "account_id": k.account_id,
            "account_name": accounts.get(k.account_id) if k.account_id else None,
            "created_at": k.created_at, "last_used_at": k.last_used_at, "last_ip": k.last_ip or None}


def _accounts(db: Session, user_id: int) -> dict[int, str]:
    return dict(db.execute(select(TradingAccount.id, TradingAccount.name).where(TradingAccount.user_id == user_id)).all())


@router.get("")
def list_keys(user: User = Depends(current_user), db: Session = Depends(get_db)):
    _browser_only(user)
    rows = db.scalars(select(ApiKey).where(ApiKey.user_id == user.id, ApiKey.revoked_at.is_(None)).order_by(ApiKey.id.desc()))
    accs = _accounts(db, user.id)
    return {"keys": [_out(k, accs) for k in rows], "max_keys": MAX_KEYS, "rate_per_second": KEY_RATE}


@router.post("", status_code=201)
def create_key(body: KeyIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _browser_only(user)
    live = db.scalar(select(func.count()).select_from(ApiKey).where(ApiKey.user_id == user.id, ApiKey.revoked_at.is_(None))) or 0
    if live >= MAX_KEYS:
        raise HTTPException(400, f"At most {MAX_KEYS} API keys: revoke one you no longer use")
    if body.account_id is not None:
        acc = db.get(TradingAccount, body.account_id)
        if not acc or acc.user_id != user.id:
            raise HTTPException(404, "Account not found")
    key = KEY_PREFIX + secrets.token_urlsafe(32)
    row = ApiKey(user_id=user.id, name=body.name.strip(), scope=body.scope, prefix=key[:12], key_hash=hash_key(key),
                 account_id=body.account_id)
    db.add(row)
    db.commit()
    return {**_out(row, _accounts(db, user.id)), "api_key": key,
            "note": "Copy this key now: it is shown only once. Send it as the X-API-Key header."}


@router.delete("/{key_id}")
def revoke_key(key_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _browser_only(user)
    row = db.get(ApiKey, key_id)
    if not row or row.user_id != user.id or row.revoked_at is not None:
        raise HTTPException(404, "API key not found")
    row.revoked_at = datetime.now(timezone.utc)
    db.commit()
    return {"ok": True}
