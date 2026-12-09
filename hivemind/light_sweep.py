"""Separate manual-only identification sweep with one-use host approval."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import re
import secrets
import sqlite3
import time
from pathlib import Path

FLOORS = (("ground", "Ground floor"), ("first", "First floor"), ("top", "Top floor"))
TOKEN = re.compile(r"[A-Za-z0-9_-]{32}")
LIGHT = re.compile(r"light\.[a-z0-9_]{1,120}")
TTL = 300


def plan_from_config(raw):
    try:
        values = json.loads(raw)
    except (ValueError, RecursionError, TypeError):
        return ()
    if not isinstance(values, dict) or set(values) != {key for key, _ in FLOORS}:
        return ()
    plan = []
    used = set()
    for key, label in FLOORS:
        ids = values[key]
        if not isinstance(ids, list) or not 1 <= len(ids) <= 16:
            return ()
        if any(not isinstance(eid, str) or not LIGHT.fullmatch(eid) for eid in ids):
            return ()
        if len(set(ids)) != len(ids) or used.intersection(ids):
            return ()
        used.update(ids)
        plan.append((label, tuple(ids)))
    return tuple(plan)


def public_plan(plan, available):
    return {"available": bool(available and plan),
            "floors": [{"label": label, "count": len(ids)} for label, ids in plan] if plan
                      else [{"label": label} for _, label in FLOORS]}


def _digest(value):
    return hashlib.sha256(value.encode("ascii")).hexdigest()


class SweepApproval:
    """Plaintext codes never reach SQLite."""

    def __init__(self, path: Path, plan):
        self.path = path
        self.fingerprint = hashlib.sha256(json.dumps(plan, separators=(",",":")).encode()).hexdigest()

    def _open(self):
        conn = sqlite3.connect(self.path, isolation_level=None, timeout=3.0)
        conn.execute("""CREATE TABLE IF NOT EXISTS light_sweep_approval (
            id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL, plan TEXT NOT NULL,
            expires REAL NOT NULL, last_run REAL NOT NULL
        )""")
        return conn

    def issue(self, now=None):
        now = time.time() if now is None else now
        token = secrets.token_urlsafe(24)
        conn = self._open()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT last_run FROM light_sweep_approval WHERE id=1").fetchone()
            last = row[0] if row else 0
            if last and now - last < TTL:
                raise ValueError("A prior sweep is in cooldown. Wait five minutes.")
            conn.execute("INSERT OR REPLACE INTO light_sweep_approval VALUES (1,?,?,?,?)",
                         (_digest(token), self.fingerprint, now + TTL, last))
            conn.commit()
        finally:
            conn.close()
        return token

    def consume(self, token, now=None):
        if not isinstance(token, str) or not TOKEN.fullmatch(token):
            return False
        now = time.time() if now is None else now
        conn = self._open()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT digest,plan,expires,last_run FROM light_sweep_approval WHERE id=1").fetchone()
            if (not row or now >= row[2] or (row[3] and now - row[3] < TTL)
                    or not hmac.compare_digest(row[0], _digest(token))
                    or not hmac.compare_digest(row[1], self.fingerprint)):
                return False
            conn.execute("UPDATE light_sweep_approval SET digest='', expires=0, last_run=? WHERE id=1", (now,))
            conn.commit()
            return True
        finally:
            conn.close()


class SweepStopped(Exception):
    def __init__(self, completed):
        super().__init__("Sweep could not complete.")
        self.completed = completed


async def run_sweep(plan, preflight, pulse_floor, *, gap=3):
    """Preflight every target before the first command. Never retry a physical write."""
    completed = 0
    try:
        if not plan or not await asyncio.wait_for(preflight(plan), timeout=12):
            raise SweepStopped(0)
        for index, (_, ids) in enumerate(plan):
            if index:
                await asyncio.sleep(gap)
            await asyncio.wait_for(pulse_floor(ids), timeout=8)
            completed += 1
    except SweepStopped:
        raise
    except Exception:
        raise SweepStopped(completed) from None
    return completed
