"""Small defensive policies for Director's HTTP and camera metadata boundary."""
import ipaddress
import json
import re
import ssl
from pathlib import Path
from urllib.parse import urlsplit


class PortalRequestGuard:
    """Browser-origin isolation, not user authentication."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not scope["path"].startswith("/api/"):
            return await self.app(scope, receive, send)
        raw_headers = {key.lower(): value for key, value in scope.get("headers", [])}
        origin = raw_headers.get(b"origin")
        same_origin = False
        if origin is not None:
            try:
                parsed = urlsplit(origin.decode("latin1"))
                same_origin = (parsed.scheme in ("https", "http")
                               and parsed.netloc.lower() == raw_headers.get(b"host", b"").decode("latin1").lower()
                               and not (parsed.path or parsed.query or parsed.fragment))
            except ValueError:
                pass
        site = raw_headers.get(b"sec-fetch-site", b"").lower()
        denied = site in (b"cross-site", b"same-site") or (origin is not None and not same_origin)
        if scope["method"] not in ("GET", "HEAD", "OPTIONS"):
            # First-party clients attach the marker; old same-origin browser pages may still send Origin.
            needs_marker = not same_origin or scope["path"] == "/api/climate/set"
            denied |= needs_marker and raw_headers.get(b"x-hivemind") != b"1"
        if not denied:
            return await self.app(scope, receive, send)
        body = json.dumps({"detail": "Request origin rejected."}).encode()
        await send({"type":"http.response.start","status":403,"headers":[
            (b"content-type",b"application/json"),(b"cache-control",b"no-store"),
            (b"content-length",str(len(body)).encode()),
        ]})
        await send({"type":"http.response.body","body":body})


_PUBLIC_PORTAL_ASSETS = {"icon.svg", "manifest.json"}
_BUILD_ASSET_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.(?:js|css|svg|png|webp|ico|woff2?)")


def portal_asset(directory, name, *, build=False):
    """Allow only flat public artifacts; no sourcemap or legacy mount."""
    if not isinstance(name, str) or not (
        _BUILD_ASSET_NAME.fullmatch(name) if build else name in _PUBLIC_PORTAL_ASSETS
    ):
        return None
    directory = Path(directory)
    candidate = directory / name
    try:
        # Refuse symlinks in the served asset tree (including build directories)
        # rather than making files outside that tree accidentally public.
        if directory.is_symlink() or (build and directory.parent.is_symlink()):
            return None
        return candidate if candidate.is_file() and not candidate.is_symlink() else None
    except OSError:
        return None


def stream_metadata(value):
    """Project provider records down to the only fields needed by either UI."""
    if not isinstance(value, dict):
        return {}
    result = {}
    for name, info in value.items():
        name = str(name)
        if not name or len(name)>100 or any(ord(char)<32 for char in name):
            continue
        producers = info.get("producers") if isinstance(info,dict) else None
        result[name] = {"producer_count": len(producers) if isinstance(producers,list) else 0}
    return result


def managed_markdown(directory, name, *, snapshots=False):
    """Only intended first-party Markdown files may be read from managed folders."""
    if not isinstance(name,str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.md",name):
        return None
    if snapshots and not re.fullmatch(r"SOUL-\d{8}-\d{6}\.md",name):
        return None
    candidate = Path(directory) / name
    try:
        if candidate.is_symlink() or not candidate.is_file():
            return None
        return candidate
    except OSError:
        return None


def single_line_secret(value):
    """Credential storage uses one environment entry per line."""
    if not isinstance(value,str) or not value or len(value)>8192 or not value.isascii() or any(ord(char)<32 or ord(char)==127 for char in value):
        raise ValueError("Provide a nonempty credential on one line.")
    return value


def controller_tls(url, ca_bundle=None):
    target = urlsplit(url)
    if target.scheme != "https" or not target.hostname or target.username or target.password:
        raise ValueError("Configure the UniFi controller with an HTTPS URL.")
    if ca_bundle:
        return ssl.create_default_context(cafile=ca_bundle)
    # Compatible with the colocated, self-signed controller only.
    try:
        loopback = ipaddress.ip_address(target.hostname).is_loopback
    except ValueError:
        loopback = False
    return not loopback
