"""Private, separately encrypted provider links and one-use consent state."""
from __future__ import annotations

import base64
import fcntl
import hmac
import json
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path

from cryptography.fernet import Fernet


class LinkConflict(ValueError):
    pass


class CredentialStore:
    def __init__(self, path: Path, key: str, clock=time.time):
        self.path = path
        self.clock = clock
        self.fernet = Fernet(key.encode("ascii"))
        self.index_key = base64.urlsafe_b64decode(key)
        with self._db() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS health_provider_links(
                    owner TEXT NOT NULL, provider TEXT NOT NULL, account TEXT NOT NULL,
                    sealed BLOB NOT NULL, last_sync REAL, PRIMARY KEY(owner, provider),
                    UNIQUE(provider, account)
                );
                CREATE TABLE IF NOT EXISTS health_provider_ownership(
                    provider TEXT NOT NULL, account TEXT NOT NULL, owner TEXT NOT NULL,
                    PRIMARY KEY(provider, account)
                );
                CREATE TABLE IF NOT EXISTS health_oauth_pending(
                    state TEXT PRIMARY KEY, owner TEXT NOT NULL, provider TEXT NOT NULL,
                    session TEXT NOT NULL, verifier BLOB, expires REAL NOT NULL,
                    UNIQUE(owner, provider)
                );
            """)

    def _index(self, prefix, value):
        return hmac.digest(self.index_key, (prefix + ":" + value).encode(), "sha256").hex()

    @staticmethod
    def _open_private(path):
        fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            import stat
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError("A dedicated regular credential file is required.")
            os.fchmod(fd, 0o600)
        except BaseException:
            os.close(fd)
            raise
        return fd

    @contextmanager
    def _db(self, write=False):
        os.close(self._open_private(self.path))
        db = sqlite3.connect(self.path, timeout=3.0)
        db.row_factory = sqlite3.Row
        try:
            with db:
                db.execute("PRAGMA secure_delete=ON")
                if write:
                    db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    @contextmanager
    def exclusive(self):
        """One mutation or provider fetch at a time across local server workers."""
        fd = self._open_private(self.path.with_suffix(".lock"))
        with os.fdopen(fd, "rb") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise LinkConflict("A Health connection is busy. Try again shortly.") from None
            yield

    def begin(self, owner, provider, session, uses_pkce):
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(48) if uses_pkce else None
        challenge = base64.urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=") if verifier else None
        sealed = self.fernet.encrypt(verifier.encode()) if verifier else None
        with self._db(write=True) as db:
            db.execute("DELETE FROM health_oauth_pending WHERE expires<=?", (self.clock(),))
            db.execute("INSERT OR REPLACE INTO health_oauth_pending VALUES (?,?,?,?,?,?)",
                       (self._index("state",state),owner,provider,self._index("session",session),
                        sealed,self.clock()+600))
        return state, challenge

    def claim(self, owner, provider, session, state):
        lookup = (self._index("state",state),owner,provider,self._index("session",session),self.clock())
        with self._db(write=True) as db:
            row = db.execute("""SELECT verifier FROM health_oauth_pending
                    WHERE state=? AND owner=? AND provider=? AND session=? AND expires>?""",lookup).fetchone()
            if row is None:
                return False, None
            db.execute("DELETE FROM health_oauth_pending WHERE state=?", (lookup[0],))
            return True, self.fernet.decrypt(row["verifier"]).decode() if row["verifier"] else None

    def link(self, owner, provider, tokens, *, synced=False):
        token_data = dict(tokens)
        subject = token_data.get("account_id")
        if not isinstance(subject,str) or not 1<=len(subject)<=256 or not subject.isprintable():
            raise ValueError("Provider account could not be verified.")
        for field in ("access_token","refresh_token"):
            if not isinstance(token_data.get(field),str) or not 1<=len(token_data[field])<=8192:
                raise ValueError("Provider authorization is incomplete.")
        identity = self._index(provider,subject)
        ciphertext = self.fernet.encrypt(json.dumps(token_data,allow_nan=False).encode())
        with self._db(write=True) as db:
            claimed = db.execute("SELECT owner FROM health_provider_ownership WHERE provider=? AND account=?",
                                 (provider,identity)).fetchone()
            if claimed and claimed["owner"] != owner:
                raise LinkConflict("This provider account cannot be linked to this profile.")
            db.execute("INSERT OR IGNORE INTO health_provider_ownership VALUES (?,?,?)",(provider,identity,owner))
            before = db.execute("SELECT account,last_sync FROM health_provider_links WHERE owner=? AND provider=?",
                                (owner,provider)).fetchone()
            if before and not hmac.compare_digest(before["account"],identity):
                raise LinkConflict("A different account is already linked. Disconnect it first.")
            last = self.clock() if synced else before["last_sync"] if before else None
            try:
                db.execute("""INSERT INTO health_provider_links VALUES (?,?,?,?,?)
                           ON CONFLICT(owner,provider) DO UPDATE SET sealed=excluded.sealed,last_sync=excluded.last_sync""",
                           (owner,provider,identity,ciphertext,last))
            except sqlite3.IntegrityError:
                raise LinkConflict("This provider account cannot be linked to this profile.") from None

    def get(self, owner, provider):
        with self._db() as db:
            row = db.execute("SELECT sealed,last_sync FROM health_provider_links WHERE owner=? AND provider=?",
                             (owner,provider)).fetchone()
        return (json.loads(self.fernet.decrypt(row["sealed"])),row["last_sync"]) if row else None

    def statuses(self, owner):
        with self._db() as db:
            return dict(db.execute("SELECT provider,last_sync FROM health_provider_links WHERE owner=?", (owner,)))

    def disconnect(self, owner, provider=None):
        with self._db(write=True) as db:
            for table in ("health_provider_links","health_oauth_pending"):
                if provider is None:
                    db.execute(f"DELETE FROM {table} WHERE owner=?",(owner,))
                else:
                    db.execute(f"DELETE FROM {table} WHERE owner=? AND provider=?",(owner,provider))
