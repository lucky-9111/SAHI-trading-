"""Forgot password: set a new password with the email + registered name; old sessions end; wrong guesses lock out."""
from tests.conftest import register


def _forgot(client, email="a@example.com", name="Trader", pw="newpass456"):
    return client.post("/api/auth/forgot-password", json={"email": email, "name": name, "new_password": pw})


def test_reset_with_email_and_name_sets_the_new_password_and_signs_out(client, auth):
    assert client.get("/api/auth/me", headers=auth).status_code == 200
    r = _forgot(client, email="A@Example.com", name="  trader ")
    assert r.status_code == 200, r.text
    assert client.get("/api/auth/me", headers=auth).status_code == 401           # old session revoked
    assert client.post("/api/auth/login", json={"email": "a@example.com", "password": "password123"}).status_code == 401
    assert client.post("/api/auth/login", json={"email": "a@example.com", "password": "newpass456"}).status_code == 200


def test_wrong_name_or_unknown_email_is_refused(client):
    register(client)
    assert _forgot(client, name="Someone Else").status_code == 400
    assert _forgot(client, email="nobody@example.com").status_code == 400
    assert client.post("/api/auth/login", json={"email": "a@example.com", "password": "password123"}).status_code == 200


def test_short_password_is_refused(client):
    register(client)
    assert _forgot(client, pw="short").status_code == 422


def test_repeated_wrong_guesses_lock_the_reset(client):
    register(client)
    codes = [_forgot(client, name=f"guess{i}").status_code for i in range(12)]
    assert 429 in codes
    assert _forgot(client).status_code == 429                                   # even the right name waits out the lock
