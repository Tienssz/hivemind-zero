"""Private household health storage (no providers, web handlers, or app secrets)."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import scrypt, sha256
import hmac
import json
import math
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
from threading import BoundedSemaphore
import time

# These are format/units checks, not clinical advice or diagnostic thresholds.
BOUNDS = {
    "weight": (1, 750),               # kg
    "blood_pressure": (20, 350),      # mmHg, systolic; diastolic is secondary
    "temperature": (20, 50),          # Celsius
    "sleep": (0, 1440),               # minutes
    "resting_heart_rate": (10, 300),   # beats per minute
    "steps": (0, 1_000_000),           # whole count
}
KINDS = frozenset(BOUNDS)
SOURCES = frozenset(("manual", "file", "withings", "google", "health_connect"))
MAX_PROFILES = 2
MAX_RECORDS = 50_000
MAX_BATCH = 1_000
MAX_PERIOD_DAYS = 366
MAX_SESSIONS = 12
SESSION_TTL = 8 * 60 * 60
LOGIN_WINDOW = 15 * 60
LOGIN_ACCOUNT_LIMIT = 8
LOGIN_PEER_LIMIT = 12
LOGIN_GLOBAL_LIMIT = 24
MAX_LOGIN_KEYS = 64
# OWASP scrypt alternative: 32 MiB work factor with parallelization cost 3.
SCRYPT_N, SCRYPT_R, SCRYPT_P = 1 << 15, 8, 3
_KDF_SLOTS = BoundedSemaphore(2)
_DUMMY_SALT = bytes(32)
_USER = re.compile(r"[a-z][a-z0-9_-]{1,39}")
_ID = re.compile(r"[a-f0-9]{32}")
_TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
_ISO = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})")
_REQUIRED = {"kind", "timestamp", "value", "source"}
_OPTIONAL = {"secondary", "pulse", "external_id"}


def _encode_password(value, *, enrollment=False):
    if not isinstance(value, str) or not value or len(value) > 1024:
        return None
    if enrollment and (len(value) < 15 or not value.strip() or not value.isprintable()):
        return None
    try:
        data = value.encode("utf-8")
    except UnicodeError:
        return None
    return data if len(data) <= 1024 else None


def _username(value):
    if not isinstance(value, str) or len(value) > 40 or not value.isascii():
        return None
    result = value.strip().lower()
    return result if _USER.fullmatch(result) else None


def _kdf(password, salt):
    return scrypt(password, salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P,
                  maxmem=64 * 1024 * 1024, dklen=32)


def _token_digest(token):
    if not isinstance(token, str) or not _TOKEN.fullmatch(token):
        return None
    return sha256(token.encode("ascii")).digest()


def _id(value):
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise PermissionError("Health account access is not available.")
    return value


def _stamp(value):
    if not isinstance(value, str) or not _ISO.fullmatch(value):
        raise ValueError("Health records require an ISO timestamp with time zone.")
    try:
        at = datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)
    except (ValueError, OverflowError):
        raise ValueError("Invalid health record timestamp.") from None
    if not 1900 <= at.year <= 2100:
        raise ValueError("Unsupported health record date.")
    return at.isoformat(timespec="microseconds").replace("+00:00", "Z")


def _number(value, bounds, *, integer=False):
    if type(value) not in (int, float) or not bounds[0] <= value <= bounds[1] or not math.isfinite(value):
        raise ValueError("Measurement is outside the expected format or units.")
    if integer and value != int(value):
        raise ValueError("Expected a whole-number measurement.")
    return int(value) if integer else float(value) or 0.0


def _record(record):
    if not isinstance(record, dict) or not _REQUIRED <= record.keys() or record.keys() - (_REQUIRED | _OPTIONAL):
        raise ValueError("Invalid health record fields.")
    kind, source = record["kind"], record["source"]
    if not isinstance(kind, str) or kind not in KINDS or not isinstance(source, str) or source not in SOURCES:
        raise ValueError("Unsupported health record kind or source.")
    timestamp = _stamp(record["timestamp"])
    value = _number(record["value"], BOUNDS[kind], integer=kind == "steps")
    secondary = pulse = None
    if kind == "blood_pressure":
        secondary = _number(record.get("secondary"), (10, 250))
        if secondary >= value:
            raise ValueError("Systolic pressure must be above diastolic pressure.")
        if "pulse" in record:
            pulse = _number(record["pulse"], (10, 350))
    elif "secondary" in record or "pulse" in record:
        raise ValueError("Secondary pressure or pulse only belongs to a blood pressure record.")
    external = None
    if "external_id" in record:
        raw = record["external_id"]
        if not isinstance(raw, str) or not 1 <= len(raw) <= 256 or not raw.strip() or not raw.isprintable():
            raise ValueError("Invalid provider record reference.")
        external = sha256(f"{source}\0{kind}\0{raw}".encode("utf-8")).digest()
    fingerprint = sha256(json.dumps([kind, timestamp, value, secondary, pulse],
                                    separators=(",", ":"), allow_nan=False).encode("utf-8")).digest()
    return kind, timestamp, value, secondary, pulse, source, external, fingerprint


def validate_record(record):
    """Check a record before preview without touching storage."""
    _record(record)


class Store:
    def __init__(self, path, *, clock=time.time):
        if not str(path) or str(path) == ":memory:":
            raise ValueError("A private on-disk health database is required.")
        self.path, self.clock = Path(path), clock
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            info = self.path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
                raise PermissionError("Health database must be a private regular file.") from None
        else:
            os.close(fd)
        with self._connect() as conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS profiles (
                    id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
                    salt BLOB NOT NULL, password_hash BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS enroll_invites (
                    digest BLOB PRIMARY KEY, username TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL, expires REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    digest BLOB PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
                    created REAL NOT NULL, expires REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS sessions_owner ON sessions(profile_id, created);
                CREATE TABLE IF NOT EXISTS login_attempts (
                    bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS shares (
                    owner TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
                    reader TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
                    kind TEXT NOT NULL, PRIMARY KEY(owner, reader, kind), CHECK(owner != reader)
                );
                CREATE INDEX IF NOT EXISTS shares_reader ON shares(reader, owner);
                CREATE TABLE IF NOT EXISTS records (
                    owner TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
                    kind TEXT NOT NULL, timestamp TEXT NOT NULL, value REAL NOT NULL,
                    secondary REAL, pulse REAL, source TEXT NOT NULL, external_hash BLOB, fingerprint BLOB NOT NULL,
                    UNIQUE(owner, fingerprint), UNIQUE(owner, external_hash)
                );
                CREATE INDEX IF NOT EXISTS records_owner_time ON records(owner, timestamp DESC);
            """)

    @contextmanager
    def _connect(self, *, write=False, snapshot=False):
        conn = sqlite3.connect(self.path, timeout=3.0)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                conn.execute("PRAGMA foreign_keys=ON")
                conn.execute("PRAGMA secure_delete=ON")
                if write:
                    conn.execute("BEGIN IMMEDIATE")
                elif snapshot:
                    conn.execute("BEGIN")
                yield conn
        finally:
            conn.close()

    @staticmethod
    def _profile(conn, profile_id):
        row = conn.execute("SELECT id, username, name FROM profiles WHERE id=?", (_id(profile_id),)).fetchone()
        if row is None:
            raise PermissionError("Health account access is not available.")
        return dict(row)

    def ensure_lan_profiles(self, defaults=(("owner", "Owner"), ("partner", "Partner"))):
        """Idempotently ensure trusted home LAN profiles exist without passphrase enrollment."""
        with self._connect(write=True) as conn:
            for username, name in defaults:
                row = conn.execute("SELECT id, username, name FROM profiles WHERE username=?", (username,)).fetchone()
                if row is None:
                    conn.execute(
                        "INSERT INTO profiles (id, username, name, salt, password_hash) VALUES (?, ?, ?, ?, ?)",
                        (secrets.token_hex(16), username, name, secrets.token_bytes(32), secrets.token_bytes(32)),
                    )
            rows = conn.execute(
                "SELECT id, username, name FROM profiles "
                "ORDER BY CASE username WHEN 'owner' THEN 0 WHEN 'partner' THEN 1 ELSE 2 END, rowid"
            ).fetchall()
            return [dict(row) for row in rows]

    @staticmethod
    def _profile_name(username, name):
        user = _username(username)
        if not user or not isinstance(name, str) or not 1 <= len(name.strip()) <= 60 or len(name) > 60 or not name.isprintable():
            raise ValueError("Choose a valid health username and display name.")
        return user, name.strip()

    def issue_invite(self, username, name, ttl_seconds=86400):
        """Trusted deployment hook, never a public endpoint; reissue replaces prior code."""
        user, name = self._profile_name(username,name)
        if type(ttl_seconds) is not int or not 60 <= ttl_seconds <= 86400:
            raise ValueError("Health invitations are valid for at most 24 hours.")
        token = secrets.token_urlsafe(32)
        with self._connect(write=True) as conn:
            now = self.clock()
            conn.execute("DELETE FROM enroll_invites WHERE expires<=?",(now,))
            if conn.execute("SELECT 1 FROM profiles WHERE username=?",(user,)).fetchone():
                raise ValueError("That Health profile already exists.")
            profiles = conn.execute("SELECT COUNT(*) FROM profiles").fetchone()[0]
            reserved = conn.execute("SELECT COUNT(*) FROM enroll_invites WHERE username!=?",(user,)).fetchone()[0]
            if profiles + reserved >= MAX_PROFILES:
                raise ValueError("Both Health profile slots are already used or reserved.")
            conn.execute("""INSERT INTO enroll_invites VALUES (?,?,?,?)
                         ON CONFLICT(username) DO UPDATE SET digest=excluded.digest,name=excluded.name,expires=excluded.expires""",
                         (_token_digest(token),user,name,now+ttl_seconds))
        return token

    def redeem_invite(self, invite, password, peer=None):
        """Atomically exchange a one-use invite for its preassigned profile and private session."""
        digest = _token_digest(invite)
        data = _encode_password(password,enrollment=True)
        if data is None:
            raise ValueError("Choose a passphrase of at least 15 characters.")
        if digest is None or not _KDF_SLOTS.acquire(blocking=False):
            return None
        try:
            # Unknown codes never reach the expensive KDF. Setup and sign-in
            # have separate budgets so a busy sign-in window cannot consume an invite.
            with self._connect(write=True) as conn:
                now = self.clock()
                if not self._take_attempt(conn,None,peer,now,prefix="setup:"):
                    return None
                row = conn.execute("SELECT username,name FROM enroll_invites WHERE digest=? AND expires>?",
                                   (digest,now)).fetchone()
            if row is None:
                return None
            salt = secrets.token_bytes(32)
            password_hash = _kdf(data,salt)
            token, owner = secrets.token_urlsafe(32), secrets.token_hex(16)
            with self._connect(write=True) as conn:
                now = self.clock()
                claim = conn.execute("DELETE FROM enroll_invites WHERE digest=? AND expires>?",(digest,now))
                if not claim.rowcount:
                    return None
                if conn.execute("SELECT COUNT(*) FROM profiles").fetchone()[0] >= MAX_PROFILES:
                    return None
                conn.execute("INSERT INTO profiles VALUES (?,?,?,?,?)",
                             (owner,row["username"],row["name"],salt,password_hash))
                conn.execute("INSERT INTO sessions VALUES (?,?,?,?)",(_token_digest(token),owner,now,now+SESSION_TTL))
            return token
        finally:
            _KDF_SLOTS.release()

    def create_profile(self, username, name, password):
        """Operator provisioning only. Do not mount as a public route."""
        user, name = self._profile_name(username,name)
        data = _encode_password(password, enrollment=True)
        if not data:
            raise ValueError("Choose a passphrase of at least 15 characters.")
        salt = secrets.token_bytes(32)
        with _KDF_SLOTS:
            password_hash = _kdf(data, salt)
        profile = {"id": secrets.token_hex(16), "username": user, "name": name.strip()}
        with self._connect(write=True) as conn:
            profiles = conn.execute("SELECT COUNT(*) FROM profiles").fetchone()[0]
            reserved = conn.execute("SELECT COUNT(*) FROM enroll_invites WHERE expires>? AND username!=?",
                                    (self.clock(),user)).fetchone()[0]
            if profiles + reserved >= MAX_PROFILES:
                raise ValueError("Both health profile slots are already used or reserved.")
            # A console recovery profile cannot leave an older bootstrap live.
            conn.execute("DELETE FROM enroll_invites WHERE username=?",(user,))
            try:
                conn.execute("INSERT INTO profiles VALUES (?,?,?,?,?)",
                             (profile["id"], user, profile["name"], salt, password_hash))
            except sqlite3.IntegrityError:
                raise ValueError("Health username is unavailable.") from None
        return profile

    @staticmethod
    def _take_attempt(conn, user, peer, now, prefix="login:"):
        conn.execute("DELETE FROM login_attempts WHERE expires<=?", (now,))
        buckets = [(prefix+"all", LOGIN_GLOBAL_LIMIT)]
        if user:
            buckets.append((prefix+"account:" + user, LOGIN_ACCOUNT_LIMIT))
        if isinstance(peer, str) and 1 <= len(peer) <= 100 and peer.isascii():
            buckets.append((prefix+"peer:" + sha256(peer.encode("ascii")).hexdigest(), LOGIN_PEER_LIMIT))
        existing = dict(conn.execute("SELECT bucket, count FROM login_attempts"))
        if any(existing.get(bucket, 0) >= limit for bucket, limit in buckets):
            return False
        if len(existing) + sum(bucket not in existing for bucket, _ in buckets) > MAX_LOGIN_KEYS:
            return False
        for bucket, _ in buckets:
            conn.execute("""INSERT INTO login_attempts VALUES (?, 1, ?)
                            ON CONFLICT(bucket) DO UPDATE SET count=count+1""",
                         (bucket, now + LOGIN_WINDOW))
        return True

    def login(self, username, password, peer=None):
        data, user = _encode_password(password), _username(username)
        if data is None or not _KDF_SLOTS.acquire(blocking=False):
            return None
        try:
            with self._connect(write=True) as conn:
                now = self.clock()
                row = conn.execute("SELECT id, salt, password_hash FROM profiles WHERE username=?",
                                   (user,)).fetchone()
                if not self._take_attempt(conn, user if row else None, peer, now):
                    return None
            expected = row["password_hash"] if row else bytes(32)
            actual = _kdf(data, row["salt"] if row else _DUMMY_SALT)
            if not hmac.compare_digest(actual, expected) or row is None:
                return None
            token = secrets.token_urlsafe(32)
            with self._connect(write=True) as conn:
                now = self.clock()
                conn.execute("DELETE FROM sessions WHERE expires<=?", (now,))
                conn.execute("""DELETE FROM sessions WHERE digest IN
                                (SELECT digest FROM sessions WHERE profile_id=?
                                 ORDER BY created DESC, rowid DESC LIMIT -1 OFFSET ?)""",
                             (row["id"], MAX_SESSIONS - 1))
                conn.execute("INSERT INTO sessions VALUES (?,?,?,?)",
                             (_token_digest(token), row["id"], now, now + SESSION_TTL))
            return token
        finally:
            _KDF_SLOTS.release()

    def authenticate(self, token):
        digest = _token_digest(token)
        if digest is None:
            return None
        with self._connect() as conn:
            row = conn.execute("""SELECT p.id,p.username,p.name FROM sessions s JOIN profiles p ON p.id=s.profile_id
                                  WHERE s.digest=? AND s.expires>?""", (digest, self.clock())).fetchone()
            return dict(row) if row else None

    def logout(self, token):
        digest = _token_digest(token)
        if digest is not None:
            with self._connect(write=True) as conn:
                conn.execute("DELETE FROM sessions WHERE digest=?", (digest,))

    def subjects(self, owner_id):
        with self._connect(snapshot=True) as conn:
            own = self._profile(conn, owner_id)
            peers = conn.execute("""SELECT DISTINCT p.id, p.name FROM shares s JOIN profiles p ON p.id=s.owner
                                    WHERE s.reader=? ORDER BY p.name, p.id""", (owner_id,))
            return [{"id":own["id"], "name":own["name"], "own":True},
                    *[{"id":row["id"], "name":row["name"], "own":False} for row in peers]]

    def peers(self, owner_id):
        with self._connect(snapshot=True) as conn:
            self._profile(conn, owner_id)
            peers = conn.execute("SELECT id,name FROM profiles WHERE id!=? ORDER BY name,id", (owner_id,)).fetchall()
            return [{"id":row["id"], "name":row["name"], "share_kinds":[
                item[0] for item in conn.execute("SELECT kind FROM shares WHERE owner=? AND reader=? ORDER BY kind",
                                                (owner_id, row["id"]))]} for row in peers]

    def set_share(self, owner_id, peer_id, kinds):
        if not isinstance(kinds, list) or len(kinds) > len(KINDS) or any(
            not isinstance(kind, str) or kind not in KINDS for kind in kinds
        ) or len(kinds) != len(set(kinds)):
            raise ValueError("Choose supported measurement types to share.")
        with self._connect(write=True) as conn:
            self._profile(conn, owner_id)
            self._profile(conn, peer_id)
            if owner_id == peer_id:
                raise ValueError("Choose the other health profile.")
            conn.execute("DELETE FROM shares WHERE owner=? AND reader=?", (owner_id, peer_id))
            conn.executemany("INSERT INTO shares VALUES (?,?,?)", ((owner_id, peer_id, kind) for kind in kinds))

    @staticmethod
    def _projection(rows):
        result = []
        for row in rows:
            item = {key:row[key] for key in ("kind", "timestamp", "value", "source")}
            if item["kind"] == "steps":
                item["value"] = int(item["value"])
            item.update({key:row[key] for key in ("secondary", "pulse") if row[key] is not None})
            result.append(item)
        return result

    def read(self, viewer_id, subject_id, days=30):
        if type(days) is not int or not 1 <= days <= MAX_PERIOD_DAYS:
            raise ValueError("Invalid health date range.")
        threshold = datetime.fromtimestamp(self.clock() - days * 86400, timezone.utc).isoformat(
            timespec="microseconds").replace("+00:00", "Z")
        with self._connect(snapshot=True) as conn:
            self._profile(conn, viewer_id)
            _id(subject_id)
            if subject_id != viewer_id and not conn.execute(
                "SELECT 1 FROM shares WHERE owner=? AND reader=?", (subject_id, viewer_id)
            ).fetchone():
                raise PermissionError("Health account access is not available.")
            return self._projection(conn.execute("""
                SELECT kind,timestamp,value,secondary,pulse,source FROM records r
                WHERE r.owner=? AND r.timestamp>=? AND
                      (r.owner=? OR EXISTS (SELECT 1 FROM shares s
                       WHERE s.owner=r.owner AND s.reader=? AND s.kind=r.kind))
                ORDER BY timestamp DESC, kind, value LIMIT ?
                """, (subject_id, threshold, viewer_id, viewer_id, MAX_RECORDS)))

    def insert(self, owner_id, records):
        if not isinstance(records, list) or len(records) > MAX_BATCH:
            raise ValueError(f"Health imports are limited to {MAX_BATCH} records per batch.")
        fields = [_record(record) for record in records]
        with self._connect(write=True) as conn:
            self._profile(conn, owner_id)
            before = conn.execute("SELECT COUNT(*) FROM records WHERE owner=?", (owner_id,)).fetchone()[0]
            change = conn.total_changes
            conn.executemany("INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
                             ((owner_id, *row) for row in fields))
            added = conn.total_changes - change
            if before + added > MAX_RECORDS:
                raise ValueError("Health record limit reached. Export before deleting old data.")
            return {"added":added, "duplicates":len(fields) - added}

    def export(self, owner_id):
        with self._connect(snapshot=True) as conn:
            self._profile(conn, owner_id)
            return self._projection(conn.execute("""
                SELECT kind,timestamp,value,secondary,pulse,source FROM records WHERE owner=?
                ORDER BY timestamp DESC, kind, value LIMIT ?
                """, (owner_id, MAX_RECORDS)))

    def delete(self, owner_id):
        """Clear this user's records only. Backups and upstream providers are untouched."""
        with self._connect(write=True) as conn:
            self._profile(conn, owner_id)
            return conn.execute("DELETE FROM records WHERE owner=?", (owner_id,)).rowcount
