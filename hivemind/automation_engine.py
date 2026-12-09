"""Pure automation validation/preview and bounded, atomic SQLite execution claims."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import json
import math
import os
import re
import sqlite3
import stat
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

MAX_RULES = 50
MAX_ACTIONS = 8
MAX_HISTORY = 4096
MAX_HISTORY_QUERY = 100
HISTORY_DAYS = 30
MAX_COOLDOWN_MINUTES = 1440
DEFAULT_COOLDOWN_MINUTES = 5
RULE_ID = re.compile(r"[a-f0-9]{20}")
ENTITY = re.compile(r"([a-z_]+)\.[a-z0-9_]{1,120}")
CLOCK_TIME = re.compile(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]")
ZONE = re.compile(r"(?:[A-Za-z0-9_+-]+/){0,4}[A-Za-z0-9_+-]{1,48}")
EVENT_KEY = re.compile(r"[A-Za-z0-9_.:+-]{1,160}")
RULE_FIELDS = {"name", "trigger", "condition", "actions", "cooldown_minutes"}
META_FIELDS = {"id", "revision", "enabled"}


class Conflict(ValueError):
    """The rule changed after the caller last read it."""


def _object(value, required, optional=()):
    if not isinstance(value, dict) or not required <= value.keys() or value.keys() - (required | set(optional)):
        raise ValueError("Unexpected fields in automation.")
    return value


def _string(value, maximum):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum or not value.isprintable():
        raise ValueError("Invalid automation text.")
    return value.strip()


def _entity(value, domains):
    match = ENTITY.fullmatch(value) if isinstance(value, str) else None
    if not match or match[1] not in domains:
        raise ValueError("Choose a supported entity.")
    return value


def _time(value):
    if not isinstance(value, str) or not CLOCK_TIME.fullmatch(value):
        raise ValueError("Use a local time in HH:MM format.")
    return value


def _zone(value):
    if not isinstance(value, str) or len(value) > 80 or not ZONE.fullmatch(value) or value.split("/")[0] in {"posix", "right"}:
        raise ValueError("Choose a valid IANA time zone.")
    try:
        return ZoneInfo(value)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError("Choose a valid IANA time zone.") from None


def _whole(value, low, high, message):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(message)
    return value


def _at(value):
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise ValueError("Provide a timestamp with a time zone.")
    return value


def _trigger(value):
    _object(
        value,
        {"kind"},
        {"time", "days", "timezone", "entity", "or_entities", "event", "state", "direction", "threshold"},
    )
    kind = value["kind"]
    if kind == "manual":
        _object(value, {"kind"})
        return {"kind": "manual"}
    if kind in ("arrival", "departure"):
        _object(value, {"kind", "entity"}, {"or_entities"})
        domains = {"person", "device_tracker"}
        primary = _entity(value["entity"], domains)
        others = value.get("or_entities", [])
        if not isinstance(others, list) or len(others) > 3:
            raise ValueError(f"Choose up to four {kind} devices.")
        others = [_entity(alt, domains) for alt in others]
        if len(set(others) | {primary}) != len(others) + 1:
            raise ValueError(f"Use a different entity for each {kind} device.")
        return {"kind": kind, "entity": primary, **({"or_entities": others} if others else {})}
    if kind == "sun":
        _object(value, {"kind", "event"})
        ev = value["event"]
        if ev not in ("sunset", "sunrise"):
            raise ValueError("Choose sunset or sunrise.")
        return {"kind": "sun", "event": ev}
    if kind == "motion":
        _object(value, {"kind", "entity", "state"})
        state = value["state"]
        if state not in ("on", "off"):
            raise ValueError("Choose detected (on) or cleared (off).")
        return {"kind": "motion", "entity": _entity(value["entity"], {"binary_sensor"}), "state": state}
    if kind == "sensor":
        _object(value, {"kind", "entity", "direction", "threshold"})
        direction = value["direction"]
        if direction not in ("below", "above"):
            raise ValueError("Choose below or above threshold.")
        threshold = value["threshold"]
        if type(threshold) not in (int, float) or not math.isfinite(threshold) or not -40 <= threshold <= 100000:
            raise ValueError("Provide a numeric threshold between -40 and 100000.")
        return {
            "kind": "sensor",
            "entity": _entity(value["entity"], {"sensor"}),
            "direction": direction,
            "threshold": round(float(threshold), 2),
        }
    if kind == "schedule":
        _object(value, {"kind", "time", "days", "timezone"})
        days = value["days"]
        if not isinstance(days, list) or not 1 <= len(days) <= 7 or any(type(d) is not int or not 0 <= d <= 6 for d in days):
            raise ValueError("Select one or more valid schedule weekdays.")
        if len(set(days)) != len(days):
            raise ValueError("Select each schedule weekday only once.")
        return {"kind": "schedule", "time": _time(value["time"]), "days": sorted(days),
                "timezone": _zone(value["timezone"]).key}
    raise ValueError("Choose a supported trigger.")


def _condition(value):
    if value is None:
        return None
    _object(value, {"start", "end", "timezone"})
    start, end = _time(value["start"]), _time(value["end"])
    if start == end:
        raise ValueError("A time window needs distinct start and end times.")
    return {"start": start, "end": end, "timezone": _zone(value["timezone"]).key}


def _action(value):
    _object(value, {"kind", "entity"}, {"state", "brightness", "temperature"})
    kind = value["kind"]
    if kind == "light":
        _object(value, {"kind", "entity", "state"}, {"brightness"})
        state = value["state"]
        if state not in ("on", "off"):
            raise ValueError("Choose on or off for a light.")
        result = {"kind": kind, "entity": _entity(value["entity"], {"light"}), "state": state}
        if "brightness" in value:
            if state != "on":
                raise ValueError("Only a light set to on may have brightness.")
            result["brightness"] = _whole(value["brightness"], 1, 100, "Brightness must be 1–100%.")
        return result
    if kind == "scene":
        _object(value, {"kind", "entity"})
        return {"kind": kind, "entity": _entity(value["entity"], {"scene"})}
    if kind == "climate":
        _object(value, {"kind", "entity", "temperature"})
        target = value["temperature"]
        if type(target) not in (int, float) or not 16 <= target <= 24 or not math.isfinite(target):
            raise ValueError("Choose a temperature from 16 to 24°C.")
        return {"kind": kind, "entity": _entity(value["entity"], {"climate"}), "temperature": target}
    raise ValueError("Choose a supported action.")


def validate_rule(value):
    """Validate untrusted draft input, returning an independent canonical definition."""
    _object(value, {"name", "trigger", "actions"}, {"condition", "cooldown_minutes"})
    actions = value["actions"]
    if not isinstance(actions, list) or not 1 <= len(actions) <= MAX_ACTIONS:
        raise ValueError(f"Choose between 1 and {MAX_ACTIONS} targets.")
    actions = [_action(action) for action in actions]
    if len({action["entity"] for action in actions}) != len(actions):
        raise ValueError("Use each entity at most once in an automation.")
    return {
        "name": _string(value["name"], 72),
        "trigger": _trigger(value["trigger"]),
        "condition": _condition(value.get("condition")),
        "actions": actions,
        "cooldown_minutes": _whole(value.get("cooldown_minutes", DEFAULT_COOLDOWN_MINUTES), 0,
                                    MAX_COOLDOWN_MINUTES, "Cooldown must be 0–1440 minutes."),
    }


def _preview_definition(rule):
    if isinstance(rule, dict) and rule.keys() & META_FIELDS:
        _object(rule, RULE_FIELDS | META_FIELDS)
        _identity(rule["id"], rule["revision"])
        if type(rule["enabled"]) is not bool:
            raise ValueError("Invalid automation state.")
        rule = {key: rule[key] for key in RULE_FIELDS}
    return validate_rule(rule)


def arrival_entities(trigger):
    return {trigger["entity"], *trigger.get("or_entities", ())}


def simulate(rule, at, event):
    """Explain a deterministic evaluation without claiming, persisting, or doing I/O."""
    rule, at = _preview_definition(rule), _at(at)
    _object(event, {"kind"}, {"entity", "event", "state", "value"})
    kind = event["kind"]
    if kind not in ("manual", "schedule", "arrival", "departure", "sun", "motion", "sensor"):
        raise ValueError("Choose a supported event.")
    if kind in ("arrival", "departure"):
        _object(event, {"kind", "entity"})
        _entity(event["entity"], {"person", "device_tracker"})
    elif kind == "sun":
        _object(event, {"kind", "event"})
        if event["event"] not in ("sunset", "sunrise"):
            raise ValueError("Choose sunset or sunrise.")
    elif kind == "motion":
        _object(event, {"kind", "entity", "state"})
        _entity(event["entity"], {"binary_sensor"})
        if event["state"] not in ("on", "off"):
            raise ValueError("Choose on or off for motion.")
    elif kind == "sensor":
        _object(event, {"kind", "entity", "value"})
        _entity(event["entity"], {"sensor"})
        val = event["value"]
        if type(val) not in (int, float) or not math.isfinite(val) or not -100 <= val <= 1000000:
            raise ValueError("Provide a numeric sensor sample value.")
    else:
        _object(event, {"kind"})
    trigger = rule["trigger"]
    match = trigger["kind"] == kind
    if match and kind == "schedule":
        local = at.astimezone(_zone(trigger["timezone"]))
        match = local.weekday() in trigger["days"] and local.strftime("%H:%M") == trigger["time"]
    if match and kind in ("arrival", "departure"):
        match = event["entity"] in arrival_entities(trigger)
    if match and kind == "sun":
        match = event["event"] == trigger["event"]
    if match and kind == "motion":
        match = event["entity"] == trigger["entity"] and event["state"] == trigger["state"]
    if match and kind == "sensor":
        if event["entity"] != trigger["entity"]:
            match = False
        elif trigger["direction"] == "below":
            match = event["value"] < trigger["threshold"]
        else:
            match = event["value"] > trigger["threshold"]
    trace = [{"label": "Trigger matched" if match else "Trigger did not match",
              "status": "passed" if match else "blocked"}]
    window = rule["condition"]
    if not match:
        trace.append({"label": "Time window not evaluated", "status": "skipped"})
    elif window is None:
        trace.append({"label": "No time window configured", "status": "skipped"})
    else:
        local_time = at.astimezone(_zone(window["timezone"])).strftime("%H:%M")
        start, end = window["start"], window["end"]
        in_window = start <= local_time < end if start < end else local_time >= start or local_time < end
        trace.append({"label": "Inside time window" if in_window else "Outside time window",
                      "status": "passed" if in_window else "blocked"})
        match = in_window
    trace.append({"label": f"{len(rule['actions'])} action(s) planned; nothing sent" if match else "No actions planned",
                  "status": "passed" if match else "skipped"})
    return {"matched": match, "steps": trace, "actions": rule["actions"] if match else []}


def _identity(id, revision=None):
    if not isinstance(id, str) or not RULE_ID.fullmatch(id):
        raise ValueError("Invalid automation reference.")
    if revision is not None:
        _whole(revision, 1, (1 << 53) - 1, "Invalid automation revision.")
    return id


def _revision(revision):
    return _whole(revision, 1, (1 << 53) - 1, "An automation revision is required.")


class Store:
    """A distinct database, containing only automation definitions and redacted run traces."""

    def __init__(self, path):
        self.path = str(path)
        if not self.path or self.path == ":memory:":
            raise ValueError("An on-disk automation database path is required.")
        fd = os.open(self.path, os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_RDWR, 0o600)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError("A regular file is required for the automation database.")
            os.fchmod(fd, 0o600)
        finally:
            os.close(fd)
        with self._connect() as conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS automation_rules (
                    id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
                    enabled INTEGER NOT NULL, definition TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS automation_runs (
                    id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, revision INTEGER NOT NULL,
                    event_hash TEXT NOT NULL, started REAL NOT NULL, outcome TEXT NOT NULL,
                    UNIQUE (rule_id, event_hash)
                );
                CREATE INDEX IF NOT EXISTS idx_automation_runs_rule_time
                  ON automation_runs(rule_id, started DESC);
                CREATE INDEX IF NOT EXISTS idx_automation_runs_time
                  ON automation_runs(started DESC);
            """)

    @contextmanager
    def _connect(self, *, write=False):
        conn = sqlite3.connect(self.path, timeout=3.0)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                if write:
                    conn.execute("BEGIN IMMEDIATE")
                yield conn
        finally:
            conn.close()

    @staticmethod
    def _rule(row):
        return {**validate_rule(json.loads(row["definition"])), "id": row["id"],
                "revision": row["revision"], "enabled": bool(row["enabled"])}

    @staticmethod
    def _row(conn, id, revision):
        row = conn.execute("SELECT * FROM automation_rules WHERE id=?", (id,)).fetchone()
        if row is None:
            raise KeyError("Automation not found.")
        if revision is not None and row["revision"] != revision:
            raise Conflict("This automation changed. Reload and try again.")
        return row

    def list(self):
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM automation_rules ORDER BY id LIMIT ?", (MAX_RULES,))
            return sorted((self._rule(row) for row in rows), key=lambda rule: (rule["name"].casefold(), rule["id"]))

    def get(self, id):
        _identity(id)
        with self._connect() as conn:
            return self._rule(self._row(conn, id, None))

    def save(self, rule, id=None, revision=None):
        data = validate_rule(rule)
        definition = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        if id is not None:
            _identity(id, _revision(revision))
        elif revision is not None:
            raise ValueError("New automations do not have a revision.")
        with self._connect(write=True) as conn:
            if id is None:
                if conn.execute("SELECT COUNT(*) FROM automation_rules").fetchone()[0] >= MAX_RULES:
                    raise ValueError("Automation limit reached.")
                id = uuid4().hex[:20]
                conn.execute("INSERT INTO automation_rules VALUES (?, 1, 0, ?)", (id, definition))
            else:
                self._row(conn, id, revision)
                conn.execute("UPDATE automation_rules SET revision=revision+1, enabled=0, definition=? WHERE id=?",
                             (definition, id))
            return self._rule(self._row(conn, id, None))

    def set_enabled(self, id, revision, enabled):
        _identity(id, _revision(revision))
        if type(enabled) is not bool:
            raise ValueError("Choose whether this automation is enabled.")
        with self._connect(write=True) as conn:
            row = self._row(conn, id, revision)
            self._rule(row)  # Revalidate stored definitions before arming.
            if row["enabled"] != int(enabled):
                conn.execute("UPDATE automation_rules SET revision=revision+1, enabled=? WHERE id=?", (enabled, id))
            return self._rule(self._row(conn, id, None))

    def pause_all(self):
        """Pause enabled rules and stop active sequences before their next action."""
        with self._connect(write=True) as conn:
            paused = conn.execute(
                "UPDATE automation_rules SET enabled=0, revision=revision+1 WHERE enabled=1"
            ).rowcount
            conn.execute("UPDATE automation_runs SET outcome='stop_requested' WHERE outcome='claimed'")
            return paused

    @staticmethod
    def _active_run(conn, stamp):
        # The dispatch budget is 24 seconds; retain a recovery margin after a
        # crash. A stop request keeps the slot until the command in flight ends.
        return conn.execute(
            "SELECT 1 FROM automation_runs WHERE outcome IN ('claimed','stop_requested') AND started > ? LIMIT 1",
            (stamp - 60,),
        ).fetchone() is not None

    def can_continue(self, run_id, id, revision, require_enabled):
        _identity(run_id)
        with self._connect() as conn:
            row = conn.execute(
                """SELECT r.enabled FROM automation_rules AS r JOIN automation_runs AS a
                     ON a.rule_id=r.id AND a.revision=r.revision
                   WHERE r.id=? AND r.revision=? AND a.id=? AND a.outcome='claimed'""",
                (id, revision, run_id),
            ).fetchone()
            return row is not None and (not require_enabled or bool(row["enabled"]))

    def delete(self, id, revision):
        _identity(id, _revision(revision))
        with self._connect(write=True) as conn:
            self._row(conn, id, revision)
            conn.execute("DELETE FROM automation_rules WHERE id=?", (id,))

    def claim(self, id, revision, event_key, at):
        """Reserve one execution before adapters run; fail closed if replay history is full."""
        _identity(id, _revision(revision))
        if not isinstance(event_key, str) or not EVENT_KEY.fullmatch(event_key):
            raise ValueError("Invalid automation event key.")
        stamp = _at(at).timestamp()
        digest = sha256(event_key.encode("ascii")).hexdigest()
        with self._connect(write=True) as conn:
            row = self._row(conn, id, revision)
            if not row["enabled"]:
                return {"claimed": False, "reason": "disabled"}
            rule = self._rule(row)
            conn.execute("DELETE FROM automation_runs WHERE started < ?", (stamp - HISTORY_DAYS * 86400,))
            if conn.execute("SELECT 1 FROM automation_runs WHERE rule_id=? AND event_hash=?",
                            (id, digest)).fetchone():
                return {"claimed": False, "reason": "duplicate"}
            last = conn.execute("SELECT MAX(started) FROM automation_runs WHERE rule_id=?", (id,)).fetchone()[0]
            if last is not None and stamp - last < rule["cooldown_minutes"] * 60:
                return {"claimed": False, "reason": "cooldown"}
            if conn.execute("SELECT COUNT(*) FROM automation_runs").fetchone()[0] >= MAX_HISTORY:
                return {"claimed": False, "reason": "history_full"}
            if self._active_run(conn, stamp):
                return {"claimed": False, "reason": "busy"}
            run_id = uuid4().hex[:20]
            conn.execute("INSERT INTO automation_runs VALUES (?, ?, ?, ?, ?, 'claimed')",
                         (run_id, id, revision, digest, stamp))
            return {"claimed": True, "reason": "claimed", "run_id": run_id}

    def start_manual_run(self, id, revision, at):
        """Claim an explicit on-demand run within the shared device-write budget."""
        _identity(id, _revision(revision))
        stamp = _at(at).timestamp()
        run_id = uuid4().hex[:20]
        digest = sha256(f"manual:{run_id}".encode("ascii")).hexdigest()
        with self._connect(write=True) as conn:
            row = self._row(conn, id, revision)
            rule = self._rule(row)
            conn.execute("DELETE FROM automation_runs WHERE started < ?", (stamp - HISTORY_DAYS * 86400,))
            if self._active_run(conn, stamp):
                raise Conflict("Another automation is still running. Wait for it to finish.")
            last = conn.execute("SELECT MAX(started) FROM automation_runs WHERE rule_id=?", (id,)).fetchone()[0]
            if last is not None and stamp - last < max(5, rule["cooldown_minutes"] * 60):
                raise Conflict("This automation is in cooldown. Wait before running it again.")
            if conn.execute("SELECT COUNT(*) FROM automation_runs").fetchone()[0] >= MAX_HISTORY:
                raise ValueError("Automation run history is full.")
            conn.execute("INSERT INTO automation_runs VALUES (?, ?, ?, ?, ?, 'claimed')",
                         (run_id, id, revision, digest, stamp))
            return {"run_id": run_id, "rule": rule}

    def finish(self, run_id, outcome):
        _identity(run_id)
        if outcome not in ("completed", "failed", "cancelled"):
            raise ValueError("Invalid automation run outcome.")
        with self._connect(write=True) as conn:
            changed = conn.execute("UPDATE automation_runs SET outcome=CASE WHEN outcome='stop_requested' THEN 'cancelled' ELSE ? END WHERE id=? AND outcome IN ('claimed','stop_requested')",
                                   (outcome, run_id))
            if not changed.rowcount:
                if conn.execute("SELECT 1 FROM automation_runs WHERE id=?", (run_id,)).fetchone() is None:
                    raise KeyError("Automation run not found.")
                raise Conflict("This automation run is already finished.")
            return conn.execute("SELECT outcome FROM automation_runs WHERE id=?", (run_id,)).fetchone()[0]

    def history(self, id=None, limit=20):
        if id is not None:
            _identity(id)
        _whole(limit, 1, MAX_HISTORY_QUERY, "Invalid automation history limit.")
        with self._connect() as conn:
            prefix = "SELECT id, rule_id, revision, started, outcome FROM automation_runs "
            where, params = ("WHERE rule_id=? ", (id,)) if id is not None else ("", ())
            rows = conn.execute(prefix + where + "ORDER BY started DESC, id LIMIT ?", (*params, limit))
            return [{"id": row["id"], "rule_id": row["rule_id"], "revision": row["revision"],
                     "started_at": datetime.fromtimestamp(row["started"], timezone.utc).isoformat(),
                     "outcome": "claimed" if row["outcome"] == "stop_requested" else row["outcome"]} for row in rows]
