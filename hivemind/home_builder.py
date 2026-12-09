"""Dynamic home floor-plan architecture, setup wizard config, and Hivemind Zero blank-slate exporter."""

from __future__ import annotations

import copy
import json
import os
import re
import shutil
import sqlite3
import subprocess
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


DIRECTOR_DIR = Path(__file__).resolve().parent
DEFAULT_ANDROID_SRC = Path("/srv/hivemind/projects/HivemindAndroid")
DEFAULT_EXPORT_DIR = Path("/srv/hivemind/projects/HivemindOpen")

_FLOOR_KEY_RE = re.compile(r"^[a-z0-9_-]{1,24}$")
_SLUG_CLEAN_RE = re.compile(r"[^a-z0-9]+")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _slugify(text: str, fallback: str = "item") -> str:
    s = _SLUG_CLEAN_RE.sub("_", (text or "").strip().lower()).strip("_")
    return (s[:24] or fallback)


def _blank_slate_env() -> bool:
    return os.environ.get("HIVEMIND_BLANK_SLATE", "").strip().lower() in {"1", "true", "yes", "on"}


# Starter floor-plan presets.
# `townhouse_3f` preserves the exact 3-floor normalized coordinates of the live Hivemind blueprint.
ARCHITECTURE_PRESETS: dict[str, dict[str, Any]] = {
    "townhouse_3f": {
        "id": "townhouse_3f",
        "name": "3-Floor Townhouse + Yards",
        "description": "Ground floor with Backyard & Front Yard, 1st floor with open void, and 2nd floor with terrace.",
        "floors": [
            {
                "key": "bg",
                "title": "GROUND · 00",
                "short_label": "Ground",
                "has_backyard": True,
                "has_front_yard": True,
                "rooms": [
                    {"id": "living_room", "x": 0.0, "y": 0.0, "w": 1.0, "h": 0.67, "label": "Living Room"},
                    {"id": "wc", "x": 0.0, "y": 0.67, "w": 0.22, "h": 0.19, "label": "WC"},
                    {"id": "mk", "x": 0.0, "y": 0.86, "w": 0.22, "h": 0.14, "label": "MK"},
                    {"id": "hall_stairs", "x": 0.22, "y": 0.67, "w": 0.37, "h": 0.33, "label": "Hall / Stairs", "stairs": True},
                    {"id": "kitchen", "x": 0.59, "y": 0.67, "w": 0.41, "h": 0.33, "label": "Kitchen"},
                ],
            },
            {
                "key": "1e",
                "title": "1ST FLOOR · 01",
                "short_label": "1st",
                "has_backyard": False,
                "has_front_yard": False,
                "rooms": [
                    {"id": "bedroom", "x": 0.0, "y": 0.0, "w": 0.53, "h": 0.48, "label": "Bedroom"},
                    {"id": "void", "x": 0.53, "y": 0.0, "w": 0.47, "h": 0.42, "label": "Void", "sub": "Open", "dashed": True},
                    {"id": "landing_storage", "x": 0.53, "y": 0.42, "w": 0.47, "h": 0.20, "label": "Landing / Storage"},
                    {"id": "guest_room", "x": 0.0, "y": 0.48, "w": 0.50, "h": 0.52, "label": "Guest Room"},
                    {"id": "hall_1e", "x": 0.50, "y": 0.62, "w": 0.23, "h": 0.38, "label": "Hall", "sub": "2e Stairs", "spiral": True},
                    {"id": "bathroom", "x": 0.73, "y": 0.62, "w": 0.27, "h": 0.38, "label": "Bathroom"},
                ],
            },
            {
                "key": "2e",
                "title": "2ND FLOOR · 02",
                "short_label": "2nd",
                "has_backyard": False,
                "has_front_yard": False,
                "rooms": [
                    {"id": "roof_terrace", "x": 0.0, "y": 0.0, "w": 0.31, "h": 1.0, "label": "Roof Terrace", "sub": "Terrace", "terrace": True},
                    {"id": "office", "x": 0.31, "y": 0.0, "w": 0.69, "h": 0.54, "label": "Office"},
                    {"id": "landing_2e", "x": 0.31, "y": 0.54, "w": 0.28, "h": 0.46, "label": "Landing", "sub": "3e Stairs", "spiral": True},
                    {"id": "bedroom_2", "x": 0.59, "y": 0.54, "w": 0.41, "h": 0.46, "label": "Bedroom 2"},
                ],
            },
        ],
    },
    "house_2f": {
        "id": "house_2f",
        "name": "2-Story Family Home",
        "description": "Two balanced levels with backyard/front yard, open living & dining, office, and primary suite.",
        "floors": [
            {
                "key": "bg",
                "title": "GROUND · 00",
                "short_label": "Ground",
                "has_backyard": True,
                "has_front_yard": True,
                "rooms": [
                    {"id": "living_room", "x": 0.0, "y": 0.0, "w": 0.62, "h": 0.64, "label": "Living Room"},
                    {"id": "kitchen_dining", "x": 0.62, "y": 0.0, "w": 0.38, "h": 0.64, "label": "Kitchen & Dining"},
                    {"id": "wc", "x": 0.0, "y": 0.64, "w": 0.28, "h": 0.36, "label": "WC / Utility"},
                    {"id": "hall_stairs", "x": 0.28, "y": 0.64, "w": 0.34, "h": 0.36, "label": "Hall / Stairs", "stairs": True},
                    {"id": "entry", "x": 0.62, "y": 0.64, "w": 0.38, "h": 0.36, "label": "Entryway"},
                ],
            },
            {
                "key": "1e",
                "title": "UPSTAIRS · 01",
                "short_label": "Upstairs",
                "has_backyard": False,
                "has_front_yard": False,
                "rooms": [
                    {"id": "primary_bedroom", "x": 0.0, "y": 0.0, "w": 0.54, "h": 0.56, "label": "Primary Bedroom"},
                    {"id": "bedroom_2", "x": 0.54, "y": 0.0, "w": 0.46, "h": 0.56, "label": "Bedroom 2"},
                    {"id": "office", "x": 0.0, "y": 0.56, "w": 0.42, "h": 0.44, "label": "Office"},
                    {"id": "landing", "x": 0.42, "y": 0.56, "w": 0.26, "h": 0.44, "label": "Landing", "stairs": True},
                    {"id": "bathroom", "x": 0.68, "y": 0.56, "w": 0.32, "h": 0.44, "label": "Bathroom"},
                ],
            },
        ],
    },
    "apartment_1f": {
        "id": "apartment_1f",
        "name": "Modern 1-Floor Apartment",
        "description": "Single-level flat with open living & kitchen, bedroom, office, bathroom, and balcony.",
        "floors": [
            {
                "key": "bg",
                "title": "MAIN FLOOR · 00",
                "short_label": "Main",
                "has_backyard": False,
                "has_front_yard": False,
                "rooms": [
                    {"id": "balcony", "x": 0.0, "y": 0.0, "w": 0.24, "h": 1.0, "label": "Balcony", "sub": "Outdoor", "terrace": True},
                    {"id": "living_kitchen", "x": 0.24, "y": 0.0, "w": 0.76, "h": 0.52, "label": "Living & Kitchen"},
                    {"id": "bedroom", "x": 0.24, "y": 0.52, "w": 0.38, "h": 0.48, "label": "Bedroom"},
                    {"id": "hallway", "x": 0.62, "y": 0.52, "w": 0.16, "h": 0.48, "label": "Hall"},
                    {"id": "bathroom", "x": 0.78, "y": 0.52, "w": 0.22, "h": 0.24, "label": "Bath"},
                    {"id": "office", "x": 0.78, "y": 0.76, "w": 0.22, "h": 0.24, "label": "Office"},
                ],
            },
        ],
    },
    "studio_blank": {
        "id": "studio_blank",
        "name": "Minimal Studio / Blank Canvas",
        "description": "Clean 3-room starter layout ready to customize from scratch.",
        "floors": [
            {
                "key": "bg",
                "title": "STUDIO · 00",
                "short_label": "Main",
                "has_backyard": False,
                "has_front_yard": False,
                "rooms": [
                    {"id": "main_space", "x": 0.0, "y": 0.0, "w": 1.0, "h": 0.68, "label": "Main Living Space"},
                    {"id": "kitchenette", "x": 0.0, "y": 0.68, "w": 0.62, "h": 0.32, "label": "Kitchenette"},
                    {"id": "bathroom", "x": 0.62, "y": 0.68, "w": 0.38, "h": 0.32, "label": "Bathroom"},
                ],
            },
        ],
    },
}

PRESET_ORDER = ["townhouse_3f", "house_2f", "apartment_1f", "studio_blank"]


def get_preset_summaries() -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for pid in PRESET_ORDER:
        p = ARCHITECTURE_PRESETS[pid]
        out.append({
            "id": p["id"],
            "name": p["name"],
            "description": p["description"],
            "floor_count": len(p["floors"]),
            "room_count": sum(len(f["rooms"]) for f in p["floors"]),
        })
    return out


def validate_architecture(arch: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(arch, dict):
        raise ValueError("Architecture must be an object.")
    floors_in = arch.get("floors")
    if not isinstance(floors_in, list) or not (1 <= len(floors_in) <= 5):
        raise ValueError("Architecture must contain between 1 and 5 floors.")

    seen_keys: set[str] = set()
    clean_floors: list[dict[str, Any]] = []

    for idx, fl in enumerate(floors_in):
        if not isinstance(fl, dict):
            raise ValueError(f"Floor #{idx + 1} must be an object.")
        raw_key = str(fl.get("key") or "").strip().lower()
        if not _FLOOR_KEY_RE.match(raw_key):
            raise ValueError(f"Floor #{idx + 1} key must match ^[a-z0-9_-]{{1,24}}$ (got {raw_key!r}).")
        if raw_key in seen_keys:
            raise ValueError(f"Duplicate floor key: {raw_key!r}.")
        seen_keys.add(raw_key)

        title = str(fl.get("title") or "").strip()[:48] or raw_key.upper()
        short_label = str(fl.get("short_label") or "").strip()[:16] or title[:12]
        has_backyard = bool(fl.get("has_backyard", False))
        has_front_yard = bool(fl.get("has_front_yard", False))

        rooms_in = fl.get("rooms")
        if not isinstance(rooms_in, list) or not (1 <= len(rooms_in) <= 20):
            raise ValueError(f"Floor {raw_key!r} must contain between 1 and 20 rooms.")

        seen_room_ids: set[str] = set()
        clean_rooms: list[dict[str, Any]] = []
        for r_idx, rm in enumerate(rooms_in):
            if not isinstance(rm, dict):
                raise ValueError(f"Floor {raw_key!r} room #{r_idx + 1} must be an object.")
            label = str(rm.get("label") or "").strip()[:40]
            if not label:
                raise ValueError(f"Floor {raw_key!r} room #{r_idx + 1} needs a non-empty label.")

            rid = _slugify(str(rm.get("id") or label), f"room_{r_idx + 1}")
            if rid in seen_room_ids:
                rid = f"{rid[:20]}_{r_idx + 1}"
            seen_room_ids.add(rid)

            try:
                x = round(float(rm.get("x", 0.0)), 4)
                y = round(float(rm.get("y", 0.0)), 4)
                w = round(float(rm.get("w", 0.25)), 4)
                h = round(float(rm.get("h", 0.25)), 4)
            except (TypeError, ValueError):
                raise ValueError(f"Room {label!r} coordinates must be numeric.") from None

            if not (0.0 <= x < 1.0 and 0.0 <= y < 1.0):
                raise ValueError(f"Room {label!r} origin (x={x}, y={y}) must be inside [0, 1).")
            if not (0.08 <= w <= 1.0 and 0.08 <= h <= 1.0):
                raise ValueError(f"Room {label!r} size (w={w}, h={h}) must be between 0.08 and 1.0.")
            if x + w > 1.01 or y + h > 1.01:
                raise ValueError(f"Room {label!r} extends past boundary (x+w={x+w:.2f}, y+h={y+h:.2f}).")

            clean_rm: dict[str, Any] = {
                "id": rid,
                "x": x,
                "y": y,
                "w": min(w, round(1.0 - x, 4)) if x + w > 1.0 else w,
                "h": min(h, round(1.0 - y, 4)) if y + h > 1.0 else h,
                "label": label,
            }
            sub = str(rm.get("sub") or "").strip()[:32]
            if sub:
                clean_rm["sub"] = sub
            for flag in ("dashed", "terrace", "spiral", "stairs"):
                if rm.get(flag):
                    clean_rm[flag] = True
            clean_rooms.append(clean_rm)

        clean_floors.append({
            "key": raw_key,
            "title": title,
            "short_label": short_label,
            "has_backyard": has_backyard,
            "has_front_yard": has_front_yard,
            "rooms": clean_rooms,
        })

    preset_id = str(arch.get("preset_id") or "custom").strip()[:32] or "custom"
    return {
        "preset_id": preset_id,
        "floors": clean_floors,
        "updated_at": _now_iso(),
    }


COUNTRY_PRESETS: list[dict[str, Any]] = [
    {"code": "NL", "name": "Netherlands", "currency": "EUR", "currency_symbol": "€", "temperature_unit": "C", "unit_system": "metric", "timezone": "Europe/Amsterdam", "kwh_price": 0.28},
    {"code": "US", "name": "United States", "currency": "USD", "currency_symbol": "$", "temperature_unit": "F", "unit_system": "imperial", "timezone": "America/New_York", "kwh_price": 0.17},
    {"code": "GB", "name": "United Kingdom", "currency": "GBP", "currency_symbol": "£", "temperature_unit": "C", "unit_system": "metric", "timezone": "Europe/London", "kwh_price": 0.25},
    {"code": "DE", "name": "Germany", "currency": "EUR", "currency_symbol": "€", "temperature_unit": "C", "unit_system": "metric", "timezone": "Europe/Berlin", "kwh_price": 0.36},
    {"code": "FR", "name": "France", "currency": "EUR", "currency_symbol": "€", "temperature_unit": "C", "unit_system": "metric", "timezone": "Europe/Paris", "kwh_price": 0.25},
    {"code": "CA", "name": "Canada", "currency": "CAD", "currency_symbol": "$", "temperature_unit": "C", "unit_system": "metric", "timezone": "America/Toronto", "kwh_price": 0.14},
    {"code": "AU", "name": "Australia", "currency": "AUD", "currency_symbol": "$", "temperature_unit": "C", "unit_system": "metric", "timezone": "Australia/Sydney", "kwh_price": 0.32},
    {"code": "JP", "name": "Japan", "currency": "JPY", "currency_symbol": "¥", "temperature_unit": "C", "unit_system": "metric", "timezone": "Asia/Tokyo", "kwh_price": 31.0},
    {"code": "CUSTOM", "name": "Custom Region", "currency": "EUR", "currency_symbol": "€", "temperature_unit": "C", "unit_system": "metric", "timezone": "UTC", "kwh_price": 0.25},
]

_CURRENCY_SYMBOLS: dict[str, str] = {
    "EUR": "€",
    "USD": "$",
    "GBP": "£",
    "CAD": "C$",
    "AUD": "A$",
    "JPY": "¥",
    "CHF": "CHF ",
    "SEK": "kr ",
    "NOK": "kr ",
    "DKK": "kr ",
}


def _symbol_for_currency(code: str) -> str:
    up = str(code or "EUR").strip().upper()
    return _CURRENCY_SYMBOLS.get(up, up + " " if up else "€")


def validate_profile(profile: dict[str, Any], existing: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(profile, dict):
        raise ValueError("Profile must be an object.")
    merged = dict(existing)
    if "home_name" in profile:
        name = str(profile.get("home_name") or "").strip()[:48]
        if not name:
            raise ValueError("Home name cannot be empty.")
        merged["home_name"] = name
    if "country" in profile:
        country = str(profile.get("country") or "NL").strip().upper()[:12] or "NL"
        merged["country"] = country
    if "timezone" in profile:
        tz = str(profile.get("timezone") or "").strip()[:48]
        if tz:
            merged["timezone"] = tz
    if "currency" in profile:
        cur = str(profile.get("currency") or "EUR").strip().upper()[:8] or "EUR"
        merged["currency"] = cur
        if "currency_symbol" not in profile:
            merged["currency_symbol"] = _symbol_for_currency(cur)
    if "currency_symbol" in profile:
        sym = str(profile.get("currency_symbol") or "").strip()[:6]
        merged["currency_symbol"] = sym or _symbol_for_currency(merged.get("currency", "EUR"))
    if "temperature_unit" in profile:
        tu = str(profile.get("temperature_unit") or "C").strip().upper().lstrip("°")
        if tu not in {"C", "F"}:
            raise ValueError("Temperature unit must be C or F.")
        merged["temperature_unit"] = tu
    if "unit_system" in profile:
        us = str(profile.get("unit_system") or "metric").strip().lower()
        if us not in {"metric", "imperial"}:
            raise ValueError("Unit system must be metric or imperial.")
        merged["unit_system"] = us
    if "kwh_price" in profile:
        try:
            price = round(float(profile["kwh_price"]), 4)
        except (TypeError, ValueError):
            raise ValueError("Energy rate (kwh_price) must be numeric.") from None
        if not (0.0 <= price <= 1000.0):
            raise ValueError("Energy rate must be between 0 and 1000.")
        merged["kwh_price"] = price
    if "location_name" in profile:
        loc = str(profile.get("location_name") or "").strip()[:80]
        merged["location_name"] = loc
    if "latitude" in profile:
        lat_raw = profile.get("latitude")
        if lat_raw is None or lat_raw == "":
            merged["latitude"] = None
        else:
            try:
                lat_val = round(float(lat_raw), 4)
            except (TypeError, ValueError):
                raise ValueError("Latitude must be numeric.") from None
            if not (-90.0 <= lat_val <= 90.0):
                raise ValueError("Latitude must be between -90 and 90.")
            merged["latitude"] = lat_val
    if "longitude" in profile:
        lon_raw = profile.get("longitude")
        if lon_raw is None or lon_raw == "":
            merged["longitude"] = None
        else:
            try:
                lon_val = round(float(lon_raw), 4)
            except (TypeError, ValueError):
                raise ValueError("Longitude must be numeric.") from None
            if not (-180.0 <= lon_val <= 180.0):
                raise ValueError("Longitude must be between -180 and 180.")
            merged["longitude"] = lon_val
    if "setup_completed" in profile:
        merged["setup_completed"] = bool(profile["setup_completed"])
    if "preset_id" in profile:
        merged["preset_id"] = str(profile["preset_id"] or "custom")[:32]
    merged["updated_at"] = _now_iso()
    return merged


class HomeConfigStore:
    """Persists dynamic home profile and floor architecture in SQLite settings."""

    def __init__(self, db_path: Path):
        self.db_path = Path(db_path)

    @contextmanager
    def _conn(self):
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            yield conn
        finally:
            conn.close()

    def get_setting(self, key: str, default: str = "") -> str:
        with self._conn() as conn:
            row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
            return str(row["value"]) if row else default

    def set_setting(self, key: str, value: str) -> None:
        with self._conn() as conn:
            conn.execute(
                "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, value),
            )
            conn.commit()

    def _default_preset_id(self) -> str:
        return "house_2f" if _blank_slate_env() else "townhouse_3f"

    def _default_profile(self) -> dict[str, Any]:
        blank = _blank_slate_env()
        return {
            "home_name": "My Hivemind Home" if blank else "Hivemind",
            "country": "CUSTOM" if blank else "NL",
            "timezone": os.environ.get("TZ", "UTC" if blank else "Europe/Amsterdam"),
            "currency": "EUR",
            "currency_symbol": "€",
            "temperature_unit": "C",
            "unit_system": "metric",
            "kwh_price": 0.28,
            "setup_completed": False if blank else True,
            "preset_id": self._default_preset_id(),
            "updated_at": _now_iso(),
        }

    def get_profile(self) -> dict[str, Any]:
        default_p = self._default_profile()
        raw = self.get_setting("home_profile", "")
        if not raw:
            return default_p
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                default_p.update(parsed)
        except Exception:
            pass
        return default_p

    def get_architecture(self) -> dict[str, Any]:
        raw = self.get_setting("home_architecture", "")
        if raw:
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict) and isinstance(parsed.get("floors"), list) and parsed["floors"]:
                    return parsed
            except Exception:
                pass
        pid = self._default_preset_id()
        preset = copy.deepcopy(ARCHITECTURE_PRESETS[pid])
        return {
            "preset_id": pid,
            "floors": preset["floors"],
            "updated_at": None,
        }

    def get_config(self) -> dict[str, Any]:
        return {
            "profile": self.get_profile(),
            "architecture": self.get_architecture(),
            "country_presets": COUNTRY_PRESETS,
            "presets": get_preset_summaries(),
            "preset_definitions": {pid: copy.deepcopy(ARCHITECTURE_PRESETS[pid]) for pid in PRESET_ORDER},
            "blank_slate_mode": _blank_slate_env(),
        }

    def save_config(
        self,
        *,
        profile: dict[str, Any] | None = None,
        architecture: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if architecture is not None:
            clean_arch = validate_architecture(architecture)
            self.set_setting("home_architecture", json.dumps(clean_arch))
            if profile is None:
                cur_prof = self.get_profile()
                cur_prof["preset_id"] = clean_arch["preset_id"]
                cur_prof["updated_at"] = _now_iso()
                self.set_setting("home_profile", json.dumps(cur_prof))
        if profile is not None:
            clean_prof = validate_profile(profile, self.get_profile())
            self.set_setting("home_profile", json.dumps(clean_prof))
        return self.get_config()

    def apply_preset(self, preset_id: str) -> dict[str, Any]:
        pid = (preset_id or "").strip()
        if pid not in ARCHITECTURE_PRESETS:
            raise ValueError(f"Unknown floor-plan preset: {pid!r}")
        preset = copy.deepcopy(ARCHITECTURE_PRESETS[pid])
        arch = {
            "preset_id": pid,
            "floors": preset["floors"],
        }
        cur_prof = self.get_profile()
        cur_prof["preset_id"] = pid
        return self.save_config(profile=cur_prof, architecture=arch)


# ==============================================================================
# Hivemind Zero — Deterministic Blank-Slate Exporter & Privacy Scanner Gate
# ==============================================================================

_SKIP_DIR_NAMES = {
    ".git",
    ".venv",
    "venv",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    "dist",
    ".vite",
    ".private-sourcemaps",
    "docs",
    "build",
    ".gradle",
    "artifacts",
    ".idea",
    ".kotlin",
}

_FORBIDDEN_FILENAMES = {
    "secrets.env",
    ".env",
    "keystore.env",
    "google-services.json",
    "credentials.json",
}

_FORBIDDEN_SUFFIXES = {
    ".db",
    ".db-wal",
    ".db-shm",
    ".sqlite",
    ".sqlite3",
    ".jks",
    ".keystore",
    ".p12",
    ".pfx",
    ".pem",
    ".key",
    ".apk",
    ".aab",
    ".log",
    ".tsbuildinfo",
}

_SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("google_api_key", re.compile(r"AIza[0-9A-Za-z_-]{20,}")),
    ("openai_or_sk_key", re.compile(r"\bsk-(?:proj-)?[0-9A-Za-z_-]{20,}")),
    ("github_pat", re.compile(r"\bgh[pousr]_[0-9A-Za-z]{20,}")),
    ("jwt_token", re.compile(r"\beyJhbGciOi[0-9A-Za-z._-]{25,}")),
    ("private_key_block", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")),
]

# BEGIN_PERSONAL_BLOCKLIST
# Template rules for blank-slate self-exports (no personal identifiers stored in public repo).
_ANONYMIZE_TEXT_RULES: list[tuple[str, str]] = []
_ANONYMIZE_REGEX_RULES: list[tuple[re.Pattern[str], str]] = []
_PRIVACY_SCAN_PATTERNS: list[tuple[str, re.Pattern[str]]] = []
# END_PERSONAL_BLOCKLIST

_EXPORT_BLOCKLIST_REPLACEMENT = """# BEGIN_PERSONAL_BLOCKLIST
# Template rules for blank-slate self-exports (no personal identifiers stored in public repo).
_ANONYMIZE_TEXT_RULES: list[tuple[str, str]] = []
_ANONYMIZE_REGEX_RULES: list[tuple[re.Pattern[str], str]] = []
_PRIVACY_SCAN_PATTERNS: list[tuple[str, re.Pattern[str]]] = []
# END_PERSONAL_BLOCKLIST"""


def _anonymize_content(text: str, *, is_home_builder: bool = False) -> str:
    if is_home_builder:
        start_tok = "# BEGIN_PERSONAL_BLOCKLIST"
        end_tok = "# END_PERSONAL_BLOCKLIST"
        s_idx = text.find(start_tok)
        e_idx = text.find(end_tok)
        if s_idx != -1 and e_idx != -1 and e_idx > s_idx:
            text = text[:s_idx] + _EXPORT_BLOCKLIST_REPLACEMENT + text[e_idx + len(end_tok):]

    out = text
    for old, new in _ANONYMIZE_TEXT_RULES:
        if old in ("owner", "Owner", "partner", "Partner"):
            out = re.sub(rf"\b{re.escape(old)}\b", new, out)
        else:
            out = out.replace(old, new)
    for rx, new in _ANONYMIZE_REGEX_RULES:
        out = rx.sub(new, out)
    return out


def _copy_clean_tree(src: Path, dst: Path, *, skip_tests: bool = False) -> int:
    copied = 0
    if not src.exists():
        return copied
    for root, dirs, files in os.walk(src):
        rel_root = Path(root).relative_to(src)
        kept_dirs: list[str] = []
        for d in dirs:
            if d in _SKIP_DIR_NAMES:
                continue
            if skip_tests and d == "tests" and rel_root == Path("."):
                continue
            kept_dirs.append(d)
        dirs[:] = kept_dirs

        out_sub = dst / rel_root
        out_sub.mkdir(parents=True, exist_ok=True)
        for fname in files:
            low = fname.lower()
            if low in _FORBIDDEN_FILENAMES:
                continue
            p = Path(root) / fname
            if p.suffix.lower() in _FORBIDDEN_SUFFIXES:
                continue
            if low == ".env.local" or low.endswith(".keystore"):
                continue

            dest_file = out_sub / fname
            is_hb = rel_root == Path(".") and fname == "home_builder.py"
            try:
                raw = p.read_text(encoding="utf-8")
                cleaned = _anonymize_content(raw, is_home_builder=is_hb)
                dest_file.write_text(cleaned, encoding="utf-8")
            except UnicodeDecodeError:
                shutil.copy2(p, dest_file)
            copied += 1
    return copied


def scan_export_cleanliness(out_dir: Path) -> dict[str, Any]:
    """Scan an exported Hivemind Zero tree and return leak/secret audit results."""
    root = Path(out_dir)
    violations: list[dict[str, str]] = []
    files_scanned = 0
    total_bytes = 0

    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d != ".git"]
        for fname in files:
            p = Path(dirpath) / fname
            rel = str(p.relative_to(root)).replace("\\", "/")
            files_scanned += 1
            try:
                total_bytes += p.stat().st_size
            except OSError:
                pass

            low = fname.lower()
            if low in _FORBIDDEN_FILENAMES or p.suffix.lower() in _FORBIDDEN_SUFFIXES:
                violations.append({"file": rel, "rule": "forbidden_file", "snippet": fname})
                continue

            try:
                txt = p.read_text(encoding="utf-8")
            except UnicodeDecodeError:
                continue

            for rule_name, rx in [*_PRIVACY_SCAN_PATTERNS, *_SECRET_PATTERNS]:
                m = rx.search(txt)
                if m:
                    start = max(0, m.start() - 18)
                    end = min(len(txt), m.end() + 18)
                    snippet = txt[start:end].replace("\n", " ").strip()
                    violations.append({"file": rel, "rule": rule_name, "snippet": snippet[:80]})

    return {
        "ok": len(violations) == 0,
        "files_scanned": files_scanned,
        "total_bytes": total_bytes,
        "violations": violations,
        "scanned_at": _now_iso(),
    }


def _write_open_source_scaffold(out_dir: Path) -> None:
    (out_dir / "LICENSE").write_text(
        """MIT License

Copyright (c) 2026 Hivemind Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
""",
        encoding="utf-8",
    )

    (out_dir / ".gitignore").write_text(
        """.env
secrets.env
*.db
*.db-wal
*.db-shm
*.sqlite*
*.jks
*.keystore
*.apk
__pycache__/
.venv/
node_modules/
hivemind/frontend/dist/
hivemind/static/dist/
director/frontend/dist/
director/static/dist/
.gradle/
build/
""",
        encoding="utf-8",
    )

    (out_dir / "repository.yaml").write_text(
        """name: Hivemind Zero
url: https://github.com/Tienssz/hivemind-zero
maintainer: Hivemind Contributors
""",
        encoding="utf-8",
    )

    (out_dir / ".gitattributes").write_text(
        """*.sh text eol=lf
Dockerfile text eol=lf
*.py text eol=lf
*.ts text eol=lf
*.tsx text eol=lf
*.yml text eol=lf
*.yaml text eol=lf
""",
        encoding="utf-8",
    )

    wf_dir = out_dir / ".github" / "workflows"
    wf_dir.mkdir(parents=True, exist_ok=True)
    (wf_dir / "docker-image.yml").write_text(
        """name: Publish Docker Image

on:
  push:
    branches: [main]
    paths:
      - "hivemind/**"
      - ".github/workflows/docker-image.yml"
  workflow_dispatch:

permissions:
  contents: read
  packages: write

jobs:
  docker:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Set up QEMU
        uses: docker/setup-qemu-action@v3

      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3

      - name: Log in to GitHub Container Registry
        uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - name: Extract Docker metadata
        id: meta
        uses: docker/metadata-action@v5
        with:
          images: ghcr.io/${{ github.repository }}
          tags: |
            type=raw,value=latest,enable={{is_default_branch}}
            type=sha

      - name: Build and push
        uses: docker/build-push-action@v6
        with:
          context: ./hivemind
          platforms: linux/amd64,linux/arm64
          push: true
          tags: ${{ steps.meta.outputs.tags }}
          labels: ${{ steps.meta.outputs.labels }}
          cache-from: type=gha
          cache-to: type=gha,mode=max
""",
        encoding="utf-8",
    )

    (out_dir / ".env.example").write_text(
        """# Hivemind Zero Configuration Template
# Optional: Hivemind boots cleanly without .env! Copy to .env to customize defaults.

HIVEMIND_BLANK_SLATE=1
HIVEMIND_IP=192.168.1.100
TZ=Europe/Amsterdam

# Home Assistant (optional, auto-discovered under HAOS Supervisor or set in the UI)
# When Docker runs on Windows/macOS and HA is on your host/LAN, use host IP or http://host.docker.internal:8123
HA_URL=http://homeassistant:8123
HA_TOKEN=

# Cloud AI API Keys (optional — or paste them anytime in System -> Integrations)
OPENAI_API_KEY=
GEMINI_API_KEY=
ANTHROPIC_API_KEY=

# Local AI / Ollama (used automatically with: docker compose --profile local-ai up -d)
OLLAMA_URL=http://ollama:11434

# Sovereign Memory Vault
VAULT_MCP_URL=http://127.0.0.1:8001/mcp/

# UniFi Network Controller (optional)
UNIFI_HOST=192.168.1.1
UNIFI_API_KEY=

# Telegram Notifications (optional)
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=

# Voice Engine TTS (default: offline Piper; optional: ElevenLabs Studio TTS)
VOICE_TTS_PROVIDER=piper
ELEVENLABS_API_KEY=
ELEVENLABS_VOICE_ID=JBFqnCBsd6RMkjVDRZzb
ELEVENLABS_MODEL_ID=eleven_flash_v2_5
""",
        encoding="utf-8",
    )

    (out_dir / "docker-compose.yml").write_text(
        """services:
  hivemind:
    build:
      context: ./hivemind
    container_name: hivemind-director
    restart: unless-stopped
    ports:
      - "8000:8000"
    env_file:
      - path: .env
        required: false
    environment:
      - HIVEMIND_BLANK_SLATE=1
      - DIRECTOR_DB_PATH=/data/director.db
    extra_hosts:
      - "host.docker.internal:host-gateway"
    volumes:
      - hivemind_data:/data

  # Optional smart-home stack (Linux host networking for mDNS / Matter discovery;
  # on Windows/macOS Docker Desktop, connect to an existing HA/HAOS box or map port 8123:8123).
  homeassistant:
    image: ghcr.io/home-assistant/home-assistant:stable
    container_name: hivemind-homeassistant
    profiles: ["smarthome", "full"]
    restart: unless-stopped
    network_mode: host
    volumes:
      - ha_config:/config

  matter-server:
    image: ghcr.io/home-assistant-libs/python-matter-server:stable
    container_name: hivemind-matter-server
    profiles: ["smarthome", "full"]
    restart: unless-stopped
    network_mode: host
    volumes:
      - matter_data:/data

  # Optional ~3.5 GB local LLM engine (skip on light / cloud-API setups).
  ollama:
    image: ollama/ollama:latest
    container_name: hivemind-ollama
    profiles: ["local-ai", "full"]
    restart: unless-stopped
    ports:
      - "11434:11434"
    volumes:
      - ollama_data:/root/.ollama

volumes:
  hivemind_data:
  ha_config:
  matter_data:
  ollama_data:
""",
        encoding="utf-8",
    )

    (out_dir / "README.md").write_text(
        """https://github.com/user-attachments/assets/cc5cbfea-5293-490b-a3b3-49acca727728

# Hivemind Zero

**A 2027 spatial face, visual floor-plan builder, and local AI brain built on top of Home Assistant — or running standalone in Docker on Windows, macOS, Linux, a VM, mini-PC, or spare laptop.**

> **Security Notice (Important):** Hivemind Zero is designed strictly for your trusted local home network (LAN) or encrypted Tailscale / WireGuard VPN. It provides direct hardware control with origin checks, not multi-user internet authentication — **never expose port `8000` directly to the public internet** without a reverse proxy & authentication layer.

## Customizable Foundation · Built With AI

Hivemind Zero is a **working smart-home OS template & foundation** built by an IT generalist directing AI coding agents over SSH (`If -> Then -> Verify`). Connect **ChatGPT Codex, Antigravity, or Claude Code** straight to your server or workspace and tailor rooms, dashboards, or integrations as you see fit.

> **Scope & Maintenance:** Shared as a clean MIT-licensed starting point. Updates are pushed on a best-effort basis whenever I improve my own homelab — there is **no SLA or mandatory upgrade treadmill**.

## System Requirements (Local LLM Optional!)

| Mode | Hardware Needed | AI Engine |
| --- | --- | --- |
| **Light / Cloud-API Mode *(Easiest)*** | Any Docker host — **Windows/macOS PC, Linux VM, mini-PC, spare laptop, or Pi 4/5** (`2 GB RAM`, `2 GB disk`, **no GPU**) | Connect your **ChatGPT/Codex, Gemini, Antigravity, or Claude** subscription or API key — **zero local LLM download required** |
| **100% Offline Local Mode** | Linux / VM / mini-PC / spare laptop with `8–16 GB RAM` (4 GB+ VRAM GPU optional) | Opt-in local **Ollama** (`--profile local-ai`, ~3.5 GB download) + offline CPU **Piper TTS** |

**How 2-Tier AI Chat (`Ask`) Works:** Every chat message sees your live rooms, lights, climate, sensors, local SQLite memories, and connected member accounts (Google Calendar, Spotify, Steam) — answering fast via local Ollama or automatically using your **OpenAI, Gemini, or Anthropic API key** (configured directly in **System → Integrations**, zero local LLM required).

## Choose Your Install Path

### Option 1: Home Assistant OS (HAOS) Add-on *(Easiest — Zero YAML)*
Already running Home Assistant OS? Hivemind snaps right on top of your existing entities and auto-discovers Home Assistant via `SUPERVISOR_TOKEN`:
1. In Home Assistant open **Settings → Add-ons → Add-on Store → ⋮ → Repositories**.
2. Add your forked/cloned repository URL (containing [`repository.yaml`](repository.yaml)).
3. Install **Hivemind Zero**, click **Start**, and open the Web UI on port `8000` to launch the 4-step **Home Setup Wizard**.

### Option 2: Any Docker Host — Windows, macOS, Linux, VM, or Spare Laptop (`docker compose up -d`)
No `.env` setup or 3.5 GB Ollama pull required — default `docker compose up -d` starts Hivemind cleanly by itself in under a minute:

```bash
git clone https://github.com/Tienssz/hivemind-zero.git
cd hivemind-zero
docker compose up -d
```

Open `http://localhost:8000` — the **Home Setup Wizard** launches automatically on first boot.

Pre-built multi-arch container images (`linux/amd64`, `linux/arm64`) are also published to `ghcr.io/tienssz/hivemind-zero:latest` via GitHub Actions:
```bash
docker run -d --name hivemind -p 8000:8000 -v hivemind_data:/data ghcr.io/tienssz/hivemind-zero:latest
```

**Optional Docker Compose Profiles** *(only pull what you want)*:
- **Light / Hivemind only *(default)*:** `docker compose up -d`
- **Add Local Ollama (~3.5 GB):** `docker compose --profile local-ai up -d` *(auto-discovered at `http://ollama:11434`; click **Pull `qwen2.5:3b`** under **System → Integrations → Local Ollama AI**)*
- **Add Home Assistant + Matter *(Linux host network)*:** `docker compose --profile smarthome up -d`
- **Everything together:** `docker compose --profile full up -d`

## Getting Started & AI Development Manual

Open **[`docs/getting-started.html`](docs/getting-started.html)** in any browser for the full offline visual manual covering:
1. Choosing your host (Windows/macOS Docker Desktop, Linux VM, mini-PC, or turning a spare laptop into a 24/7 Ubuntu server)
2. Setting up passwordless SSH (`ssh-keygen`, `ssh-copy-id`, `~/.ssh/config`)
3. Installing Hivemind Zero (HAOS Add-on or `docker compose up -d`) & running the 4-Step Setup Wizard
4. **How to Develop With AI**: connecting Antigravity, Claude Code, Codex, or Cursor over SSH using a lean `AGENTS.md` / `SOUL.md` brain and copy-paste prompts

![Hivemind Zero Spatial Blueprint](docs/screenshots/02-spatial-home.png)
![Hivemind Zero Integrations and Voice Engine](docs/screenshots/04-integrations-voice.png)

## What Is Inside

- **`docs/`** — Interactive offline HTML manual ([`docs/getting-started.html`](docs/getting-started.html)) + blank-slate UI screenshots
- **`hivemind/`** — FastAPI backend + React/TypeScript/Tailwind spatial UI (doubles cleanly as both the HAOS Add-on context and Docker Compose service):
  - **Living Spatial Blueprint & Visual Floor-Plan Builder** (1–5 floors, starter presets, Hue halos, Matter climate badges, UniFi Wi-Fi pins)
  - **4-Step Home Setup Wizard** (Home Identity, Household Members, Floor Plan, Bridges)
  - **7-Trigger Local Automations Engine** (Schedule, Sun, Motion, Sensor, Arrival, Departure, One-Tap)
  - **Two-Tier Household Privacy** (shared home infrastructure + per-member **Shared / Private** personal feeds)
  - **Sovereign Memory Vault & Local AI** (SQLite + hybrid embeddings + Ollama + MCP)
  - **Voice Engine (Piper or ElevenLabs)** (offline zero-cost CPU Piper TTS by default, or optional ElevenLabs Studio TTS)
  - **Production Ops & Self-Check** (atomic SQLite `.backup` + `PRAGMA quick_check`, incident ring buffer)
- **`android/`** — Native Kotlin WebView companion app with LAN/Tailscale automatic failover, home-screen status widget, and SHA-256 self-updating APK flow. *(iPhone / iOS works natively via Safari's "Add to Home Screen" mobile web app.)*

## License

MIT — see [LICENSE](LICENSE). Built to be forked, extended, and customized for your own home.
""",
        encoding="utf-8",
    )

    hm_dir = out_dir / "hivemind"
    hm_dir.mkdir(parents=True, exist_ok=True)

    (hm_dir / "config.yaml").write_text(
        """name: "Hivemind Zero"
description: "Spatial CAD floor-plan interface, visual room builder, local automations & AI layer on top of Home Assistant."
version: "2.1.0"
slug: "hivemind_zero"
url: "https://github.com/Tienssz/hivemind-zero"
init: false
arch:
  - amd64
  - aarch64
homeassistant_api: true
ports:
  8000/tcp: 8000
ports_description:
  8000/tcp: "Hivemind Web Portal"
webui: "http://[HOST]:[PORT:8000]"
options:
  tz: "Europe/Amsterdam"
  ollama_url: "http://127.0.0.1:11434"
  unifi_host: ""
  unifi_api_key: ""
schema:
  tz: str
  ollama_url: str?
  unifi_host: str?
  unifi_api_key: password?
""",
        encoding="utf-8",
    )

    (hm_dir / "build.yaml").write_text(
        """build_from:
  amd64: "python:3.12-slim"
  aarch64: "python:3.12-slim"
""",
        encoding="utf-8",
    )

    run_sh = hm_dir / "run.sh"
    run_sh.write_text(
        """#!/usr/bin/env bash
set -euo pipefail

export HIVEMIND_BLANK_SLATE="${HIVEMIND_BLANK_SLATE:-1}"
export DIRECTOR_DB_PATH="${DIRECTOR_DB_PATH:-/data/director.db}"

if [ -f /data/options.json ]; then
  eval "$(python3 -c '
import json, shlex
opts = json.load(open("/data/options.json"))
mapping = {
    "tz": "TZ",
    "ollama_url": "OLLAMA_URL",
    "unifi_host": "UNIFI_HOST",
    "unifi_api_key": "UNIFI_API_KEY",
}
for k, env_k in mapping.items():
    v = str(opts.get(k) or "").strip()
    if v:
        print(f"export {env_k}={shlex.quote(v)}")
')"
fi

exec uvicorn director:app --host 0.0.0.0 --port 8000
""",
        encoding="utf-8",
    )
    run_sh.chmod(0o755)

    (hm_dir / ".dockerignore").write_text(
        """__pycache__/
*.pyc
*.pyo
frontend/node_modules/
.venv/
.pytest_cache/
.git/
*.db
*.db-wal
*.db-shm
""",
        encoding="utf-8",
    )

    (hm_dir / "Dockerfile").write_text(
        """FROM node:22-slim AS frontend-build
WORKDIR /src/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npx tsc -b && npx vite build --outDir /out

FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY . ./
RUN rm -rf /app/frontend && sed -i 's/\\r$//' /app/run.sh && chmod +x /app/run.sh
COPY --from=frontend-build /out /app/static/dist

ENV HIVEMIND_BLANK_SLATE=1 DIRECTOR_DB_PATH=/data/director.db
EXPOSE 8000
CMD ["/app/run.sh"]
""",
        encoding="utf-8",
    )

    (hm_dir / "requirements.txt").write_text(
        """fastapi>=0.115.0
uvicorn[standard]>=0.32.0
httpx>=0.27.0
psutil>=6.0.0
pydantic>=2.9.0
python-multipart>=0.0.12
cryptography>=44.0.0
PyYAML>=6.0.2
piper-tts>=1.3.0,<2.0.0
""",
        encoding="utf-8",
    )


def _sync_git_repo(out_dir: Path) -> dict[str, Any]:
    git_dir = out_dir / ".git"
    if not git_dir.exists():
        subprocess.run(["git", "init", "-b", "main"], cwd=out_dir, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run(["git", "add", "-A"], cwd=out_dir, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    diff = subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=out_dir)
    committed = False
    if diff.returncode != 0:
        env = dict(os.environ)
        env.update({
            "GIT_AUTHOR_NAME": "Hivemind Zero",
            "GIT_AUTHOR_EMAIL": "opensource@hivemind.local",
            "GIT_COMMITTER_NAME": "Hivemind Zero",
            "GIT_COMMITTER_EMAIL": "opensource@hivemind.local",
        })
        subprocess.run(
            ["git", "commit", "-m", "chore: export sanitized Hivemind Zero snapshot"],
            cwd=out_dir,
            env=env,
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        committed = True
    head = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=out_dir,
        capture_output=True,
        text=True,
    )
    commit_sha = head.stdout.strip() if head.returncode == 0 else ""
    return {"git_branch": "main", "commit": commit_sha, "new_commit": committed}


def export_blank_slate(
    *,
    director_src: Path = DIRECTOR_DIR,
    android_src: Path = DEFAULT_ANDROID_SRC,
    out_dir: Path = DEFAULT_EXPORT_DIR,
    store: HomeConfigStore | None = None,
    init_git: bool = True,
) -> dict[str, Any]:
    """Export an anonymized, open-source Hivemind Zero repo and verify zero leaks."""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Clear existing non-.git entries so removed files never linger in the export.
    for entry in list(out_dir.iterdir()):
        if entry.name == ".git":
            continue
        if entry.is_dir():
            shutil.rmtree(entry)
        else:
            entry.unlink()

    dir_files = _copy_clean_tree(Path(director_src), out_dir / "hivemind", skip_tests=True)
    docs_src = Path(director_src) / "docs"
    docs_files = _copy_clean_tree(docs_src, out_dir / "docs", skip_tests=False) if docs_src.is_dir() else 0
    android_files = _copy_clean_tree(Path(android_src), out_dir / "android", skip_tests=False)
    _write_open_source_scaffold(out_dir)

    scan = scan_export_cleanliness(out_dir)
    git_info: dict[str, Any] = {"git_branch": "main", "commit": "", "new_commit": False}
    if scan["ok"] and init_git:
        git_info = _sync_git_repo(out_dir)

    result = {
        "ok": scan["ok"],
        "out_dir": str(out_dir),
        "director_files": dir_files,
        "docs_files": docs_files,
        "android_files": android_files,
        "scan": scan,
        "git": git_info,
        "exported_at": _now_iso(),
    }
    if store is not None:
        store.set_setting("blank_slate_last_export", json.dumps(result))
    return result


def get_blank_slate_status(
    store: HomeConfigStore,
    out_dir: Path = DEFAULT_EXPORT_DIR,
) -> dict[str, Any]:
    last_raw = store.get_setting("blank_slate_last_export", "")
    last_export: dict[str, Any] | None = None
    if last_raw:
        try:
            parsed = json.loads(last_raw)
            if isinstance(parsed, dict):
                last_export = parsed
        except Exception:
            last_export = None

    exists = Path(out_dir).exists()
    live_commit = ""
    if exists and (Path(out_dir) / ".git").exists():
        head = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=out_dir, capture_output=True, text=True)
        if head.returncode == 0:
            live_commit = head.stdout.strip()

    return {
        "out_dir": str(out_dir),
        "exists": exists,
        "commit": live_commit,
        "last_export": last_export,
    }

