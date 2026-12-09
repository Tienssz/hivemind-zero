"""Local Hue room recipes: inert data until explicitly applied to verified members."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager, closing
import json
import os
from pathlib import Path
import re
import sqlite3
import time
import unicodedata
from uuid import uuid4

MAX_LIGHTS = 24
MAX_ROOMS = 64
MAX_RECIPES = 100
MAX_BODY = 16384
ID = re.compile(r"[0-9a-f]{32}")
LIGHT = re.compile(r"light\.[a-z0-9_]{1,120}")
COLOR = {"hs", "xy", "rgb", "rgbw", "rgbww"}
DIM = COLOR | {"brightness", "color_temp", "white"}


class StudioError(ValueError):
    def __init__(self, detail, status=400):
        super().__init__(detail)
        self.status = status


def _check_keys(obj, required, optional=()):
    if not isinstance(obj, dict) or not set(required) <= obj.keys() <= set(required) | set(optional):
        raise StudioError("The scene contains missing or unsupported fields.")


def _token(value, pattern):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise StudioError("The scene contains an invalid identifier.")
    return value


def _int(value, low, high):
    return type(value) is int and low <= value <= high


def _name(value):
    if (not isinstance(value, str) or len(value) > 160
            or not all(char.isprintable() for char in value)):
        raise StudioError("Use a scene name between 1 and 72 printable characters.")
    name = unicodedata.normalize("NFKC", value).strip()
    if not 1 <= len(name) <= 72:
        raise StudioError("Use a scene name between 1 and 72 printable characters.")
    return name


def _check_revision(value):
    if not _int(value, 1, 2_147_483_647):
        raise StudioError("Scene revision is invalid.")


def reference(obj):
    _check_keys(obj, ("id",), ("revision",))
    ref = _token(obj["id"], ID)
    if "revision" in obj:
        _check_revision(obj["revision"])
    return ref, obj.get("revision")


def recipe(obj):
    _check_keys(obj, ("name", "room_id", "lights"), ("id", "revision"))
    options = {k: obj[k] for k in ("id", "revision") if k in obj}
    if options:
        reference(options)
    name = _name(obj["name"])
    room = _token(obj["room_id"], LIGHT)
    if not isinstance(obj["lights"], list) or not 1 <= len(obj["lights"]) <= MAX_LIGHTS:
        raise StudioError(f"Choose between 1 and {MAX_LIGHTS} individual lights.")
    lights, seen = [], set()
    for entry in obj["lights"]:
        _check_keys(entry, ("id", "on"), ("brightness", "kelvin", "hue", "saturation"))
        light = _token(entry["id"], LIGHT)
        if light == room or light in seen or type(entry["on"]) is not bool:
            raise StudioError("Choose distinct individual lights and a valid power setting.")
        seen.add(light)
        if not entry["on"] and len(entry) > 2:
            raise StudioError("An off light cannot include brightness or color.")
        for key, low, high in (("brightness", 1, 100), ("kelvin", 1500, 9000),
                               ("hue", 0, 360), ("saturation", 0, 100)):
            if key in entry and not _int(entry[key], low, high):
                raise StudioError("Brightness, temperature and color must be within their supported ranges.")
        if ("hue" in entry) != ("saturation" in entry) or ("hue" in entry and "kelvin" in entry):
            raise StudioError("Choose either a color or a color temperature for a light.")
        lights.append(dict(entry))
    return {"name": name, "room_id": room, "lights": lights, **options}


def _unique_pairs(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("Duplicate JSON key")
        obj[key] = value
    return obj


def _invalid_constant(_):
    raise ValueError("Nonfinite JSON number")


async def parse_body(chunks):
    data = bytearray()
    async for chunk in chunks:
        if len(data) + len(chunk) > MAX_BODY:
            raise StudioError("Scene request is too large.", 413)
        data.extend(chunk)
    try:
        return json.loads(data.decode("utf-8"), object_pairs_hook=_unique_pairs, parse_constant=_invalid_constant)
    except (ValueError, RecursionError):
        raise StudioError("Expected valid scene JSON with no duplicate fields.") from None


def _label(attrs, eid):
    try:
        return _name(attrs.get("friendly_name"))
    except StudioError:
        return eid


def inventory(states):
    rooms, by_id, duplicates = [], {}, set()
    for row in states:
        if not isinstance(row, dict):
            continue
        eid = row.get("entity_id")
        if not isinstance(eid, str) or not LIGHT.fullmatch(eid):
            continue
        if eid in by_id:
            duplicates.add(eid)
        by_id[eid] = row
    for eid, row in by_id.items():
        attrs = row.get("attributes")
        if (eid in duplicates or not isinstance(attrs, dict) or attrs.get("is_hue_group") is not True
                or attrs.get("hue_type") != "room"):
            continue
        members = attrs.get("entity_id")
        if (not isinstance(members, list) or not 1 <= len(members) <= MAX_LIGHTS
                or any(not isinstance(member, str) or not LIGHT.fullmatch(member) for member in members)
                or len(members) != len(set(members))):
            continue
        lights = []
        for member in sorted(members):
            entry = by_id.get(member, {})
            info = entry.get("attributes")
            if (member == eid or member in duplicates or not isinstance(info, dict)
                    or "is_hue_group" in info and info["is_hue_group"] is not False
                    or "entity_id" in info):
                # No nested groups, duplicate aliases, or unresolved targets.
                break
            advertised = info.get("supported_color_modes")
            modes = set(item for item in advertised if isinstance(item, str)) if isinstance(advertised, list) else set()
            projected = {"id": member, "name": _label(info, member), "modes": [],
                         "available": row.get("state") in ("off", "on") and entry.get("state") in ("off", "on")}
            if modes & DIM:
                projected["modes"].append("brightness")
            low, high = info.get("min_color_temp_kelvin"), info.get("max_color_temp_kelvin")
            if ("color_temp" in modes and _int(low, 1, 10000) and _int(high, low, 20000)
                    and max(low, 1500) <= min(high, 9000)):
                projected.update(min_kelvin=max(low, 1500), max_kelvin=min(high, 9000))
                projected["modes"].append("color_temp")
            if modes & COLOR:
                projected["modes"].append("hs")
            lights.append(projected)
        else:
            rooms.append({"id": eid, "name": _label(attrs, eid), "lights": lights})
    return sorted(rooms, key=lambda room: (room["name"].casefold(), room["id"]))[:MAX_ROOMS]


def checked_actions(saved, rooms):
    saved = recipe(saved)
    room = next((room for room in rooms if room["id"] == saved["room_id"]), None)
    if room is None:
        raise StudioError("This Hue room is no longer verified. Review the scene before applying.", 409)
    members = {light["id"]: light for light in room["lights"]}
    for step in saved["lights"]:
        light = members.get(step["id"])
        if light is None or not light["available"]:
            raise StudioError("A selected light is no longer available in this room. No changes were sent.", 409)
        modes = light["modes"]
        if (("brightness" in step and "brightness" not in modes)
                or ("hue" in step and "hs" not in modes)
                or ("kelvin" in step and ("color_temp" not in modes
                    or not light["min_kelvin"] <= step["kelvin"] <= light["max_kelvin"]))):
            raise StudioError("A selected setting is no longer supported. No changes were sent.", 409)
    return saved["lights"]


class Store:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_symlink() or path.parent.is_symlink():
            raise StudioError("The scene store is unavailable.", 503)
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            if not path.is_file() or path.stat().st_nlink != 1 or path.stat().st_mode & 0o077:
                raise StudioError("The scene store is unavailable.", 503) from None
        else:
            os.close(fd)
        with self._connection(write=True) as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS scene_studio_recipes (
                    id TEXT PRIMARY KEY, room TEXT NOT NULL, name_key TEXT NOT NULL,
                    payload TEXT NOT NULL, revision INTEGER NOT NULL,
                    UNIQUE(room,name_key)
                )
            """)

    @contextmanager
    def _connection(self, write=False):
        with closing(sqlite3.connect(self.path, timeout=1.5)) as db, db:
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db

    @staticmethod
    def _object(row):
        return {**json.loads(row[1]), "id": row[0], "revision": row[2]}

    @staticmethod
    def _read(db, ref, revision=None):
        row = db.execute("SELECT id,payload,revision FROM scene_studio_recipes WHERE id=?", (ref,)).fetchone()
        if row is None:
            raise StudioError("This scene no longer exists.", 404)
        if revision is not None and row[2] != revision:
            raise StudioError("This scene has changed. Refresh and review it first.", 409)
        return row

    def list(self):
        with self._connection() as db:
            rows = db.execute("SELECT id,payload,revision FROM scene_studio_recipes ORDER BY room,name_key,id LIMIT ?",
                              (MAX_RECIPES,))
            return [self._object(row) for row in rows]

    def get(self, ref, revision=None):
        with self._connection() as db:
            return self._object(self._read(db, ref, revision))

    def save(self, payload):
        item = recipe(payload)
        ref, expected = item.pop("id", None), item.pop("revision", None)
        fields = (item["room_id"], item["name"].casefold(), json.dumps(item, ensure_ascii=False))
        with self._connection(write=True) as db:
            try:
                if ref is None:
                    if db.execute("SELECT COUNT(*) FROM scene_studio_recipes").fetchone()[0] >= MAX_RECIPES:
                        raise StudioError("The scene library is full. Delete a scene before adding another.", 409)
                    ref, revision = uuid4().hex, 1
                    db.execute("INSERT INTO scene_studio_recipes(id,room,name_key,payload,revision) VALUES(?,?,?,?,?)",
                               (ref, *fields, revision))
                else:
                    current = self._read(db, ref, expected)
                    revision = current[2] + 1
                    db.execute("UPDATE scene_studio_recipes SET room=?,name_key=?,payload=?,revision=? WHERE id=?",
                               (*fields, revision, ref))
            except sqlite3.IntegrityError:
                raise StudioError("A scene with this name already exists in this room.", 409) from None
        return {**item, "id": ref, "revision": revision}

    def delete(self, ref, revision=None):
        with self._connection(write=True) as db:
            self._read(db, ref, revision)
            db.execute("DELETE FROM scene_studio_recipes WHERE id=?", (ref,))


class Applier:
    """Bound and serialize explicit runs in the Director worker; never retry a write."""
    def __init__(self, catalog, write_light):
        self.catalog = catalog
        self.write_light = write_light
        self.lock = asyncio.Lock()
        self.next_attempt = 0.0

    async def apply(self, load, ref, revision):
        if self.lock.locked() or time.monotonic() < self.next_attempt:
            raise StudioError("Another scene is being applied or just finished. Check the room first.", 429)
        async with self.lock:
            self.next_attempt = time.monotonic() + 2.0
            saved = await load(ref, revision)
            rooms = await self.catalog()
            if rooms is None:
                raise StudioError("Home Assistant is unavailable. No changes were sent.", 503)
            steps = checked_actions(saved, rooms)
            # Refuse stale edits/deletes arriving during the fresh HA preflight.
            await load(ref, saved["revision"])
            deadline = time.monotonic() + 18.0
            try:
                for index, step in enumerate(steps):
                    left = deadline - time.monotonic()
                    if left <= 0:
                        raise StudioError(f"Stopped after {index} acknowledged changes. The remaining "
                                          "lights were not attempted. Check the room before retrying.", 502)
                    try:
                        result = await asyncio.wait_for(self.write_light(step), timeout=min(4.0, left))
                        if not isinstance(result, dict) or result.get("ok") is not True:
                            raise RuntimeError("Not acknowledged")
                    except Exception:
                        raise StudioError(f"Home Assistant acknowledged {index} of {len(steps)} changes. "
                                          "The next light may have changed; the remaining lights were not "
                                          "attempted. Check the room before retrying.", 502) from None
            finally:
                self.next_attempt = time.monotonic() + 2.0
        return {"ok": True, "applied": len(steps)}
