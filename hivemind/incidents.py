"""Local, bounded incident storage and ASGI integration; no service dependencies."""
import asyncio
import hashlib
import json
import re
import secrets
import sqlite3
import time
import traceback
from datetime import datetime, timezone
from threading import Lock
from urllib.parse import parse_qs, urlsplit

MAX_BODY = 8192
MAX_ROWS = 500
MAX_AGE = 30 * 86400
PREFIX = "/api/incidents"
STATUS = ("open", "triaged", "fixed", "ignored")
KINDS = ("unhandled_error", "unhandled_rejection", "api_5xx", "render_crash", "playback_error")
ROUTES = set("status heartbeat household cameras auth chat conversations talk transcribe vault unifi settings cinemind models skills identity memory power graph climate automations health members releases ops app".split())
CODE = re.compile(r"HM-[0-9A-F]{4}")
FRAMES = {"director.py", "incidents.py", "auth_manager.py", "household.py", "router.py", "tools.py", "unifi_bridge.py", "climate.py", "members.py", "pipeline.py", "ops.py", "automation_engine.py", "automation_routes.py", "automation_runtime.py", "health_routes.py", "health_store.py", "scene_studio.py"}


# A client can bypass the browser classifier. Accept only fixed outputs, never
# arbitrary crash text, names, interpolated identifiers or query strings.
CLIENT_CRASH_LABELS = {
    "render_crash": "Portal render failed",
    "unhandled_error": "Unexpected script error",
}
CLIENT_ERROR_NAMES = frozenset((
    "Error", "TypeError", "ReferenceError", "RangeError", "SyntaxError", "URIError",
    "EvalError", "AggregateError", "AbortError", "NetworkError", "NotSupportedError",
    "InvalidStateError", "SecurityError", "QuotaExceededError", "UnknownError",
))
CLIENT_ERROR_MESSAGES = frozenset((
    "Cannot read a property of null", "Cannot read a property of undefined",
    "Cannot set a property on a missing value", "Tried to call a non-function",
    "Referenced an undefined binding", "Maximum call stack size exceeded",
    "Network request failed", "Could not load a script chunk",
    "React maximum update depth exceeded", "React rendered fewer hooks than expected",
    "React rendered more hooks than expected", "React invalid hook call",
    "React production invariant failed", "Unexpected input while parsing",
    "Unclassified client exception",
))


def client_crash_message(payload, kind):
    name, message = payload.get("error_name"), payload.get("error_message")
    if not isinstance(name, str) or name not in CLIENT_ERROR_NAMES:
        name = "UnknownError"
    if not isinstance(message, str) or message not in CLIENT_ERROR_MESSAGES:
        message = "Unclassified client exception"
    return f"{name}: {message}"[:140] if "error_name" in payload or "error_message" in payload else CLIENT_CRASH_LABELS[kind]


class IncidentError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def redact(value, size=500):
    if not isinstance(value, str):
        return ""
    value = re.sub(r"[\x00-\x1f\x7f]+", " ", value[:MAX_BODY])
    value = re.sub(r"\b(?:https?|file|blob|magnet):[^\s<>\"']+", "[url]", value, flags=re.I)
    value = re.sub(r"/a/[^/\s]+", "/a/[redacted]", value, flags=re.I)
    value = re.sub(r"\b(?:bearer|basic)\s+[^\s,;\"']+", "[redacted]", value, flags=re.I)
    value = re.sub(r"\b(?:authorization|(?:set[-_ ]?)?cookie)\b\s*[\"']?\s*[:=].*", "[redacted]", value, flags=re.I)
    value = re.sub(r"""\b(?:[\w-]*(?:token|secret|password)|api[-_]?key|credential)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s&,;]+)""", "[redacted]", value, flags=re.I)
    value = re.sub(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", "[redacted]", value, flags=re.I)
    value = re.sub(r"\b[A-Za-z0-9_+./=-]{24,}\b", "[redacted]", value)
    return value.strip()[:size]


def route_key(value):
    if not isinstance(value, str):
        return ""
    path = re.split("[?#]", value[:256], maxsplit=1)[0].lower()
    if path == "/":
        return path
    if path.startswith("/api/"):
        parts = path.split("/")[2:]
        return "/api/" + parts[0] + ("/:resource" if len(parts) > 1 else "") if parts[0] in ROUTES else "/api/:resource"
    return ""


def safe_stack(value):
    if not isinstance(value, str):
        return ""
    return "\n".join(line for line in value[:MAX_BODY].splitlines()[:20]
                     if re.fullmatch(r"(?:[a-z_]+\.py|(?:index|react|icons|AskView|MemoryView|SystemView|AutomationsView)-[\w-]{4,24}\.js):\d{1,7}(?::\d{1,7})?", line)
                     and (not line.split(":")[0].endswith(".py") or line.split(":")[0] in FRAMES))[:4000]


def when(stamp):
    return datetime.fromtimestamp(stamp, timezone.utc).isoformat(timespec="milliseconds")


class IncidentStore:
    def __init__(self, connect, version, clock=time.time, cap=MAX_ROWS):
        self.connect, self.version, self.clock, self.cap = connect, version, clock, cap

    def init(self):
        with self.connect() as conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS incidents(
                  id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE NOT NULL, fingerprint TEXT UNIQUE NOT NULL,
                  source TEXT NOT NULL, severity TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL,
                  stack TEXT, route TEXT, app_version TEXT, device TEXT, context_json TEXT,
                  count INTEGER NOT NULL DEFAULT 1, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
                  status TEXT NOT NULL DEFAULT 'open', fixed_commit TEXT, resolution_note TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_incidents_status_seen ON incidents(status,last_seen DESC);
            """)
            self._prune_age(conn, self.clock())
            conn.execute("""DELETE FROM incidents WHERE id IN (SELECT id FROM incidents
                            ORDER BY (status IN ('fixed','ignored')), count DESC,last_seen DESC,id DESC
                            LIMIT -1 OFFSET ?)""", (self.cap,))

    @staticmethod
    def _prune_age(conn, now):
        conn.execute("DELETE FROM incidents WHERE last_seen < ?", (when(now-MAX_AGE),))

    def record(self, payload, source="client"):
        if not isinstance(payload, dict) or payload.get("kind") not in KINDS or payload.get("severity") not in ("crash", "error", "warn"):
            raise IncidentError(400, "Invalid incident.")
        kind, severity = payload["kind"], payload["severity"]
        route, stack = route_key(payload.get("route")), safe_stack(payload.get("stack"))
        message = (client_crash_message(payload, kind) if source == "client" and kind in CLIENT_CRASH_LABELS
                   else redact(payload.get("message")) or "Unexpected error")
        device = payload.get("device")
        status = payload.get("context", {}).get("status") if isinstance(payload.get("context"), dict) else None
        context = json.dumps({"status": status} if type(status) is int and 400 <= status <= 599 else {})
        normalized = re.sub(r"\d+", "#", " ".join(message.lower().split()))
        fingerprint = hashlib.sha256(json.dumps([source, kind, route, stack.split("\n")[0], normalized]).encode()).hexdigest()
        now = self.clock()
        instant = when(now)
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            self._prune_age(conn, now)
            match = conn.execute("SELECT code FROM incidents WHERE fingerprint=?", (fingerprint,)).fetchone()
            if match:
                conn.execute("""UPDATE incidents SET count=count+1,last_seen=?,app_version=?,route=?,context_json=?,
                             status=CASE WHEN status='fixed' THEN 'open' ELSE status END WHERE fingerprint=?""",
                             (instant, self.version, route, context, fingerprint))
                return match[0]
            for _ in range(32):
                code = "HM-" + secrets.token_hex(2).upper()
                result = conn.execute("""INSERT OR IGNORE INTO incidents
                    (code,fingerprint,source,severity,kind,message,stack,route,app_version,device,context_json,first_seen,last_seen)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (code,fingerprint,source,severity,kind,message,stack,route,self.version,
                     device if device in ("desktop","mobile","tv") else "",context,instant,instant))
                if result.rowcount:
                    conn.execute("""DELETE FROM incidents WHERE id IN (SELECT id FROM incidents WHERE code!=?
                                 ORDER BY (status IN ('fixed','ignored')),count DESC,last_seen DESC,id DESC
                                 LIMIT -1 OFFSET ?)""", (code,self.cap-1))
                    return code
            raise sqlite3.OperationalError("Incident reference unavailable")

    def list(self, status="open", limit=50):
        if status not in (*STATUS, "all") or type(limit) is not int or not 1 <= limit <= 100:
            raise IncidentError(400, "Invalid incident filter.")
        where = "last_seen>=?" if status == "all" else "last_seen>=? AND status=?"
        args = (when(self.clock()-MAX_AGE),) if status == "all" else (when(self.clock()-MAX_AGE),status)
        with self.connect() as conn:
            rows = conn.execute("SELECT code,source,severity,kind,message,stack,route,app_version,device,context_json,"
                                "count,first_seen,last_seen,status,fixed_commit,resolution_note FROM incidents WHERE "
                                + where + " ORDER BY last_seen DESC,id DESC LIMIT ?", (*args,limit)).fetchall()
        return [dict(row) for row in rows]

    def update(self, code, payload):
        if not isinstance(payload, dict) or payload.get("status") not in STATUS:
            raise IncidentError(400, "Invalid incident status.")
        status, commit, note = payload["status"], payload.get("fixed_commit"), payload.get("resolution_note")
        if commit is not None and (not isinstance(commit, str) or not re.fullmatch("[a-fA-F0-9]{7,40}",commit)):
            raise IncidentError(400, "Invalid commit.")
        with self.connect() as conn:
            changed = conn.execute("""UPDATE incidents SET status=?,fixed_commit=COALESCE(?,fixed_commit),
                                    resolution_note=COALESCE(?,resolution_note) WHERE code=?""",
                                   (status,commit if status=="fixed" else None,redact(note) if note is not None else None,code))
            if not changed.rowcount:
                raise IncidentError(404, "Incident not found.")


class RateLimit:
    def __init__(self, clock=time.monotonic):
        self.clock, self.windows, self.lock = clock, {}, Lock()

    def allow(self, address):
        minute = int(self.clock() // 60)
        with self.lock:
            old, hits = self.windows.get(address, (None, 0))
            if old != minute:
                if len(self.windows) >= 1024:
                    self.windows = {key: pair for key,pair in self.windows.items() if pair[0] == minute}
                if len(self.windows) >= 1024:
                    return False
                hits = 0
            if hits >= 20:
                return False
            self.windows[address] = (minute,hits+1)
            return True


async def json_response(send, status, data, code=None):
    raw = json.dumps(data).encode()
    headers = [(b"content-type", b"application/json"), (b"cache-control", b"no-store"),
               (b"content-length", str(len(raw)).encode())]
    if code:
        headers.append((b"x-incident-code", code.encode()))
    await send({"type":"http.response.start","status":status,"headers":headers})
    await send({"type":"http.response.body","body":raw})


async def read_body(receive, headers):
    if headers.get("content-type","").split(";",1)[0].lower() != "application/json":
        raise IncidentError(415,"Expected JSON.")
    try:
        if int(headers.get("content-length",0)) > MAX_BODY:
            raise IncidentError(413,"Request too large.")
    except ValueError:
        raise IncidentError(400,"Invalid request size.") from None
    data = bytearray()
    while True:
        event = await receive()
        if event["type"] != "http.request":
            raise IncidentError(400,"Request interrupted.")
        chunk = event.get("body", b"")
        if len(data)+len(chunk) > MAX_BODY:
            raise IncidentError(413,"Request too large.")
        data.extend(chunk)
        if not event.get("more_body"):
            break
    try:
        return json.loads(data)
    except (ValueError, RecursionError):
        raise IncidentError(400,"Invalid JSON.") from None


class IncidentMiddleware:
    def __init__(self, app, store):
        self.app, self.store, self.rate = app, store, RateLimit()

    async def api(self, scope, receive, send):
        headers = {k.decode("latin1").lower():v.decode("latin1") for k,v in scope.get("headers",[])}
        path, method = scope["path"], scope["method"]
        try:
            origin = headers.get("origin")
            if origin:
                try:
                    trusted = urlsplit(origin).scheme in ("http","https") and urlsplit(origin).netloc == headers.get("host")
                except ValueError:
                    trusted = False
            else:
                trusted = True
            if headers.get("x-hivemind") != "1" or not trusted:
                raise IncidentError(403,"Request origin rejected.")
            if path == PREFIX and method == "POST":
                if not self.rate.allow((scope.get("client") or ("unknown",))[0]):
                    raise IncidentError(429,"Too many incident reports.")
                code = await asyncio.to_thread(self.store.record, await read_body(receive,headers))
                return await json_response(send,200,{"ok":True,"code":code})
            if path == PREFIX and method == "GET":
                query = parse_qs(scope.get("query_string",b"").decode("latin1"),max_num_fields=16)
                try:
                    limit = int(query.get("limit",["50"])[0])
                except ValueError:
                    raise IncidentError(400,"Invalid incident limit.") from None
                items = await asyncio.to_thread(self.store.list,query.get("status",["open"])[0],limit)
                return await json_response(send,200,{"items":items})
            match = re.fullmatch(r"/api/incidents/(HM-[0-9A-F]{4})/status",path)
            if match and method == "POST":
                await asyncio.to_thread(self.store.update,match[1],await read_body(receive,headers))
                return await json_response(send,200,{"ok":True})
            raise IncidentError(404,"Unknown incident action.")
        except IncidentError as error:
            await json_response(send,error.status,{"detail":str(error)})
        except ValueError:
            await json_response(send,400,{"detail":"Invalid incident request."})
        except Exception:
            await json_response(send,500,{"detail":"Incident reporting unavailable."})

    async def failure(self, path, status, error=None):
        try:
            frames = [] if error is None else traceback.extract_tb(error.__traceback__, limit=-20)
            stack = "\n".join(f"{frame.filename.replace(chr(92),'/').split('/')[-1]}:{frame.lineno}" for frame in reversed(frames))
            return await asyncio.to_thread(self.store.record,
                {"kind":"api_5xx","severity":"error","route":path,"message":str(error) if error else "Unexpected server response",
                 "stack":stack,"context":{"status":status}},"server")
        except Exception:
            return None

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope,receive,send)
        path = scope["path"]
        if path.startswith(("/api/health/", "/health-auth/")):
            return await self.app(scope,receive,send)
        if path == PREFIX or path.startswith(PREFIX + "/"):
            return await self.api(scope,receive,send)
        started = replaced = False

        async def wrapped(event):
            nonlocal started,replaced
            if replaced:
                return
            if event["type"] == "http.response.start":
                started = True
                if event["status"] == 500:
                    replaced = True
                    code = await self.failure(path,500)
                    return await json_response(send,500,{"detail":"Internal error", **({"incident_code":code} if code else {})},code)
            await send(event)

        try:
            await self.app(scope,receive,wrapped)
        except Exception as error:
            if replaced:
                return
            code = await self.failure(path,500,error)
            if started:
                raise
            await json_response(send,500,{"detail":"Internal error", **({"incident_code":code} if code else {})},code)
