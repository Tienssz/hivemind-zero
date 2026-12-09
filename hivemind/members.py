"""Household member profiles and personal/shared smart-home integrations."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import ipaddress
import json
import re
import socket
import sqlite3
import time
from typing import Any, Callable
from urllib.parse import urlparse
import xml.etree.ElementTree as ET
from zoneinfo import ZoneInfo

import httpx

AMS_TZ = ZoneInfo("Europe/Amsterdam")

PROVIDER_CATALOG: list[dict[str, Any]] = [
    {
        "id": "google",
        "name": "Google Account & Calendar",
        "tagline": "Private iCal feed & Google identity for upcoming family schedule cards.",
        "default_shared": True,
        "fields": [
            {"key": "email", "label": "Google Email", "placeholder": "you@gmail.com", "type": "email"},
            {"key": "calendar_name", "label": "Calendar Label", "placeholder": "Personal / Family", "type": "text"},
        ],
        "secret_field": {
            "key": "ical_url",
            "label": "Secret iCal Address (HTTPS)",
            "placeholder": "https://calendar.google.com/calendar/ical/.../basic.ics",
            "help": "In Google Calendar → Settings → Integrate calendar → copy 'Secret address in iCal format'.",
        },
        "help": "Stored encrypted in Director secrets. Only upcoming event titles/times are shown when Shared is enabled.",
    },
    {
        "id": "steam",
        "name": "Steam Gaming",
        "tagline": "Show what you're playing & online status on the Home pulse.",
        "default_shared": True,
        "fields": [
            {"key": "steam_id", "label": "SteamID64 or Custom URL ID", "placeholder": "76561198... or custom_name", "type": "text"},
        ],
        "secret_field": {
            "key": "api_key",
            "label": "Steam Web API Key (optional)",
            "placeholder": "Leave blank to use public Steam XML profile",
            "help": "Public profiles work without a key; add a Web API key if your profile uses friends-only API access.",
        },
        "help": "Great for showing 'Now Playing' in the household card or Automations context.",
    },
    {
        "id": "withings",
        "name": "Withings Body & Sleep",
        "tagline": "Connect your Health tab profile and Home Assistant Withings sensors.",
        "default_shared": False,
        "fields": [
            {"key": "health_profile", "label": "Health Profile Slug", "placeholder": "owner or partner", "type": "text"},
        ],
        "secret_field": None,
        "help": "Links this household member to their Health dashboard data and scale sync.",
    },
    {
        "id": "spotify",
        "name": "Spotify Now Playing",
        "tagline": "Share current track or listening status via Home Assistant media player.",
        "default_shared": True,
        "fields": [
            {"key": "ha_entity", "label": "HA Media Player Entity", "placeholder": "media_player.spotify_owner", "type": "text"},
            {"key": "display_handle", "label": "Spotify Display Name", "placeholder": "Owner", "type": "text"},
        ],
        "secret_field": None,
        "help": "Reads track title & artist directly from Home Assistant when connected.",
    },
    {
        "id": "ha_tracker",
        "name": "Phone & Presence",
        "tagline": "Home / Away status for smart arrivals, departures, and room badges.",
        "default_shared": True,
        "fields": [
            {"key": "entity_id", "label": "HA Person or Tracker", "placeholder": "person.owner", "type": "text"},
        ],
        "secret_field": None,
        "help": "Backs Home/Away status and Automations Arrival / Departure triggers.",
    },
    {
        "id": "cinemind",
        "name": "CineMind Taste Profile",
        "tagline": "Personal movie & TV watchlist picks on the Tonight strip.",
        "default_shared": True,
        "fields": [
            {"key": "profile_name", "label": "CineMind Profile", "placeholder": "Owner or Partner", "type": "text"},
        ],
        "secret_field": None,
        "help": "Lets CineMind blend individual watchlists for mutual movie night recommendations.",
    },
]

PROVIDERS_BY_ID: dict[str, dict[str, Any]] = {p["id"]: p for p in PROVIDER_CATALOG}
MEMBER_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
ACCENT_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")
STEAM_ID_RE = re.compile(r"^[A-Za-z0-9_-]{2,64}$")

_LIVE_CACHE: dict[str, tuple[float, Any]] = {}
_CACHE_TTL_SECONDS = 300.0


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "_", name.strip().lower()).strip("_")
    return (slug[:28] or "member").strip("_")


def secret_key_for(member_id: str, provider: str) -> str:
    clean_m = re.sub(r"[^A-Z0-9]+", "_", member_id.upper()).strip("_") or "MEMBER"
    clean_p = re.sub(r"[^A-Z0-9]+", "_", provider.upper()).strip("_") or "PROVIDER"
    return f"MEMBER_{clean_m}_{clean_p}_SECRET"


def _is_disallowed_ip(addr: ipaddress._BaseAddress) -> bool:
    return (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    )


def validate_public_https_url(url: str, *, resolve_dns: bool = False) -> str:
    raw = url.strip()
    if not raw or len(raw) > 1024 or any(c.isspace() for c in raw):
        raise ValueError("Provide a valid single-line HTTPS URL.")
    parsed = urlparse(raw)
    if parsed.scheme.lower() != "https" or not parsed.netloc or not parsed.hostname:
        raise ValueError("Secret URL must use https:// with a valid hostname.")
    host = parsed.hostname.strip().lower().rstrip(".")
    if host in {"localhost", "localhost.localdomain"} or host.endswith((".local", ".internal", ".arpa", ".lan", ".home")):
        raise ValueError("Private or local network hostnames are not permitted.")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None and _is_disallowed_ip(ip):
        raise ValueError("Private or loopback IP addresses are not permitted.")
    if resolve_dns and ip is None:
        try:
            infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise ValueError(f"Could not resolve hostname '{host}'.") from exc
        for info in infos:
            try:
                resolved_ip = ipaddress.ip_address(info[4][0])
            except ValueError:
                continue
            if _is_disallowed_ip(resolved_ip):
                raise ValueError("Hostname resolves to a private or loopback IP address.")
    return raw


def _unfold_ics(text: str) -> list[str]:
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    out: list[str] = []
    for line in lines:
        if line.startswith((" ", "\t")) and out:
            out[-1] += line[1:]
        else:
            out.append(line)
    return out


def _unescape_ics(val: str) -> str:
    return val.replace("\\n", " ").replace("\\N", " ").replace("\\,", ",").replace("\\;", ";").replace("\\\\", "\\").strip()


def _parse_ics_dt(raw_key: str, raw_val: str) -> tuple[datetime | None, bool]:
    val = raw_val.strip()
    tz = AMS_TZ
    for part in raw_key.split(";")[1:]:
        if part.upper().startswith("TZID="):
            tz_name = part.split("=", 1)[1].strip()
            try:
                tz = ZoneInfo(tz_name)
            except Exception:
                tz = AMS_TZ
    if re.fullmatch(r"\d{8}", val):
        dt = datetime.strptime(val, "%Y%m%d").replace(tzinfo=tz)
        return dt, True
    if re.fullmatch(r"\d{8}T\d{6}Z", val):
        dt = datetime.strptime(val, "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
        return dt, False
    if re.fullmatch(r"\d{8}T\d{6}", val):
        dt = datetime.strptime(val, "%Y%m%dT%H%M%S").replace(tzinfo=tz)
        return dt, False
    return None, False


def parse_ics_events(ics_text: str, now: datetime | None = None, days: int = 7, limit: int = 12) -> list[dict[str, Any]]:
    """Parse upcoming VEVENT entries from an RFC 5545 iCalendar string."""
    ref = now or datetime.now(timezone.utc)
    if ref.tzinfo is None:
        ref = ref.replace(tzinfo=timezone.utc)
    horizon = ref + timedelta(days=days)
    cutoff_past = ref - timedelta(hours=2)

    events: list[dict[str, Any]] = []
    cur: dict[str, str] | None = None
    for line in _unfold_ics(ics_text):
        upper = line.upper()
        if upper == "BEGIN:VEVENT":
            cur = {}
            continue
        if upper == "END:VEVENT":
            if cur is not None:
                dt_start_key = next((k for k in cur if k == "DTSTART" or k.startswith("DTSTART;")), None)
                dt_end_key = next((k for k in cur if k == "DTEND" or k.startswith("DTEND;")), None)
                if dt_start_key:
                    start_dt, all_day = _parse_ics_dt(dt_start_key, cur[dt_start_key])
                    end_dt = _parse_ics_dt(dt_end_key, cur[dt_end_key])[0] if dt_end_key else None
                    if start_dt is not None:
                        compare_end = end_dt or (start_dt + timedelta(days=1) if all_day else start_dt)
                        if compare_end >= cutoff_past and start_dt <= horizon:
                            summary = _unescape_ics(cur.get("SUMMARY", "")) or "Untitled event"
                            location = _unescape_ics(cur.get("LOCATION", ""))
                            events.append({
                                "summary": summary[:120],
                                "start": start_dt.astimezone(timezone.utc).isoformat(timespec="minutes"),
                                "end": end_dt.astimezone(timezone.utc).isoformat(timespec="minutes") if end_dt else None,
                                "location": location[:120],
                                "all_day": all_day,
                                "_sort": start_dt.timestamp(),
                            })
            cur = None
            continue
        if cur is not None and ":" in line:
            k, v = line.split(":", 1)
            cur[k.strip().upper()] = v
    events.sort(key=lambda e: e["_sort"])
    return [{k: v for k, v in ev.items() if k != "_sort"} for ev in events[:limit]]


def parse_steam_xml(xml_text: str) -> dict[str, Any]:
    """Parse public Steam community XML profile safely."""
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as exc:
        raise ValueError("Steam returned unreadable profile XML.") from exc
    err = root.findtext("error")
    if err:
        raise ValueError(err.strip()[:160])
    persona = (root.findtext("steamID") or "").strip()
    online_state = (root.findtext("onlineState") or "offline").strip().lower()
    state_msg = (root.findtext("stateMessage") or "").strip()
    game_el = root.find("inGameInfo/gameName")
    playing_game = (game_el.text or "").strip() if game_el is not None and game_el.text else None
    if not playing_game and online_state == "in-game" and state_msg:
        clean_msg = re.sub(r"<[^>]+>", " ", state_msg).strip()
        if clean_msg.lower().startswith("in-game"):
            playing_game = clean_msg[7:].strip(" :-") or "In-Game"
    avatar = (root.findtext("avatarIcon") or "").strip() or None
    return {
        "persona_name": persona or None,
        "online_state": online_state,
        "playing_game": playing_game,
        "state_message": re.sub(r"<[^>]+>", " ", state_msg).strip()[:120],
        "avatar_url": avatar,
    }


class MembersStore:
    """SQLite-backed household member profiles and integration references (never raw secrets)."""

    def __init__(
        self,
        db_path: str | Any,
        secret_getter: Callable[[str], str] | None = None,
        secret_setter: Callable[[str, str], None] | None = None,
        secret_deleter: Callable[[str], None] | None = None,
    ) -> None:
        self.db_path = str(db_path)
        self._get_secret = secret_getter or (lambda _k: "")
        self._set_secret = secret_setter or (lambda _k, _v: None)
        self._del_secret = secret_deleter or (lambda _k: None)

    @contextmanager
    def _connect(self):
        conn = sqlite3.connect(self.db_path, timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def init_tables(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS household_members (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'Member',
                    accent TEXT NOT NULL DEFAULT '#38BDF8',
                    ha_person TEXT NOT NULL DEFAULT '',
                    cinemind_profile TEXT NOT NULL DEFAULT '',
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS member_integrations (
                    member_id TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    shared INTEGER NOT NULL DEFAULT 0,
                    config_json TEXT NOT NULL DEFAULT '{}',
                    has_secret INTEGER NOT NULL DEFAULT 0,
                    last_status TEXT NOT NULL DEFAULT '',
                    last_checked TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (member_id, provider),
                    FOREIGN KEY (member_id) REFERENCES household_members(id) ON DELETE CASCADE
                );
                """
            )
            seeded = conn.execute("SELECT value FROM settings WHERE key='members_seeded'").fetchone()
            if seeded is None:
                now = _now_iso()
                conn.execute(
                    "INSERT OR IGNORE INTO household_members(id, name, role, accent, ha_person, cinemind_profile, sort_order, created_at) "
                    "VALUES ('owner', 'Owner', 'Owner', '#38BDF8', 'person.owner', 'Owner', 0, ?)",
                    (now,),
                )
                conn.execute(
                    "INSERT OR IGNORE INTO household_members(id, name, role, accent, ha_person, cinemind_profile, sort_order, created_at) "
                    "VALUES ('partner', 'Partner', 'Member', '#F472B6', '', 'Partner', 1, ?)",
                    (now,),
                )
                conn.execute("INSERT OR REPLACE INTO settings(key, value) VALUES ('members_seeded', '1')")

    def _hydrate_member(self, conn: sqlite3.Connection, row: sqlite3.Row) -> dict[str, Any]:
        mid = row["id"]
        rows = conn.execute(
            "SELECT * FROM member_integrations WHERE member_id=? ORDER BY provider", (mid,)
        ).fetchall()
        integrations: dict[str, dict[str, Any]] = {}
        for r in rows:
            try:
                cfg = json.loads(r["config_json"] or "{}")
            except ValueError:
                cfg = {}
            integrations[r["provider"]] = {
                "provider": r["provider"],
                "enabled": bool(r["enabled"]),
                "shared": bool(r["shared"]),
                "config": cfg if isinstance(cfg, dict) else {},
                "has_secret": bool(r["has_secret"]),
                "last_status": r["last_status"] or "",
                "last_checked": r["last_checked"] or "",
                "updated_at": r["updated_at"] or "",
            }
        return {
            "id": mid,
            "name": row["name"],
            "role": row["role"],
            "accent": row["accent"],
            "ha_person": row["ha_person"],
            "cinemind_profile": row["cinemind_profile"],
            "sort_order": row["sort_order"],
            "created_at": row["created_at"],
            "integrations": integrations,
        }

    def list_members(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM household_members ORDER BY sort_order ASC, created_at ASC, id ASC"
            ).fetchall()
            return [self._hydrate_member(conn, r) for r in rows]

    def get_member(self, member_id: str) -> dict[str, Any]:
        if not MEMBER_ID_RE.fullmatch(member_id):
            raise KeyError("Member not found.")
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM household_members WHERE id=?", (member_id,)).fetchone()
            if row is None:
                raise KeyError("Member not found.")
            return self._hydrate_member(conn, row)

    def create_member(
        self,
        *,
        name: str,
        role: str = "Member",
        accent: str = "#38BDF8",
        ha_person: str = "",
        cinemind_profile: str = "",
    ) -> dict[str, Any]:
        clean_name = name.strip()
        if not clean_name or len(clean_name) > 40 or not clean_name.isprintable():
            raise ValueError("Member name must be 1–40 printable characters.")
        clean_role = (role.strip() or "Member")[:24]
        clean_accent = accent.strip() if ACCENT_RE.fullmatch(accent.strip()) else "#38BDF8"
        clean_ha = ha_person.strip()[:120]
        if clean_ha and not re.fullmatch(r"(?:person|device_tracker)\.[a-z0-9_]{1,100}", clean_ha):
            raise ValueError("HA Person must be a person.* or device_tracker.* entity.")
        clean_cine = cinemind_profile.strip()[:40]

        base = _slugify(clean_name)
        with self._connect() as conn:
            count = conn.execute("SELECT COUNT(*) FROM household_members").fetchone()[0]
            if count >= 20:
                raise ValueError("Household member limit reached (20).")
            mid = base
            suffix = 2
            while conn.execute("SELECT 1 FROM household_members WHERE id=?", (mid,)).fetchone():
                mid = f"{base[:26]}_{suffix}"
                suffix += 1
            max_order = conn.execute("SELECT COALESCE(MAX(sort_order), -1) FROM household_members").fetchone()[0]
            conn.execute(
                "INSERT INTO household_members(id, name, role, accent, ha_person, cinemind_profile, sort_order, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (mid, clean_name, clean_role, clean_accent, clean_ha, clean_cine, int(max_order) + 1, _now_iso()),
            )
            row = conn.execute("SELECT * FROM household_members WHERE id=?", (mid,)).fetchone()
            return self._hydrate_member(conn, row)

    def update_member(self, member_id: str, patch: dict[str, Any]) -> dict[str, Any]:
        if not MEMBER_ID_RE.fullmatch(member_id):
            raise KeyError("Member not found.")
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM household_members WHERE id=?", (member_id,)).fetchone()
            if row is None:
                raise KeyError("Member not found.")
            name = row["name"]
            role = row["role"]
            accent = row["accent"]
            ha_person = row["ha_person"]
            cinemind_profile = row["cinemind_profile"]
            if "name" in patch and patch["name"] is not None:
                n = str(patch["name"]).strip()
                if not n or len(n) > 40 or not n.isprintable():
                    raise ValueError("Member name must be 1–40 printable characters.")
                name = n
            if "role" in patch and patch["role"] is not None:
                role = (str(patch["role"]).strip() or "Member")[:24]
            if "accent" in patch and patch["accent"] is not None:
                acc = str(patch["accent"]).strip()
                if not ACCENT_RE.fullmatch(acc):
                    raise ValueError("Invalid accent hex color.")
                accent = acc
            if "ha_person" in patch and patch["ha_person"] is not None:
                ha = str(patch["ha_person"]).strip()[:120]
                if ha and not re.fullmatch(r"(?:person|device_tracker)\.[a-z0-9_]{1,100}", ha):
                    raise ValueError("HA Person must be a person.* or device_tracker.* entity.")
                ha_person = ha
            if "cinemind_profile" in patch and patch["cinemind_profile"] is not None:
                cinemind_profile = str(patch["cinemind_profile"]).strip()[:40]
            conn.execute(
                "UPDATE household_members SET name=?, role=?, accent=?, ha_person=?, cinemind_profile=? WHERE id=?",
                (name, role, accent, ha_person, cinemind_profile, member_id),
            )
            updated = conn.execute("SELECT * FROM household_members WHERE id=?", (member_id,)).fetchone()
            return self._hydrate_member(conn, updated)

    def delete_member(self, member_id: str) -> dict[str, Any]:
        if not MEMBER_ID_RE.fullmatch(member_id):
            raise KeyError("Member not found.")
        with self._connect() as conn:
            row = conn.execute("SELECT id FROM household_members WHERE id=?", (member_id,)).fetchone()
            if row is None:
                raise KeyError("Member not found.")
            conn.execute("DELETE FROM household_members WHERE id=?", (member_id,))
        for prov in PROVIDERS_BY_ID:
            self._del_secret(secret_key_for(member_id, prov))
        _invalidate_cache_for(member_id)
        return {"ok": True, "deleted": member_id}

    def upsert_integration(
        self,
        member_id: str,
        provider: str,
        *,
        enabled: bool = True,
        shared: bool = False,
        config: dict[str, Any] | None = None,
        secret: str | None = None,
        clear_secret: bool = False,
    ) -> dict[str, Any]:
        if provider not in PROVIDERS_BY_ID:
            raise ValueError(f"Unsupported integration provider: {provider}")
        if not MEMBER_ID_RE.fullmatch(member_id):
            raise KeyError("Member not found.")
        spec = PROVIDERS_BY_ID[provider]
        allowed_keys = {f["key"] for f in spec["fields"]}
        clean_cfg: dict[str, str] = {}
        for k, v in (config or {}).items():
            if k not in allowed_keys:
                raise ValueError(f"Unexpected configuration field '{k}' for {provider}.")
            val = str(v or "").strip()
            if len(val) > 160:
                raise ValueError(f"Field '{k}' is too long.")
            if val:
                if provider == "steam" and k == "steam_id" and not STEAM_ID_RE.fullmatch(val):
                    raise ValueError("Steam ID must be a SteamID64 or alphanumeric custom URL slug.")
                if provider == "spotify" and k == "ha_entity" and not re.fullmatch(r"media_player\.[a-z0-9_]{1,100}", val):
                    raise ValueError("Spotify entity must look like media_player.spotify_name.")
                if provider == "ha_tracker" and k == "entity_id" and not re.fullmatch(r"(?:person|device_tracker)\.[a-z0-9_]{1,100}", val):
                    raise ValueError("Tracker must look like person.name or device_tracker.phone.")
                clean_cfg[k] = val

        skey = secret_key_for(member_id, provider)
        with self._connect() as conn:
            if conn.execute("SELECT 1 FROM household_members WHERE id=?", (member_id,)).fetchone() is None:
                raise KeyError("Member not found.")
            existing = conn.execute(
                "SELECT has_secret, last_status, last_checked FROM member_integrations WHERE member_id=? AND provider=?",
                (member_id, provider),
            ).fetchone()
            has_secret = bool(existing["has_secret"]) if existing else False
            last_status = existing["last_status"] if existing else ""
            last_checked = existing["last_checked"] if existing else ""

            if clear_secret:
                self._del_secret(skey)
                has_secret = False
            elif secret is not None and secret.strip():
                sec_val = secret.strip()
                if provider == "google":
                    sec_val = validate_public_https_url(sec_val, resolve_dns=False)
                self._set_secret(skey, sec_val)
                has_secret = True

            conn.execute(
                """
                INSERT INTO member_integrations(member_id, provider, enabled, shared, config_json, has_secret, last_status, last_checked, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(member_id, provider) DO UPDATE SET
                    enabled=excluded.enabled,
                    shared=excluded.shared,
                    config_json=excluded.config_json,
                    has_secret=excluded.has_secret,
                    updated_at=excluded.updated_at
                """,
                (member_id, provider, int(bool(enabled)), int(bool(shared)), json.dumps(clean_cfg), int(has_secret), last_status, last_checked, _now_iso()),
            )
        _invalidate_cache_for(member_id, provider)
        return self.get_member(member_id)

    def delete_integration(self, member_id: str, provider: str) -> dict[str, Any]:
        if provider not in PROVIDERS_BY_ID:
            raise ValueError("Unsupported integration provider.")
        if not MEMBER_ID_RE.fullmatch(member_id):
            raise KeyError("Member not found.")
        with self._connect() as conn:
            if conn.execute("SELECT 1 FROM household_members WHERE id=?", (member_id,)).fetchone() is None:
                raise KeyError("Member not found.")
            conn.execute("DELETE FROM member_integrations WHERE member_id=? AND provider=?", (member_id, provider))
        self._del_secret(secret_key_for(member_id, provider))
        _invalidate_cache_for(member_id, provider)
        return self.get_member(member_id)

    def set_integration_status(self, member_id: str, provider: str, status_text: str) -> None:
        with self._connect() as conn:
            conn.execute(
                "UPDATE member_integrations SET last_status=?, last_checked=? WHERE member_id=? AND provider=?",
                (status_text[:180], _now_iso(), member_id, provider),
            )

    def read_secret_value(self, member_id: str, provider: str) -> str:
        return self._get_secret(secret_key_for(member_id, provider)) or ""


def _invalidate_cache_for(member_id: str, provider: str | None = None) -> None:
    prefix = f"{member_id}:{provider or ''}"
    for key in [k for k in _LIVE_CACHE if k.startswith(prefix)]:
        _LIVE_CACHE.pop(key, None)


def _cached_get(key: str) -> Any | None:
    entry = _LIVE_CACHE.get(key)
    if entry and (time.monotonic() - entry[0]) < _CACHE_TTL_SECONDS:
        return entry[1]
    return None


def _cached_set(key: str, value: Any) -> Any:
    _LIVE_CACHE[key] = (time.monotonic(), value)
    return value


async def fetch_google_calendar_live(ical_url: str, *, cache_key: str | None = None) -> list[dict[str, Any]]:
    if cache_key:
        hit = _cached_get(cache_key)
        if hit is not None:
            return hit
    safe_url = validate_public_https_url(ical_url, resolve_dns=True)
    async with httpx.AsyncClient(timeout=8.0, follow_redirects=False) as client:
        resp = await client.get(safe_url, headers={"User-Agent": "HivemindDirector/1.0"})
        if resp.status_code >= 400:
            raise ValueError(f"Calendar feed returned HTTP {resp.status_code}.")
        events = parse_ics_events(resp.text[:1_500_000])
    if cache_key:
        _cached_set(cache_key, events)
    return events


async def fetch_steam_live(steam_id: str, api_key: str = "", *, cache_key: str | None = None) -> dict[str, Any]:
    clean_id = steam_id.strip()
    if not STEAM_ID_RE.fullmatch(clean_id):
        raise ValueError("Invalid Steam ID.")
    if cache_key:
        hit = _cached_get(cache_key)
        if hit is not None:
            return hit
    async with httpx.AsyncClient(timeout=8.0, follow_redirects=False) as client:
        if api_key.strip():
            sid64 = clean_id
            if not re.fullmatch(r"\d{17}", clean_id):
                r_res = await client.get(
                    "https://api.steampowered.com/ISteamUser/ResolveVanityURL/v1/",
                    params={"key": api_key.strip(), "vanityurl": clean_id},
                )
                r_res.raise_for_status()
                body = r_res.json().get("response") or {}
                if body.get("success") != 1 or not body.get("steamid"):
                    raise ValueError(f"Could not resolve Steam custom URL '{clean_id}'.")
                sid64 = str(body["steamid"])
            r_sum = await client.get(
                "https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/",
                params={"key": api_key.strip(), "steamids": sid64},
            )
            r_sum.raise_for_status()
            players = (r_sum.json().get("response") or {}).get("players") or []
            if not players:
                raise ValueError("Steam player not found.")
            p = players[0]
            pstate = int(p.get("personastate", 0) or 0)
            playing = p.get("gameextrainfo") or None
            state_str = "in-game" if playing else ("online" if pstate > 0 else "offline")
            info = {
                "persona_name": p.get("personaname"),
                "online_state": state_str,
                "playing_game": playing,
                "state_message": playing or ("Online" if pstate > 0 else "Offline"),
                "avatar_url": p.get("avatar"),
            }
        else:
            path = f"profiles/{clean_id}" if re.fullmatch(r"\d{17}", clean_id) else f"id/{clean_id}"
            r_xml = await client.get(
                f"https://steamcommunity.com/{path}/?xml=1",
                headers={"User-Agent": "HivemindDirector/1.0"},
            )
            if r_xml.status_code >= 400:
                raise ValueError(f"Steam profile returned HTTP {r_xml.status_code}.")
            info = parse_steam_xml(r_xml.text[:300_000])
    if cache_key:
        _cached_set(cache_key, info)
    return info


async def test_member_integration(
    store: MembersStore,
    member_id: str,
    provider: str,
    *,
    ha_states: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    member = store.get_member(member_id)
    integ = member["integrations"].get(provider)
    if not integ:
        raise ValueError(f"{provider} is not configured for {member['name']}.")
    cfg = integ.get("config") or {}
    by_id = {s.get("entity_id"): s for s in (ha_states or []) if isinstance(s, dict)}
    summary = "Configured"
    preview: Any = None

    if provider == "google":
        ical_url = store.read_secret_value(member_id, "google")
        if ical_url:
            events = await fetch_google_calendar_live(ical_url, cache_key=f"{member_id}:google")
            summary = f"Connected · {len(events)} upcoming event{'s' if len(events) != 1 else ''} (7d)"
            preview = events[:5]
        elif cfg.get("email"):
            summary = f"Linked email {cfg['email']} (add iCal URL for live events)"
        else:
            raise ValueError("Add a Google email or secret HTTPS iCal URL first.")
    elif provider == "steam":
        sid = cfg.get("steam_id", "")
        if not sid:
            raise ValueError("Enter a SteamID64 or custom URL slug first.")
        key = store.read_secret_value(member_id, "steam")
        info = await fetch_steam_live(sid, key, cache_key=f"{member_id}:steam")
        if info.get("playing_game"):
            summary = f"{info.get('persona_name') or sid} · Playing {info['playing_game']}"
        else:
            summary = f"{info.get('persona_name') or sid} · {str(info.get('online_state') or 'offline').capitalize()}"
        preview = info
    elif provider == "ha_tracker":
        eid = cfg.get("entity_id") or member.get("ha_person") or ""
        if not eid:
            raise ValueError("Specify an HA person.* or device_tracker.* entity.")
        row = by_id.get(eid)
        st = str(row.get("state") or "unknown") if row else "not found"
        summary = f"{eid} · {st}"
        preview = {"entity_id": eid, "state": st}
    elif provider == "spotify":
        eid = cfg.get("ha_entity", "")
        if eid and eid in by_id:
            row = by_id[eid]
            attrs = row.get("attributes") or {}
            st = str(row.get("state") or "idle")
            title = attrs.get("media_title") or ""
            artist = attrs.get("media_artist") or ""
            track = f"{artist} — {title}".strip(" —") if (artist or title) else st
            summary = f"Playing {track}" if st == "playing" and track else f"{eid} · {st}"
            preview = {"entity_id": eid, "state": st, "track": track}
        elif cfg.get("display_handle"):
            summary = f"Spotify profile: {cfg['display_handle']}"
        else:
            raise ValueError("Enter a Spotify Home Assistant media_player entity or display name.")
    elif provider == "withings":
        slug = (cfg.get("health_profile") or member["id"]).strip()
        summary = f"Linked to Health profile '{slug}'"
    elif provider == "cinemind":
        prof = (cfg.get("profile_name") or member.get("cinemind_profile") or member["name"]).strip()
        summary = f"Linked to CineMind profile '{prof}'"

    store.set_integration_status(member_id, provider, summary)
    return {"ok": True, "summary": summary, "preview": preview}


async def build_shared_feed(store: MembersStore, *, ha_states: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Assemble live status across ONLY enabled + shared member integrations."""
    members_list = store.list_members()
    by_id = {s.get("entity_id"): s for s in (ha_states or []) if isinstance(s, dict)}
    feed_members: list[dict[str, Any]] = []
    upcoming_events: list[dict[str, Any]] = []

    for m in members_list:
        mid = m["id"]
        integs = m.get("integrations") or {}
        presence_state: str | None = None
        steam_info: dict[str, Any] | None = None
        spotify_track: str | None = None
        shared_providers: list[str] = []

        # Presence
        ha_tr = integs.get("ha_tracker")
        if ha_tr and ha_tr["enabled"] and ha_tr["shared"]:
            shared_providers.append("ha_tracker")
            eid = (ha_tr.get("config") or {}).get("entity_id") or m.get("ha_person")
            if eid and eid in by_id:
                presence_state = str(by_id[eid].get("state") or "unknown")
        elif m.get("ha_person") and m["ha_person"] in by_id:
            # Default HA person badge state if linked on profile
            presence_state = str(by_id[m["ha_person"]].get("state") or "unknown")

        # Steam
        st_cfg = integs.get("steam")
        if st_cfg and st_cfg["enabled"] and st_cfg["shared"]:
            shared_providers.append("steam")
            sid = (st_cfg.get("config") or {}).get("steam_id", "")
            if sid:
                try:
                    steam_info = await fetch_steam_live(
                        sid, store.read_secret_value(mid, "steam"), cache_key=f"{mid}:steam"
                    )
                except Exception:
                    steam_info = None

        # Spotify
        sp_cfg = integs.get("spotify")
        if sp_cfg and sp_cfg["enabled"] and sp_cfg["shared"]:
            shared_providers.append("spotify")
            eid = (sp_cfg.get("config") or {}).get("ha_entity", "")
            if eid and eid in by_id and by_id[eid].get("state") == "playing":
                attrs = by_id[eid].get("attributes") or {}
                spotify_track = " — ".join(p for p in [attrs.get("media_artist"), attrs.get("media_title")] if p) or "Playing"

        # Google Calendar
        g_cfg = integs.get("google")
        if g_cfg and g_cfg["enabled"] and g_cfg["shared"]:
            shared_providers.append("google")
            ical = store.read_secret_value(mid, "google")
            if ical:
                try:
                    evs = await fetch_google_calendar_live(ical, cache_key=f"{mid}:google")
                    for ev in evs[:5]:
                        upcoming_events.append({
                            **ev,
                            "member_id": mid,
                            "member_name": m["name"],
                            "accent": m["accent"],
                        })
                except Exception:
                    pass

        for other_p in ("withings", "cinemind"):
            oc = integs.get(other_p)
            if oc and oc["enabled"] and oc["shared"]:
                shared_providers.append(other_p)

        feed_members.append({
            "id": mid,
            "name": m["name"],
            "role": m["role"],
            "accent": m["accent"],
            "presence": presence_state,
            "steam": steam_info,
            "spotify_track": spotify_track,
            "shared_providers": shared_providers,
            "cinemind_profile": m.get("cinemind_profile") or "",
        })

    upcoming_events.sort(key=lambda e: e.get("start") or "")
    return {"members": feed_members, "upcoming_events": upcoming_events[:10]}
