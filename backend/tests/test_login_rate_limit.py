from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from app.routers import deps


def test_login_rate_limit_returns_remaining_retry_seconds(monkeypatch):
    ip = "login-rate-limit-test"
    now = datetime(2026, 12, 16, tzinfo=timezone.utc)
    monkeypatch.setitem(
        deps.login_attempts,
        ip,
        [now] * deps.LOGIN_RATE_LIMIT,
    )
    monkeypatch.setattr(
        deps,
        "utc_now",
        lambda: now + timedelta(seconds=10.1),
    )

    with pytest.raises(HTTPException) as exc_info:
        deps.check_login_rate_limit(ip)

    assert exc_info.value.status_code == 429
    assert exc_info.value.headers["Retry-After"] == "290"
