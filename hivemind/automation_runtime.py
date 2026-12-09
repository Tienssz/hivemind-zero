"""Opt-in automation runner and explicitly confirmed on-demand execution."""
from __future__ import annotations

import asyncio
import fcntl
import inspect
import json
import logging
import re
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from automation_engine import Conflict, arrival_entities, simulate

log = logging.getLogger(__name__)
_ENTITY = re.compile(r"(?:light|scene|climate|person|device_tracker|sun|binary_sensor|sensor)\.[a-z0-9_]{1,120}")
_INTERVAL = 15
_MAX_RUNS_PER_TICK = 4


def allowed_entities(raw):
    """Malformed or overly broad operator config fails closed."""
    try:
        values = json.loads(raw)
    except (ValueError, RecursionError, TypeError):
        return frozenset()
    if not isinstance(values, list) or not 1 <= len(values) <= 64:
        return frozenset()
    if any(not isinstance(value, str) or not _ENTITY.fullmatch(value) for value in values):
        return frozenset()
    return frozenset(values)


def entity_catalog(allowed):
    return [{"entity_id": eid, "name": eid.split(".", 1)[1].replace("_", " ").capitalize()}
            for eid in sorted(allowed)]


def allowed_rule(rule, allowed):
    trigger = rule["trigger"]
    kind = trigger["kind"]
    if kind not in {"schedule", "arrival", "departure", "sun", "motion", "sensor"}:
        return False
    if kind in {"arrival", "departure"} and not (arrival_entities(trigger) <= allowed):
        return False
    if kind == "sun" and "sun.sun" not in allowed:
        return False
    if kind in {"motion", "sensor"} and trigger["entity"] not in allowed:
        return False
    return all(action["entity"] in allowed for action in rule["actions"])


class Presence:
    """Require two healthy observations of each side of an edge; never fire on startup/recovery."""

    def __init__(self):
        self._samples = {}

    def update_transitions(self, entities, states):
        arrived = set()
        departed = set()
        for entity in set(self._samples) - entities:
            del self._samples[entity]
        for entity in entities:
            value = states.get(entity)
            if value not in {"home", "not_home"}:
                self._samples.pop(entity, None)
                continue
            stable, last, count = self._samples.get(entity, (None, None, 0))
            count = min(count + 1, 2) if last == value else 1
            if count == 2:
                if stable == "not_home" and value == "home":
                    arrived.add(entity)
                elif stable == "home" and value == "not_home":
                    departed.add(entity)
                stable = value
            self._samples[entity] = (stable, value, count)
        return arrived, departed

    def update(self, entities, states):
        arrived, _ = self.update_transitions(entities, states)
        return arrived


class SunEdge:
    """Track sun.sun horizon crossings with 2-sample debouncing."""

    def __init__(self):
        self._state = None

    def update(self, value):
        if value not in {"above_horizon", "below_horizon"}:
            self._state = None
            return None
        stable, last, count = self._state or (None, None, 0)
        count = min(count + 1, 2) if last == value else 1
        fired = None
        if count == 2:
            if stable == "above_horizon" and value == "below_horizon":
                fired = "sunset"
            elif stable == "below_horizon" and value == "above_horizon":
                fired = "sunrise"
            stable = value
        self._state = (stable, value, count)
        return fired


class BinaryEdge:
    """Seed baseline on first valid reading, then emit (entity, new_state) edges."""

    def __init__(self):
        self._states = {}

    def update(self, entities, states):
        edges = set()
        for entity in set(self._states) - entities:
            del self._states[entity]
        for entity in entities:
            value = states.get(entity)
            if value not in {"on", "off"}:
                self._states.pop(entity, None)
                continue
            prev = self._states.get(entity)
            if prev is not None and prev != value:
                edges.add((entity, value))
            self._states[entity] = value
        return edges


class SensorThresholdEdge:
    """Seed numeric baseline on first valid reading, then detect threshold crossings."""

    def __init__(self):
        self._values = {}

    def update(self, sensor_rules, states):
        active_keys = {(r["id"], r["revision"]) for r in sensor_rules}
        for key in set(self._values) - active_keys:
            del self._values[key]
        fired = {}
        for r in sensor_rules:
            key = (r["id"], r["revision"])
            trig = r["trigger"]
            raw = states.get(trig["entity"])
            try:
                num = float(raw) if raw is not None and type(raw) is not bool else None
            except (TypeError, ValueError):
                num = None
            if num is None or num != num:
                self._values.pop(key, None)
                continue
            prev = self._values.get(key)
            self._values[key] = num
            if prev is None:
                continue
            th = trig["threshold"]
            if (trig["direction"] == "below" and prev >= th and num < th) or (
                trig["direction"] == "above" and prev <= th and num > th
            ):
                fired[key] = num
        return fired


async def resolve_allowed(allowed) -> frozenset[str]:
    """Support either a static allowlist or a live entity resolver."""
    if callable(allowed):
        result = await allowed() if inspect.iscoroutinefunction(allowed) else allowed()
        if inspect.isawaitable(result):
            result = await result
        return frozenset(result)
    return frozenset(allowed)


async def execute_rule_now(store, rule_id: str, revision: int, allowed, apply_action) -> dict:
    """Run a saved automation once on demand and record the outcome in run history."""
    current_allowed = await resolve_allowed(allowed)
    saved = await asyncio.to_thread(store.get, rule_id)
    if saved["revision"] != revision:
        raise Conflict("This automation changed. Reload and try again.")
    if any(action["entity"] not in current_allowed for action in saved["actions"]):
        raise ValueError("One or more devices in this automation are not available in Home Assistant.")
    claim = await asyncio.to_thread(store.start_manual_run, rule_id, revision, datetime.now(timezone.utc))
    run_id = claim["run_id"]
    actions = claim["rule"]["actions"]
    deadline = asyncio.get_running_loop().time() + 24
    executed = 0
    outcome = "failed"
    try:
        for action in actions:
            if not await asyncio.to_thread(store.can_continue, run_id, rule_id, revision, False):
                outcome = "cancelled"
                break
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                outcome = "cancelled"
                break
            await asyncio.wait_for(apply_action(action), timeout=min(remaining, 10))
            executed += 1
        else:
            outcome = "completed"
    except Exception:
        pass  # Do not retry; upstream write may have landed.
    finally:
        outcome = await asyncio.to_thread(store.finish, run_id, outcome)
    return {"ok": outcome == "completed", "outcome": outcome, "executed": executed, "total": len(actions)}


class Runner:
    """Injection points keep all integration behavior testable without HA or physical devices."""

    def __init__(self, store, allowed, read_presence, apply_action):
        self.store = store
        self.allowed = allowed
        self.read_presence = read_presence
        self.apply_action = apply_action
        self.presence = Presence()
        self.sun_edge = SunEdge()
        self.binary_edge = BinaryEdge()
        self.sensor_edge = SensorThresholdEdge()

    async def tick(self, at):
        current_allowed = await resolve_allowed(self.allowed)
        rules = [r for r in await asyncio.to_thread(self.store.list)
                 if r["enabled"] and allowed_rule(r, current_allowed)]
        tracked_presence = set().union(*(
            arrival_entities(r["trigger"]) for r in rules if r["trigger"]["kind"] in ("arrival", "departure")
        ))
        need_sun = any(r["trigger"]["kind"] == "sun" for r in rules)
        tracked_binary = {r["trigger"]["entity"] for r in rules if r["trigger"]["kind"] == "motion"}
        sensor_rules = [r for r in rules if r["trigger"]["kind"] == "sensor"]
        tracked_sensors = {r["trigger"]["entity"] for r in sensor_rules}
        watched = set(tracked_presence) | ({"sun.sun"} if need_sun else set()) | tracked_binary | tracked_sensors
        try:
            states = await asyncio.wait_for(self.read_presence(watched), timeout=8) if watched else {}
        except Exception:
            states = {}
        states = states if isinstance(states, dict) else {}
        arrivals, departures = self.presence.update_transitions(tracked_presence, states)
        sun_event = self.sun_edge.update(states.get("sun.sun")) if need_sun else None
        binary_edges = self.binary_edge.update(tracked_binary, states)
        sensor_crossed = self.sensor_edge.update(sensor_rules, states)
        touched = set()
        ran = 0
        deadline = asyncio.get_running_loop().time() + 24
        # The store returns a stable list; tie breaking is by stable ID, not SQLite row order.
        for rule in sorted(rules, key=lambda rule: rule["id"]):
            trigger = rule["trigger"]
            kind = trigger["kind"]
            if kind == "schedule":
                local = at.astimezone(ZoneInfo(trigger["timezone"]))
                key = "schedule:" + local.strftime("%Y-%m-%dT%H:%M")
                event = {"kind": "schedule"}
            elif kind == "arrival":
                arrived = sorted(arrival_entities(trigger) & arrivals)
                if not arrived:
                    continue
                key = "arrival:" + str(int(at.timestamp()) // _INTERVAL)
                event = {"kind": "arrival", "entity": arrived[0]}
            elif kind == "departure":
                departed = sorted(arrival_entities(trigger) & departures)
                if not departed:
                    continue
                key = "departure:" + str(int(at.timestamp()) // _INTERVAL)
                event = {"kind": "departure", "entity": departed[0]}
            elif kind == "sun":
                if not sun_event or sun_event != trigger["event"]:
                    continue
                key = f"sun:{sun_event}:" + at.strftime("%Y-%m-%dT%H:%M")
                event = {"kind": "sun", "event": sun_event}
            elif kind == "motion":
                if (trigger["entity"], trigger["state"]) not in binary_edges:
                    continue
                key = f"motion:{trigger['entity']}:{trigger['state']}:" + str(int(at.timestamp()) // _INTERVAL)
                event = {"kind": "motion", "entity": trigger["entity"], "state": trigger["state"]}
            elif kind == "sensor":
                rkey = (rule["id"], rule["revision"])
                if rkey not in sensor_crossed:
                    continue
                key = f"sensor:{trigger['entity']}:{trigger['direction']}:" + str(int(at.timestamp()) // _INTERVAL)
                event = {"kind": "sensor", "entity": trigger["entity"], "value": sensor_crossed[rkey]}
            else:
                continue
            plan = simulate(rule, at, event)
            if not plan["matched"]:
                continue
            try:
                claim = await asyncio.to_thread(self.store.claim, rule["id"], rule["revision"], key, at)
            except (Conflict, KeyError):
                continue
            if not claim["claimed"]:
                continue
            run_id = claim["run_id"]
            targets = {a["entity"] for a in plan["actions"]}
            if ran >= _MAX_RUNS_PER_TICK or touched & targets or asyncio.get_running_loop().time() >= deadline:
                await asyncio.to_thread(self.store.finish, run_id, "cancelled")
                continue
            touched.update(targets)
            ran += 1
            outcome = "failed"
            try:
                for action in plan["actions"]:
                    # Preserve the shared lease until in-flight HA work has returned.
                    if not await asyncio.to_thread(self.store.can_continue, run_id, rule["id"], rule["revision"], True):
                        outcome = "cancelled"
                        break
                    remaining = deadline - asyncio.get_running_loop().time()
                    if remaining <= 0:
                        outcome = "cancelled"
                        break
                    await asyncio.wait_for(self.apply_action(action), timeout=min(remaining, 10))
                else:
                    outcome = "completed"
            except Exception:
                pass  # An upstream timeout may have landed; never retry the action.
            finally:
                await asyncio.to_thread(self.store.finish, run_id, outcome)


async def serve(runner, lock_path: Path):
    # Prevent duplicated presence polling and physical writes across workers on this host.
    # The adjacent dedicated DB folder should be writable only by the Director service account.
    with lock_path.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log.warning("Automations runner already active on this host.")
            return
        while True:
            started = asyncio.get_running_loop().time()
            try:
                await runner.tick(datetime.now(timezone.utc))
            except Exception:
                # Do not log event payload, device identity, raw upstream errors or URLs.
                log.warning("Automations tick stopped; inspect the local run history.")
            await asyncio.sleep(max(1, started + _INTERVAL - asyncio.get_running_loop().time()))
