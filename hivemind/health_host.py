"""Private first-party Health page and API. No shared Director upstream."""
from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import urlsplit

from fastapi.responses import FileResponse, PlainTextResponse

from health_routes import trusted_origin
from health_service import create_app
from portal_safety import portal_asset


_HEADERS = (
    (b"cache-control", b"no-store, private"),
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"no-referrer"),
    (b"x-robots-tag", b"noindex, nofollow"),
    (b"x-frame-options", b"DENY"),
    (b"permissions-policy", b"camera=(), microphone=(), geolocation=()"),
    (b"content-security-policy", b"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"),
)


class HealthHost:
    def __init__(self, backend, dist: Path, origin: str):
        self.backend = backend
        self.dist = dist
        self.host = urlsplit(origin).netloc.encode("ascii") if origin else b""

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.backend(scope, receive, send)

        async def secure_send(message):
            if message["type"] == "http.response.start":
                keys = {key for key, _ in _HEADERS}
                headers = [(key, value) for key, value in message.get("headers", []) if key.lower() not in keys]
                message = {**message, "headers": [*headers, *_HEADERS]}
            await send(message)

        hosts = [value.lower() for key, value in scope.get("headers", []) if key.lower() == b"host"]
        if not self.host or scope["scheme"] != "https" or hosts != [self.host]:
            response = PlainTextResponse("Open your private Hivemind Health link.", status_code=421)
            return await response(scope, receive, secure_send)

        path = scope["path"]
        if path.startswith(("/api/health/", "/health-auth/")):
            return await self.backend(scope, receive, secure_send)
        if scope["method"] not in {"GET", "HEAD"}:
            response = PlainTextResponse("Not found.", status_code=404)
        elif path == "/":
            page = self.dist / "health.html"
            response = (FileResponse(page, media_type="text/html")
                        if not self.dist.is_symlink() and not page.is_symlink() and page.is_file()
                        else PlainTextResponse("Health is not available yet.", status_code=503))
        elif path.startswith("/assets/"):
            asset = portal_asset(self.dist / "assets", path.removeprefix("/assets/"), build=True)
            response = FileResponse(asset) if asset else PlainTextResponse("Not found.", status_code=404)
        else:
            response = PlainTextResponse("Not found.", status_code=404)
        return await response(scope, receive, secure_send)


def create_host(env=None):
    env = os.environ if env is None else env
    dist = Path(env.get("DIRECTOR_HEALTH_STATIC", "/opt/hivemind-health/static/dist"))
    origin = trusted_origin(env.get("DIRECTOR_HEALTH_ORIGIN", ""))
    if not dist.is_absolute():
        origin = ""
    return HealthHost(create_app(env), dist, origin)


app = create_host()
