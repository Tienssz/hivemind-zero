"""Private ASGI backend; run under a different, unprivileged user than Director/Ask."""
from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

from cryptography.fernet import Fernet
from fastapi import FastAPI

from health_credentials import CredentialStore
from health_providers import providers_from_env
from health_routes import HealthPrivacy, health_router, trusted_origin
from health_store import Store
from portal_safety import PortalRequestGuard


def create_app(env=None):
    env = os.environ if env is None else env
    origin = trusted_origin(env.get("DIRECTOR_HEALTH_ORIGIN",""))
    raw = env.get("DIRECTOR_HEALTH_DB_PATH","")
    raw_tokens = env.get("DIRECTOR_HEALTH_CREDENTIALS_PATH","")
    if not raw or not Path(raw).is_absolute():
        origin = ""
    if not raw_tokens and raw:
        raw_tokens = str(Path(raw).with_name("health-providers.db"))
    db_path, keys_path = Path(raw), Path(raw_tokens)
    if db_path == keys_path or db_path.name in {"director.db","automations.db","vault.db","household.db"}:
        origin = ""
    key = env.get("DIRECTOR_HEALTH_ENCRYPTION_KEY","")
    try:
        use_credentials = bool(origin and raw_tokens and keys_path.is_absolute() and Fernet(key.encode("ascii")))
    except (ValueError,UnicodeError):
        use_credentials = False

    def private_path(path, other):
        if (path.is_symlink() or path.name in {"director.db","automations.db","vault.db","household.db"}
                or path.resolve()==other.resolve()
                or (path.exists() and other.exists() and path.samefile(other))):
            raise RuntimeError("Health database must be a dedicated private file.")
        path.parent.mkdir(parents=True,mode=0o700,exist_ok=True)
        if path.parent.stat().st_mode & 0o077:
            raise RuntimeError("Health requires an owner-only database directory.")
        return path

    @lru_cache(maxsize=1)
    def get_store():
        return Store(private_path(db_path,keys_path))

    @lru_cache(maxsize=1)
    def get_credentials():
        return CredentialStore(private_path(keys_path,db_path),key)

    app=FastAPI(title="Private Hivemind Health",docs_url=None,redoc_url=None,openapi_url=None)
    app.add_middleware(PortalRequestGuard)
    app.add_middleware(HealthPrivacy)
    app.include_router(health_router(get_store,origin=origin,
                       get_credentials=get_credentials if use_credentials else None,
                       providers=providers_from_env(env) if use_credentials else None))
    return app


app=create_app()
