from __future__ import annotations

import asyncio
import json
import os
import re
import sqlite3
import time
from pathlib import Path
from typing import Any, Awaitable, Callable

import httpx

import climate
from upstream_io import ClientPool

CINEMIND_DB = Path(os.environ.get("CINEMIND_DB_PATH", "/srv/hivemind/data/cinemind/household.db"))
CINEMIND_URL = os.environ.get("CINEMIND_URL", "http://192.168.1.100:7314").rstrip("/")
_DEFAULT_HA_URL = (
    os.environ.get("HA_URL", "").strip()
    or ("http://supervisor/core" if os.environ.get("SUPERVISOR_TOKEN", "").strip() else "http://127.0.0.1:8123")
).rstrip("/")


def _ha_url() -> str:
    explicit = os.environ.get("HA_URL", "").strip()
    if explicit:
        return explicit.rstrip("/")
    if HA_URL != _DEFAULT_HA_URL:
        return HA_URL.rstrip("/")
    if os.environ.get("SUPERVISOR_TOKEN", "").strip():
        return "http://supervisor/core"
    return HA_URL.rstrip("/")


HA_URL = _DEFAULT_HA_URL
SAFE_HA_DOMAINS = {"scene", "light", "switch", "media_player", "script"}
SAFE_HA_SERVICES = {"turn_on", "turn_off", "toggle", "media_play_pause"}

_STAIR_DEFS: list[dict[str, Any]] = [
    {
        "id": "bg",
        "label": "Entrance",
        "floor": "bg",
        "entity_ids": ["light.hallway_entrance_1", "light.hallway_entrance_2"],
    },
    {
        "id": "1e",
        "label": "Stairs 2e",
        "floor": "1e",
        "entity_ids": ["light.hallway_second_floor_stairs_1", "light.hallway_second_floor_stairs_2"],
    },
    {
        "id": "2e",
        "label": "Stairs 3e",
        "floor": "2e",
        "entity_ids": ["light.hallway_third_floor_stairs_1", "light.hallway_third_floor_stairs_2"],
    },
]

_TG_POLLING_ACTIVE = False
_TG_BOT_USERNAME: str | None = None


_HTTP_POOL = ClientPool()
http_pool = _HTTP_POOL.lifespan


def _local_http(service: str, timeout: float):
    def factory():
        args = {"timeout": timeout, "trust_env": False}
        # Dependency-minimal offline tests supply a small HTTPX stand-in.
        if hasattr(httpx, "Limits"):
            args["limits"] = httpx.Limits(max_connections=8, max_keepalive_connections=4)
        return httpx.AsyncClient(**args)
    return _HTTP_POOL.client((service, timeout), factory)


def _open_cinemind_ro() -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{CINEMIND_DB}?mode=ro", uri=True, timeout=5.0)
    conn.row_factory = sqlite3.Row
    return conn


def _parse_title_meta(raw: str | None) -> tuple[str, str, str]:
    s = (raw or "").strip()
    if not s:
        return ("Unknown Title", "", "movie")
    if s.startswith("{"):
        try:
            obj = json.loads(s)
            if isinstance(obj, dict):
                title = str(obj.get("title") or obj.get("name") or "Unknown Title").strip()
                date_str = str(obj.get("date") or obj.get("release_date") or "").strip()
                year = date_str[:4] if len(date_str) >= 4 else ""
                mtype = str(obj.get("type") or "movie").strip()
                return (title, year, mtype)
        except Exception:
            pass
    return (s, "", "movie")


def _fetch_cinemind_three_picks_sync(profile: str = "together") -> list[dict[str, Any]]:
    try:
        r = httpx.get(f"{CINEMIND_URL}/api/three-picks", params={"p": profile}, timeout=1.5)
        if r.status_code == 200:
            picks = r.json().get("picks")
            if isinstance(picks, list):
                return [p for p in picks if isinstance(p, dict)]
    except Exception:
        pass
    return []


def get_cinemind_summary(profile_name: str | None = None) -> dict[str, Any]:
    if not CINEMIND_DB.exists():
        return {
            "available": False,
            "profiles": [],
            "continue_watching": [],
            "watchlist": [],
            "liked": [],
            "mutual_picks": [],
            "three_picks": [],
            "counts": {"entries": 0, "progress": 0, "votes": 0, "history": 0},
        }

    filter_prof = (profile_name or "").strip().lower()
    if filter_prof in {"", "all", "household"}:
        filter_prof = ""

    now_ms = int(time.time() * 1000)
    stale_cutoff_ms = now_ms - 14 * 86400 * 1000

    conn = _open_cinemind_ro()
    try:
        prof_rows = conn.execute("SELECT id, name FROM profiles ORDER BY name ASC").fetchall()
        profiles = [{"id": r["id"], "name": r["name"]} for r in prof_rows]
        prof_map = {r["id"]: r["name"] for r in prof_rows}

        where_prog = ""
        prog_params: list[Any] = []
        if filter_prof in {"owner", "partner"}:
            where_prog = "WHERE lower(p.profile) IN ('together', ?) OR lower(pr.name) IN ('together', ?)"
            prog_params = [filter_prof, filter_prof]
        elif filter_prof:
            where_prog = "WHERE lower(p.profile) = ? OR lower(pr.name) = ?"
            prog_params = [filter_prof, filter_prof]

        prog_rows = conn.execute(
            f"""
            SELECT p.profile, p.key, p.season, p.episode, p.position, p.duration, p.title, p.updated, pr.name AS profile_name
            FROM progress p
            LEFT JOIN profiles pr ON pr.id = p.profile
            {where_prog}
            ORDER BY p.updated DESC
            LIMIT 30
            """,
            prog_params,
        ).fetchall()

        continue_watching: list[dict[str, Any]] = []
        for r in prog_rows:
            updated_ms = int(r["updated"] or 0)
            if updated_ms < stale_cutoff_ms:
                continue
            dur = max(0, int(r["duration"] or 0))
            pos = max(0, int(r["position"] or 0))
            if pos < 5:
                continue
            if dur > 0 and (pos / dur) >= 0.95:
                continue
            title, year, mtype = _parse_title_meta(r["title"])
            pct = round(min(100.0, (pos / dur) * 100.0), 1) if dur > 0 else 0.0
            mins_left = max(0, round((dur - pos) / 60.0)) if dur > pos else 0
            continue_watching.append(
                {
                    "profile": r["profile_name"] or prof_map.get(r["profile"], r["profile"]),
                    "key": r["key"],
                    "title": title,
                    "year": year,
                    "media_type": mtype,
                    "season": r["season"],
                    "episode": r["episode"],
                    "pct_watched": pct,
                    "minutes_left": mins_left,
                }
            )
            if len(continue_watching) >= 8:
                break

        ent_rows = conn.execute(
            "SELECT e.profile, e.key, e.flags, e.title, pr.name AS profile_name "
            "FROM entries e LEFT JOIN profiles pr ON pr.id = e.profile "
            "ORDER BY e.updated DESC LIMIT 300"
        ).fetchall()
        watchlist: list[dict[str, Any]] = []
        liked: list[dict[str, Any]] = []
        partner_signals: dict[str, dict[str, dict[str, Any]]] = {}

        for r in ent_rows:
            pname = r["profile_name"] or prof_map.get(r["profile"], r["profile"])
            prof_id = str(r["profile"] or "").lower()
            try:
                flags = json.loads(r["flags"] or "{}")
            except Exception:
                flags = {}
            if not isinstance(flags, dict):
                flags = {}

            is_wl = bool(flags.get("watchlist"))
            is_liked = flags.get("reaction") == 1
            title, year, mtype = _parse_title_meta(r["title"])

            if prof_id in {"owner", "partner"} and (is_wl or is_liked):
                partner_signals.setdefault(r["key"], {})[prof_id] = {
                    "key": r["key"],
                    "title": title,
                    "year": year,
                    "media_type": mtype,
                }

            if filter_prof and prof_id != filter_prof and pname.lower() != filter_prof:
                continue

            if is_wl and len(watchlist) < 12:
                watchlist.append({"profile": pname, "title": title, "year": year, "media_type": mtype, "key": r["key"]})
            if is_liked and len(liked) < 12:
                liked.append({"profile": pname, "title": title, "year": year, "media_type": mtype, "key": r["key"]})

        vote_rows = conn.execute(
            """
            SELECT key, title, COUNT(DISTINCT lower(profile)) AS cnt
            FROM votes
            WHERE lower(profile) IN ('owner', 'partner')
              AND lower(choice) IN ('like', 'shortlist')
              AND key NOT IN (
                  SELECT key FROM votes
                  WHERE lower(profile) IN ('owner', 'partner') AND lower(choice) = 'pass'
              )
            GROUP BY key
            HAVING cnt >= 2
            LIMIT 12
            """
        ).fetchall()

        mutual_picks: list[dict[str, Any]] = []
        seen_mutual: set[str] = set()
        for r in vote_rows:
            title, year, mtype = _parse_title_meta(r["title"])
            seen_mutual.add(r["key"])
            mutual_picks.append({"key": r["key"], "title": title, "year": year, "media_type": mtype, "votes": r["cnt"], "source": "votes"})

        # Fallback 1: shared watchlist/liked titles across Owner & Partner
        for key, by_p in partner_signals.items():
            if len(mutual_picks) >= 12:
                break
            if key in seen_mutual:
                continue
            if "owner" in by_p and "partner" in by_p:
                item = dict(by_p["owner"])
                item["votes"] = 2
                item["source"] = "shared_entries"
                seen_mutual.add(key)
                mutual_picks.append(item)

        # Fallback 2 / Live Picks: CineMind /api/three-picks?p=together
        raw_three = _fetch_cinemind_three_picks_sync("together")
        three_picks: list[dict[str, Any]] = []
        for p in raw_three:
            ptype = str(p.get("type") or "movie")
            pid = p.get("id")
            pkey = f"{ptype}-{pid}" if pid is not None else str(p.get("key") or "")
            date_str = str(p.get("date") or p.get("release_date") or "")
            year = date_str[:4] if len(date_str) >= 4 else ""
            entry = {
                "key": pkey,
                "title": str(p.get("title") or p.get("name") or "Unknown Title"),
                "year": year,
                "media_type": ptype,
                "rating": p.get("rating"),
            }
            three_picks.append(entry)
            if pkey and pkey not in seen_mutual and len(mutual_picks) < 12:
                seen_mutual.add(pkey)
                mutual_picks.append({**entry, "votes": 2, "source": "three_picks"})

        c_ent = conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0]
        c_prog = conn.execute("SELECT COUNT(*) FROM progress").fetchone()[0]
        c_votes = conn.execute("SELECT COUNT(*) FROM votes").fetchone()[0]
        c_hist = conn.execute("SELECT COUNT(*) FROM history").fetchone()[0]

        return {
            "available": True,
            "profiles": profiles,
            "continue_watching": continue_watching,
            "watchlist": watchlist,
            "liked": liked,
            "mutual_picks": mutual_picks,
            "three_picks": three_picks,
            "counts": {"entries": c_ent, "progress": c_prog, "votes": c_votes, "history": c_hist},
        }
    finally:
        conn.close()


async def search_cinemind(query: str, profile: str = "together") -> list[dict[str, Any]]:
    q = (query or "").strip()
    if not q:
        return []
    async with _local_http("cinemind", 8.0) as client:
        r = await client.get(f"{CINEMIND_URL}/api/search", params={"q": q[:150], "p": profile})
        if r.status_code >= 400:
            raise RuntimeError(f"CineMind search HTTP {r.status_code}")
        data = r.json()
        return data if isinstance(data, list) else []


async def set_cinemind_watchlist(key: str, watchlist: bool, profile: str = "together") -> dict[str, Any]:
    k = (key or "").strip()
    if not k:
        raise ValueError("CineMind key is required")
    async with _local_http("cinemind", 10.0) as client:
        r = await client.post(
            f"{CINEMIND_URL}/api/entry",
            params={"p": profile},
            headers={"X-CineMind": "1"},
            json={"key": k, "flags": {"watchlist": bool(watchlist)}},
        )
        if r.status_code >= 400:
            raise RuntimeError(f"CineMind entry HTTP {r.status_code}")
        res = r.json()
        return {"ok": True, "key": k, "watchlist": bool(watchlist), "profile": profile, "result": res}


async def vote_cinemind_night(key: str, choice: str, profile: str = "owner") -> dict[str, Any]:
    k = (key or "").strip()
    prof = (profile or "owner").strip().lower()
    ch = (choice or "").strip().lower()
    if prof not in {"owner", "partner"}:
        raise ValueError("Movie Night vote profile must be 'owner' or 'partner'")
    if ch not in {"like", "pass", "shortlist", "clear"}:
        raise ValueError("Movie Night vote choice must be one of like, pass, shortlist, clear")
    if not k:
        raise ValueError("CineMind key is required")
    async with _local_http("cinemind", 10.0) as client:
        r = await client.post(
            f"{CINEMIND_URL}/api/night/vote",
            params={"p": prof},
            headers={"X-CineMind": "1"},
            json={"key": k, "choice": ch},
        )
        if r.status_code >= 400:
            raise RuntimeError(f"CineMind vote HTTP {r.status_code}")
        return {"ok": True, "key": k, "choice": ch, "profile": prof, "result": r.json()}


async def get_cinemind_three_picks(profile: str = "together") -> list[dict[str, Any]]:
    try:
        async with _local_http("cinemind", 2.5) as client:
            r = await client.get(f"{CINEMIND_URL}/api/three-picks", params={"p": profile})
            if r.status_code == 200:
                picks = r.json().get("picks")
                if isinstance(picks, list):
                    return [p for p in picks if isinstance(p, dict)]
    except Exception:
        pass
    return []


def format_cinemind_context(profile_name: str | None = None) -> str:
    data = get_cinemind_summary(profile_name=profile_name)
    if not data.get("available"):
        return "CineMind database unavailable."
    lines = [
        f"Profiles: {', '.join(p['name'] for p in data['profiles']) or 'none'} "
        f"(watchlist items: {data['counts']['entries']}, progress: {data['counts']['progress']}, votes: {data['counts']['votes']})"
    ]
    if data["continue_watching"]:
        cw_parts = []
        for item in data["continue_watching"][:6]:
            ep = f" S{item['season']}E{item['episode']}" if item.get("season") is not None else ""
            yr = f" ({item['year']})" if item.get("year") else ""
            cw_parts.append(f"{item['title']}{yr}{ep} [{item['profile']}, {item['pct_watched']}%, {item['minutes_left']}m left]")
        lines.append("Continue Watching: " + "; ".join(cw_parts))
    else:
        lines.append("Continue Watching: (empty)")
    if data["watchlist"]:
        lines.append("Watchlist: " + "; ".join(f"{w['title']} ({w['profile']})" for w in data["watchlist"][:6]))
    if data.get("liked"):
        lines.append("Liked: " + "; ".join(f"{w['title']} ({w['profile']})" for w in data["liked"][:6]))
    if data["mutual_picks"]:
        lines.append("Mutual Picks: " + "; ".join(m["title"] for m in data["mutual_picks"][:6]))
    return "\n".join(lines)


def _ha_token() -> str:
    return (os.environ.get("HA_TOKEN", "") or os.environ.get("SUPERVISOR_TOKEN", "")).strip()


async def _fetch_all_ha_states(timeout: float = 5.0) -> list[dict[str, Any]]:
    tok = _ha_token()
    if not tok:
        raise RuntimeError("Home Assistant token not configured")
    async with _local_http("ha", timeout) as client:
        r = await client.get(f"{_ha_url()}/api/states", headers={"Authorization": f"Bearer {tok}"})
        if r.status_code != 200:
            raise RuntimeError(f"Home Assistant HTTP {r.status_code}")
        data = r.json()
        return data if isinstance(data, list) else []


async def automation_presence(entities: set[str]) -> dict[str, str]:
    """Only locally configured trigger entities are queried; never forward raw attributes."""
    import math
    token = _ha_token()
    if not token or not entities:
        return {}
    if any(not re.fullmatch(r"(?:device_tracker|person|sun|binary_sensor|sensor)\.[a-z0-9_]{1,120}", eid) for eid in entities):
        return {}
    headers = {"Authorization": f"Bearer {token}"}
    limit = asyncio.Semaphore(6)
    async with _local_http("ha", 5.0) as client:
        async def sample(eid):
            async with limit:
                try:
                    response = await asyncio.wait_for(client.get(f"{_ha_url()}/api/states/{eid}", headers=headers), 2)
                    data = response.json() if response.status_code == 200 else None
                except (ValueError, httpx.HTTPError, TimeoutError):
                    return eid, None
                if not isinstance(data, dict) or data.get("entity_id") != eid:
                    return eid, None
                st = data.get("state")
                domain = eid.split(".", 1)[0]
                if domain in ("device_tracker", "person") and st in ("home", "not_home"):
                    return eid, st
                if domain == "sun" and st in ("above_horizon", "below_horizon"):
                    return eid, st
                if domain == "binary_sensor" and st in ("on", "off"):
                    return eid, st
                if domain == "sensor" and isinstance(st, (str, int, float)) and type(st) is not bool:
                    try:
                        n = float(st)
                    except (TypeError, ValueError):
                        return eid, None
                    if math.isfinite(n):
                        return eid, str(st)
                return eid, None
        values = await asyncio.gather(*(sample(eid) for eid in sorted(entities)))
    return {eid: state for eid, state in values if state is not None}


async def automation_sweep_preflight(plan) -> bool:
    """Check all explicit targets before any light command is sent."""
    token = _ha_token()
    if not token:
        return False
    headers = {"Authorization": f"Bearer {token}"}
    async with _local_http("ha", 5.0) as client:
        for _, floor in plan:
            async def capable(eid):
                reply = await client.get(f"{_ha_url()}/api/states/{eid}", headers=headers)
                if reply.status_code != 200:
                    return False
                state = reply.json()
                if not isinstance(state, dict) or state.get("entity_id") != eid or state.get("state") not in ("on","off"):
                    return False
                attrs = state.get("attributes")
                if not isinstance(attrs, dict) or "entity_id" in attrs:
                    return False
                flags = attrs.get("supported_features")
                return type(flags) is int and bool(flags & 8)  # Home Assistant LightEntityFeature.FLASH
            checks = await asyncio.gather(*(capable(eid) for eid in floor), return_exceptions=True)
            if not all(check is True for check in checks):
                return False
    return True


async def automation_sweep_pulse(floor: tuple[str, ...]) -> None:
    """One native short identify pulse per explicit target; never emulate or retry."""
    token = _ha_token()
    if not token or not 1 <= len(floor) <= 16 or any(
            not re.fullmatch(r"light\.[a-z0-9_]{1,120}", eid) for eid in floor):
        raise ValueError("Sweep target unavailable.")
    async with _local_http("ha", 6.0) as client:
        response = await client.post(f"{_ha_url()}/api/services/light/turn_on",
                                     headers={"Authorization": f"Bearer {token}"},
                                     json={"entity_id": list(floor), "flash": "short"})
        response.raise_for_status()


async def get_ha_states(domain: str | None = None, limit: int = 30) -> list[dict[str, Any]]:
    if not _ha_token():
        return []
    dom = (domain or "").strip().lower()
    raw = await _fetch_all_ha_states(timeout=5.0)
    out = []
    for st in raw:
        eid = st.get("entity_id", "")
        if dom and not eid.startswith(dom + "."):
            continue
        attrs = st.get("attributes") or {}
        out.append(
            {
                "entity_id": eid,
                "state": st.get("state"),
                "name": attrs.get("friendly_name") or eid,
                "last_changed": st.get("last_changed"),
            }
        )
        if len(out) >= limit:
            break
    return out


async def get_ha_status() -> dict[str, Any]:
    if not _ha_token():
        return {"configured": False, "reachable": False, "entity_count": 0, "sample_entities": [], "url": _ha_url()}
    try:
        states = await _fetch_all_ha_states(timeout=4.0)
        sample = [
            {"entity_id": s.get("entity_id"), "state": s.get("state"), "name": (s.get("attributes") or {}).get("friendly_name") or s.get("entity_id")}
            for s in states[:8]
        ]
        return {"configured": True, "reachable": True, "entity_count": len(states), "sample_entities": sample, "url": _ha_url()}
    except Exception as exc:
        return {"configured": True, "reachable": False, "entity_count": 0, "error": str(exc), "sample_entities": [], "url": _ha_url()}


async def call_ha_service(domain: str, service: str, entity_id: str) -> dict[str, Any]:
    tok = _ha_token()
    if not tok:
        raise RuntimeError("Home Assistant token not configured")
    dom = domain.strip().lower()
    svc = service.strip().lower()
    eid = entity_id.strip()
    if dom not in SAFE_HA_DOMAINS:
        raise ValueError(f"Domain '{dom}' not allowed (safe domains: {', '.join(sorted(SAFE_HA_DOMAINS))})")
    if svc not in SAFE_HA_SERVICES:
        raise ValueError(f"Service '{svc}' not allowed (safe services: {', '.join(sorted(SAFE_HA_SERVICES))})")
    if not eid.startswith(dom + "."):
        raise ValueError(f"entity_id '{eid}' must match domain '{dom}.'")
    async with _local_http("ha", 8.0) as client:
        r = await client.post(
            f"{_ha_url()}/api/services/{dom}/{svc}",
            headers={"Authorization": f"Bearer {tok}"},
            json={"entity_id": eid},
        )
        if r.status_code >= 400:
            raise RuntimeError(f"Home Assistant rejected the request (HTTP {r.status_code}).")
        return {"ok": True, "domain": dom, "service": svc, "entity_id": eid}


async def _climate_snapshot(client, headers, *, require_service_unit=False):
    """Read only HA states, and its installation unit when necessary."""
    response = await client.get(f"{_ha_url()}/api/states", headers=headers)
    response.raise_for_status()
    states = response.json()
    if not isinstance(states, list):
        raise climate.ClimateError("Home Assistant climate is unavailable.", 502)

    # Older HA releases do not include temperature_unit on climate state records.
    missing_units = any(
        isinstance(row, dict) and isinstance(row.get("entity_id"), str)
        and climate.ENTITY.fullmatch(row["entity_id"])
        and isinstance(row.get("attributes"), dict)
        and row["attributes"].get("temperature_unit") not in ("°C", "°F")
        and any(key in row["attributes"] for key in ("current_temperature", "temperature", "target_temp_low"))
        for row in states
    )
    unit = None
    if missing_units or require_service_unit:
        try:
            config = await client.get(f"{_ha_url()}/api/config", headers=headers)
            config.raise_for_status()
            units = config.json().get("unit_system", {})
            candidate = units.get("temperature")
            if candidate in ("°C", "°F"):
                unit = candidate
        except Exception:
            # Do not expose configuration payloads or guess a temperature unit.
            pass
    if require_service_unit and unit is None:
        raise climate.ClimateError("Home Assistant’s temperature unit could not be verified.", 502)
    try:
        room_map = json.loads(os.environ.get("DIRECTOR_CLIMATE_ROOMS", "{}"))
    except (ValueError, RecursionError):
        room_map = None
    return climate.project_devices(states, unit, room_map if isinstance(room_map, dict) else None), unit


async def get_climate() -> dict[str, Any]:
    token = _ha_token()
    if not token:
        return {"available": False, "items": []}
    try:
        async with _local_http("ha", 5.0) as client:
            items, _ = await _climate_snapshot(client, {"Authorization": f"Bearer {token}"})
        return {"available": True, "items": items}
    except Exception:
        return {"available": False, "items": []}


async def set_climate(payload: dict[str, Any]) -> dict[str, Any]:
    entity_id, key, _ = climate.validate_payload(payload)
    token = _ha_token()
    if not token:
        raise climate.ClimateError("Home Assistant climate is unavailable.", 503)
    headers = {"Authorization": f"Bearer {token}"}
    try:
        async with _local_http("ha", 5.0) as client:
            devices, service_unit = await _climate_snapshot(client, headers, require_service_unit=(key == "temperature"))
            device = next((item for item in devices if item["entity_id"] == entity_id), None)
            service, data = climate.plan_change(device, payload)
            if key == "temperature":
                data["temperature"] = climate.ha_temperature(data["temperature"], service_unit)
            result = await client.post(f"{_ha_url()}/api/services/climate/{service}", headers=headers, json=data)
            result.raise_for_status()
    except climate.ClimateError:
        raise
    except Exception:
        # A timeout can follow a real write; never retry implicitly.
        raise climate.ClimateError("Couldn’t verify the climate change. Check the current setting before retrying.", 502) from None
    return {"ok": True}


def _room_prefix_from_light(entity_id: str) -> str:
    slug = entity_id.split(".", 1)[1] if "." in entity_id else entity_id
    half = len(slug) // 2
    if len(slug) % 2 == 1 and slug[half] == "_" and slug[:half] == slug[half + 1:]:
        return slug[:half]
    return slug


def _calc_brightness_pct(state: str, bri_raw: Any) -> int:
    if state == "on" and isinstance(bri_raw, (int, float)):
        return max(1, round(float(bri_raw) / 255.0 * 100.0))
    return 0


def _summarize_hue_group(s: dict[str, Any], by_id: dict[str, dict[str, Any]], scenes_all: list[dict[str, Any]]) -> dict[str, Any]:
    eid = str(s.get("entity_id", ""))
    attrs = s.get("attributes") or {}
    name = str(attrs.get("friendly_name") or eid)
    st = str(s.get("state") or "off")
    bri_pct = _calc_brightness_pct(st, attrs.get("brightness"))
    rgb = attrs.get("rgb_color") if isinstance(attrs.get("rgb_color"), (list, tuple)) else None

    member_ids = attrs.get("entity_id") if isinstance(attrs.get("entity_id"), list) else []
    lights_total = len(member_ids)
    lights_unavailable = sum(
        1 for mid in member_ids
        if (by_id.get(mid) or {}).get("state") in (None, "unavailable", "unknown")
    )
    lights_list: list[dict[str, Any]] = []
    for mid in member_ids:
        m = by_id.get(mid)
        if not m:
            continue
        mattrs = m.get("attributes") or {}
        mst = str(m.get("state") or "off")
        mrgb = mattrs.get("rgb_color") if isinstance(mattrs.get("rgb_color"), (list, tuple)) else None
        lights_list.append({
            "entity_id": mid,
            "name": str(mattrs.get("friendly_name") or mid).strip(),
            "state": mst,
            "brightness_pct": _calc_brightness_pct(mst, mattrs.get("brightness")),
            "rgb": list(mrgb) if mrgb else None,
        })
    lights_list.sort(key=lambda x: x["name"].lower())

    prefix = _room_prefix_from_light(eid)
    name_low = name.strip().lower()
    hue_type = attrs.get("hue_type")
    bridge_names = attrs.get("hue_scenes")
    matching_group_count = 0
    for candidate in by_id.values():
        candidate_id = str(candidate.get("entity_id", ""))
        group = candidate.get("attributes") or {}
        if candidate_id.startswith("light.") and group.get("is_hue_group") is True:
            if str(group.get("friendly_name") or candidate_id).strip().lower() == name_low and (
                hue_type not in ("room", "zone") or group.get("hue_type") not in ("room", "zone")
                or group.get("hue_type") == hue_type
            ):
                matching_group_count += 1
    sc_list: list[dict[str, Any]] = []
    for sc in scenes_all:
        sc_id = str(sc.get("entity_id", ""))
        sc_attrs = sc.get("attributes") or {}
        if sc.get("state") == "unavailable":
            continue
        sc_group = sc_attrs.get("group_name")
        sc_type = sc_attrs.get("group_type")
        if sc_group is not None:
            if str(sc_group).strip().lower() != name_low:
                continue
            if hue_type in ("room", "zone") and sc_type in ("room", "zone") and hue_type != sc_type:
                continue
        elif not sc_id.startswith(f"scene.{prefix}_"):
            continue
        sc_name = str(sc_attrs.get("name") or sc_attrs.get("friendly_name") or sc_id)
        # A legacy slug prefix is useful for old quick buttons, but cannot prove room scope.
        # If HA exposes the bridge's own scene names, cross-check that list as well.
        room_verified = (
            sc_group is not None and attrs.get("is_hue_group") is True and matching_group_count == 1
            and (
                not isinstance(bridge_names, (list, tuple, set))
                or (sc_attrs.get("name") or sc_name) in bridge_names
            )
            and not (hue_type in ("room", "zone") and sc_type not in ("room", "zone"))
        )
        if sc_name.lower().startswith(name_low + " "):
            sc_name = sc_name[len(name) + 1:].strip()
        sc_list.append({"entity_id": sc_id, "name": sc_name, "room_verified": room_verified})
    sc_list.sort(key=lambda x: x["name"].lower())

    return {
        "entity_id": eid,
        "name": name,
        "state": st,
        "brightness_pct": bri_pct,
        "rgb": list(rgb) if rgb else None,
        "supported_color_modes": list(attrs.get("supported_color_modes") or []),
        "color_mode": attrs.get("color_mode"),
        "color_temp_kelvin": attrs.get("color_temp_kelvin"),
        "min_kelvin": attrs.get("min_color_temp_kelvin"),
        "max_kelvin": attrs.get("max_color_temp_kelvin"),
        "lights_total": lights_total,
        "lights_unavailable": lights_unavailable,
        "lights": lights_list,
        "scenes": sc_list,
    }


def _build_hue_summary_from_states(states: list[dict[str, Any]]) -> dict[str, Any]:
    by_id = {str(s.get("entity_id", "")): s for s in states}
    scenes_all = [s for s in states if str(s.get("entity_id", "")).startswith("scene.")]

    rooms: list[dict[str, Any]] = []
    for s in states:
        eid = str(s.get("entity_id", ""))
        if not eid.startswith("light.") or eid == "light.outside":
            continue
        attrs = s.get("attributes") or {}
        if attrs.get("is_hue_group") is not True:
            continue
        rooms.append(_summarize_hue_group(s, by_id, scenes_all))

    rooms.sort(key=lambda r: r["name"].lower())

    outside = None
    if "light.outside" in by_id:
        outside = _summarize_hue_group(by_id["light.outside"], by_id, scenes_all)

    stairs: list[dict[str, Any]] = []
    for st_def in _STAIR_DEFS:
        present = [eid for eid in st_def["entity_ids"] if eid in by_id]
        if not present:
            continue
        states_list = [str(by_id[eid].get("state") or "off") for eid in present]
        is_on = any(sv == "on" for sv in states_list)
        all_unavail = all(sv in ("unavailable", "unknown") for sv in states_list)
        st_state = "on" if is_on else ("unavailable" if all_unavail else "off")
        bri_vals = [
            _calc_brightness_pct("on", (by_id[eid].get("attributes") or {}).get("brightness"))
            for eid in present
            if by_id[eid].get("state") == "on" and isinstance((by_id[eid].get("attributes") or {}).get("brightness"), (int, float))
        ]
        bri_pct = round(sum(bri_vals) / len(bri_vals)) if bri_vals else (100 if is_on else 0)
        first_attrs = (by_id[present[0]].get("attributes") or {})
        stairs.append({
            "id": st_def["id"],
            "label": st_def["label"],
            "floor": st_def["floor"],
            "entity_ids": present,
            "state": st_state,
            "brightness_pct": bri_pct,
            "color_temp_kelvin": first_attrs.get("color_temp_kelvin"),
            "lights_total": len(present),
            "lights_unavailable": sum(1 for sv in states_list if sv in ("unavailable", "unknown")),
        })

    def _val(eid: str) -> str | None:
        rec = by_id.get(eid)
        return str(rec.get("state")) if rec and rec.get("state") not in ("unknown", "unavailable", None) else None

    temp_s = _val("sensor.backyard_guardian_temperature")
    lux_s = _val("sensor.backyard_guardian_illuminance")
    bat_s = _val("sensor.backyard_guardian_battery")
    mot_s = _val("binary_sensor.backyard_guardian_motion")

    guardian = {
        "temperature_c": round(float(temp_s), 1) if temp_s is not None else None,
        "illuminance_lx": round(float(lux_s)) if lux_s is not None else None,
        "motion": mot_s == "on" if mot_s is not None else None,
        "battery_pct": round(float(bat_s)) if bat_s is not None else None,
    }
    return {
        "available": True,
        "rooms": rooms,
        "outside": outside,
        "stairs": stairs,
        "guardian": guardian,
    }


async def get_hue_summary() -> dict[str, Any]:
    if not _ha_token():
        return {"available": False, "rooms": [], "outside": None, "stairs": [], "guardian": {}}
    try:
        states = await _fetch_all_ha_states(timeout=5.0)
    except Exception as exc:
        return {"available": False, "error": str(exc), "rooms": [], "outside": None, "stairs": [], "guardian": {}}
    return _build_hue_summary_from_states(states)


async def get_scene_studio_catalog() -> list[dict[str, Any]] | None:
    from scene_studio import inventory

    token = _ha_token()
    if not token:
        return None
    headers = {"Authorization": f"Bearer {token}", "Accept-Encoding": "identity"}
    try:
        # Keep bounded even when a backend supplies no Content-Length or drips chunks.
        async with asyncio.timeout(5), _local_http("ha", 4.0) as client:
            async with client.stream("GET", f"{_ha_url()}/api/states", headers=headers) as response:
                if response.status_code != 200 or response.headers.get("content-encoding", "").lower() not in ("", "identity"):
                    return None
                data = bytearray()
                async for chunk in response.aiter_raw():
                    if len(data) + len(chunk) > 8 * 1024 * 1024:
                        return None
                    data.extend(chunk)
                states = json.loads(data)
    except (RuntimeError, ValueError, RecursionError, TimeoutError, httpx.HTTPError):
        return None
    return inventory(states) if isinstance(states, list) else None


async def apply_scene_studio_light(step):
    # Caller must preflight the complete set of targets against fresh Hue room membership.
    hs = [step["hue"], step["saturation"]] if "hue" in step else None
    return await set_hue_light(step["id"], step["on"], step.get("brightness"),
                               color_temp_kelvin=step.get("kelvin"), hs_color=hs)


async def set_hue_light(
    entity_id: str | list[str],
    turn_on: bool,
    brightness_pct: int | None = None,
    rgb_color: list[int] | None = None,
    color_temp_kelvin: int | None = None,
    transition: float | None = None,
    *,
    hs_color: list[int] | None = None,
) -> dict[str, Any]:
    tok = _ha_token()
    if not tok:
        raise RuntimeError("Home Assistant token not configured")
    raw_list = [entity_id] if isinstance(entity_id, str) else list(entity_id)
    eids = [str(e).strip() for e in raw_list if str(e).strip()]
    if not eids:
        raise ValueError("entity_id cannot be empty")
    for eid in eids:
        if not eid.startswith("light."):
            raise ValueError("entity_id must start with 'light.'")

    svc = "turn_on" if turn_on else "turn_off"
    target_val: str | list[str] = eids[0] if len(eids) == 1 else eids
    body: dict[str, Any] = {"entity_id": target_val}
    if turn_on:
        if brightness_pct is not None:
            body["brightness_pct"] = max(1, min(100, int(brightness_pct)))
        if rgb_color is not None:
            if not isinstance(rgb_color, (list, tuple)) or len(rgb_color) != 3:
                raise ValueError("rgb_color must have 3 integer components")
            body["rgb_color"] = [max(0, min(255, int(c))) for c in rgb_color]
        if hs_color is not None:
            if (rgb_color is not None or color_temp_kelvin is not None
                    or not isinstance(hs_color, list) or len(hs_color) != 2
                    or any(type(v) is not int or not 0 <= v <= cap for v, cap in zip(hs_color, (360, 100)))):
                raise ValueError("Invalid Hue/saturation color.")
            body["hs_color"] = hs_color
        if color_temp_kelvin is not None:
            body["color_temp_kelvin"] = max(1500, min(9000, int(color_temp_kelvin)))
        if transition is not None:
            body["transition"] = max(0.0, float(transition))

    async with _local_http("ha", 8.0) as client:
        r = await client.post(
            f"{_ha_url()}/api/services/light/{svc}",
            headers={"Authorization": f"Bearer {tok}"},
            json=body,
        )
        if not 200 <= r.status_code < 300:
            raise RuntimeError(f"Home Assistant rejected the request (HTTP {r.status_code}).")
    return {
        "ok": True,
        "entity_id": target_val,
        "turn_on": turn_on,
        "brightness_pct": body.get("brightness_pct"),
        "rgb_color": body.get("rgb_color"),
        "color_temp_kelvin": body.get("color_temp_kelvin"),
        "transition": body.get("transition"),
    }


async def activate_hue_scene(entity_id: str) -> dict[str, Any]:
    tok = _ha_token()
    if not tok:
        raise RuntimeError("Home Assistant token not configured")
    eid = entity_id.strip()
    if not eid.startswith("scene."):
        raise ValueError("entity_id must start with 'scene.'")
    async with _local_http("ha", 8.0) as client:
        r = await client.post(
            f"{_ha_url()}/api/services/scene/turn_on",
            headers={"Authorization": f"Bearer {tok}"},
            json={"entity_id": eid},
        )
        if r.status_code >= 400:
            raise RuntimeError(f"Home Assistant rejected the request (HTTP {r.status_code}).")
    return {"ok": True, "entity_id": eid}


_AUTOMATION_ENTITY_RE = re.compile(r"^(?:light|scene|climate|person|device_tracker|sun|binary_sensor|sensor)\.[a-z0-9_]{1,120}$")
_AUTOMATION_ENTITY_CACHE: dict[str, Any] = {"ts": 0.0, "items": []}


async def get_automation_entities(force_refresh: bool = False, *, allow_stale: bool = True) -> list[dict[str, Any]]:
    """Return grouped, human-friendly live HA entities for Automations Studio."""
    now = time.monotonic()
    if not force_refresh and _AUTOMATION_ENTITY_CACHE["items"] and (now - _AUTOMATION_ENTITY_CACHE["ts"]) < 15.0:
        return list(_AUTOMATION_ENTITY_CACHE["items"])
    if not _ha_token():
        return []
    try:
        states = await _fetch_all_ha_states(timeout=4.0)
    except Exception:
        return list(_AUTOMATION_ENTITY_CACHE["items"]) if allow_stale else []

    hue = _build_hue_summary_from_states(states)
    by_id = {str(s.get("entity_id", "")): s for s in states if isinstance(s, dict)}
    items: list[dict[str, Any]] = []
    seen: set[str] = set()

    def _add_light_item(eid: str, name: str, group: str, st: str, bri: int | None, rgb: Any, extra_sub: str = ""):
        if eid in seen or not _AUTOMATION_ENTITY_RE.fullmatch(eid):
            return
        seen.add(eid)
        if st == "on":
            sub = f"On · {bri}%" if bri is not None and bri > 0 else "On"
        elif st == "off":
            sub = "Off"
        else:
            sub = "Unavailable"
        if extra_sub:
            sub = f"{sub} · {extra_sub}"
        items.append({
            "entity_id": eid,
            "name": name,
            "domain": "light",
            "group": group,
            "subtitle": sub,
            "state": st,
            "brightness": bri if st == "on" else 0,
            "rgb": list(rgb) if isinstance(rgb, (list, tuple)) and len(rgb) == 3 else None,
        })

    # 1. Hue Room groups first
    scene_room: dict[str, tuple[str, str]] = {}
    for room in hue.get("rooms") or []:
        eid = str(room.get("entity_id", ""))
        rname = str(room.get("name") or eid)
        total = room.get("lights_total") or 0
        extra = f"{total} light{'s' if total != 1 else ''}" if total else ""
        _add_light_item(eid, rname, "Rooms", str(room.get("state") or "off"), room.get("brightness_pct"), room.get("rgb"), extra)
        for sc in room.get("scenes") or []:
            scene_room[str(sc.get("entity_id", ""))] = (rname, str(sc.get("name") or sc.get("entity_id", "")))

    # 2. Outside zone
    outside = hue.get("outside")
    if isinstance(outside, dict):
        oeid = str(outside.get("entity_id", ""))
        _add_light_item(oeid, str(outside.get("name") or "Outside"), "Outside",
                        str(outside.get("state") or "off"), outside.get("brightness_pct"), outside.get("rgb"))
        for sc in outside.get("scenes") or []:
            scene_room[str(sc.get("entity_id", ""))] = (str(outside.get("name") or "Outside"), str(sc.get("name") or ""))

    # 3. Remaining individual lights
    indiv_lights: list[dict[str, Any]] = []
    for eid, s in by_id.items():
        if not eid.startswith("light.") or eid in seen or not _AUTOMATION_ENTITY_RE.fullmatch(eid):
            continue
        attrs = s.get("attributes") or {}
        st = str(s.get("state") or "off")
        bri = _calc_brightness_pct(st, attrs.get("brightness"))
        fname = climate._label(attrs.get("friendly_name")) or eid.split(".", 1)[1].replace("_", " ").capitalize()
        indiv_lights.append({
            "entity_id": eid,
            "name": fname,
            "domain": "light",
            "group": "Individual Lights",
            "subtitle": f"On · {bri}%" if st == "on" and bri else ("On" if st == "on" else ("Off" if st == "off" else "Unavailable")),
            "state": st,
            "brightness": bri if st == "on" else 0,
            "rgb": list(attrs["rgb_color"]) if isinstance(attrs.get("rgb_color"), (list, tuple)) and len(attrs.get("rgb_color")) == 3 else None,
        })
    indiv_lights.sort(key=lambda x: x["name"].casefold())
    for item in indiv_lights:
        seen.add(item["entity_id"])
        items.append(item)

    # 4. Climate devices (airco / thermostats)
    for dev in climate.project_devices(states, "°C"):
        eid = dev["entity_id"]
        if eid in seen or not _AUTOMATION_ENTITY_RE.fullmatch(eid):
            continue
        seen.add(eid)
        st = dev["state"]
        indoor = (dev.get("indoor_temperature") or {}).get("value")
        target = dev.get("target_temperature")
        if not dev["available"]:
            sub = "Unavailable"
        elif st == "off":
            sub = f"Off · indoor {indoor:.1f}°C" if indoor is not None else "Off · turn Cool/Heat on before adjusting"
        else:
            parts = [st.replace("_", " ").capitalize()]
            if target is not None:
                parts.append(f"set {target:.1f}°C")
            if indoor is not None:
                parts.append(f"now {indoor:.1f}°C")
            sub = " · ".join(parts)
        items.append({
            "entity_id": eid,
            "name": dev["name"],
            "domain": "climate",
            "group": "Climate",
            "subtitle": sub,
            "state": st,
            "hvac_mode": st,
            "current_temperature": indoor,
            "target_temperature": target,
            "can_set_temperature": dev["can_set_temperature"],
        })

    # 5. Hue / HA scenes grouped cleanly by room name
    scene_items: list[dict[str, Any]] = []
    for eid, s in by_id.items():
        if not eid.startswith("scene.") or eid in seen or not _AUTOMATION_ENTITY_RE.fullmatch(eid):
            continue
        seen.add(eid)
        attrs = s.get("attributes") or {}
        if eid in scene_room:
            room_label, sc_name = scene_room[eid]
            sc_name = climate._label(sc_name) or sc_name
            room_label = climate._label(room_label) or room_label
        else:
            room_label = climate._label(attrs.get("group_name")) or "Other scenes"
            raw_name = str(attrs.get("name") or attrs.get("friendly_name") or eid.split(".", 1)[1].replace("_", " "))
            sc_name = climate._label(raw_name) or eid.split(".", 1)[1].replace("_", " ").capitalize()
            if room_label != "Other scenes" and sc_name.lower().startswith(room_label.lower() + " "):
                sc_name = sc_name[len(room_label) + 1:].strip()
        scene_items.append({
            "entity_id": eid,
            "name": sc_name,
            "domain": "scene",
            "group": "Scenes",
            "room": room_label,
            "subtitle": room_label,
        })
    scene_items.sort(key=lambda x: (str(x.get("room", "")).casefold(), x["name"].casefold()))
    items.extend(scene_items)

    # 6. People / presence trackers
    presence_items: list[dict[str, Any]] = []
    for eid, s in by_id.items():
        if not eid.startswith(("person.", "device_tracker.")) or eid in seen or not _AUTOMATION_ENTITY_RE.fullmatch(eid):
            continue
        seen.add(eid)
        attrs = s.get("attributes") or {}
        st = str(s.get("state") or "unknown")
        name = climate._label(attrs.get("friendly_name")) or eid.split(".", 1)[1].replace("_", " ").capitalize()
        sub = "Home" if st == "home" else ("Away" if st == "not_home" else "No phone tracker yet")
        presence_items.append({
            "entity_id": eid,
            "name": name,
            "domain": eid.split(".", 1)[0],
            "group": "Presence",
            "subtitle": sub,
            "state": st,
        })
    presence_items.sort(key=lambda x: x["name"].casefold())
    items.extend(presence_items)

    # 7. Sun elevation entity
    sun_row = by_id.get("sun.sun")
    if isinstance(sun_row, dict):
        seen.add("sun.sun")
        sst = str(sun_row.get("state") or "unknown")
        items.append({
            "entity_id": "sun.sun",
            "name": "Sun",
            "domain": "sun",
            "group": "Sun",
            "subtitle": "Above horizon" if sst == "above_horizon" else ("Below horizon" if sst == "below_horizon" else sst),
            "state": sst,
        })

    # 8. Motion / Presence binary sensors
    binary_items: list[dict[str, Any]] = []
    for eid, s in by_id.items():
        if not eid.startswith("binary_sensor.") or eid in seen or not _AUTOMATION_ENTITY_RE.fullmatch(eid):
            continue
        attrs = s.get("attributes") or {}
        dc = attrs.get("device_class")
        if dc not in ("motion", "occupancy", "presence", "door", "window"):
            continue
        seen.add(eid)
        st = str(s.get("state") or "unknown")
        name = climate._label(attrs.get("friendly_name")) or eid.split(".", 1)[1].replace("_", " ").capitalize()
        dc_label = str(dc).capitalize()
        sub = f"{dc_label} · {'Active' if st == 'on' else ('Clear' if st == 'off' else st)}"
        binary_items.append({
            "entity_id": eid,
            "name": name,
            "domain": "binary_sensor",
            "device_class": dc,
            "group": "Motion & Presence",
            "subtitle": sub,
            "state": st,
        })
    binary_items.sort(key=lambda x: x["name"].casefold())
    items.extend(binary_items)

    # 9. Temperature / Humidity / Illuminance numeric sensors
    sensor_items: list[dict[str, Any]] = []
    for eid, s in by_id.items():
        if not eid.startswith("sensor.") or eid in seen or not _AUTOMATION_ENTITY_RE.fullmatch(eid):
            continue
        attrs = s.get("attributes") or {}
        dc = attrs.get("device_class")
        if dc not in ("temperature", "humidity", "illuminance"):
            continue
        seen.add(eid)
        st = str(s.get("state") or "unknown")
        unit = str(attrs.get("unit_of_measurement") or ("°C" if dc == "temperature" else ("%" if dc == "humidity" else "lx")))
        name = climate._label(attrs.get("friendly_name")) or eid.split(".", 1)[1].replace("_", " ").capitalize()
        sub = f"{st} {unit}".strip() if st not in ("unknown", "unavailable") else "Unavailable"
        group = "Temperature" if dc == "temperature" else ("Humidity" if dc == "humidity" else "Illuminance")
        sensor_items.append({
            "entity_id": eid,
            "name": name,
            "domain": "sensor",
            "device_class": dc,
            "unit": unit,
            "group": group,
            "subtitle": sub,
            "state": st,
        })
    sensor_items.sort(key=lambda x: (x["group"], x["name"].casefold()))
    items.extend(sensor_items)

    _AUTOMATION_ENTITY_CACHE["ts"] = now
    _AUTOMATION_ENTITY_CACHE["items"] = items
    return list(items)


async def get_automation_allowed_entities() -> frozenset[str]:
    items = await get_automation_entities(allow_stale=False)
    return frozenset(item["entity_id"] for item in items if _AUTOMATION_ENTITY_RE.fullmatch(item["entity_id"]))


def project_ha_health_readings(states: list[dict[str, Any]], profile_username: str = "owner") -> list[dict[str, Any]]:
    """Extract Withings / body health sensor readings from Home Assistant states safely."""
    if not isinstance(states, list):
        return []
    uname = profile_username.strip().lower()
    other = "partner" if uname == "owner" else "owner"

    def _num(val):
        try:
            n = float(val)
            return n if n == n else None
        except (TypeError, ValueError):
            return None

    def _ts(row):
        raw = str(row.get("last_updated") or row.get("last_changed") or "").strip()
        if not raw:
            return None
        return raw.replace("Z", "+00:00")

    rows: list[dict[str, Any]] = []
    bp_buckets: dict[str, dict[str, Any]] = {}

    for s in states:
        if not isinstance(s, dict):
            continue
        eid = str(s.get("entity_id") or "")
        if not eid.startswith("sensor."):
            continue
        attrs = s.get("attributes") if isinstance(s.get("attributes"), dict) else {}
        fname = str(attrs.get("friendly_name") or "").lower()
        dc = str(attrs.get("device_class") or "").lower()
        unit = str(attrs.get("unit_of_measurement") or "").strip()
        low_eid = eid.lower()

        is_withings = "withings" in low_eid or "withings" in fname
        is_health_dc = dc in {"weight", "body_temperature"} or "body_weight" in low_eid or "systolic" in low_eid or "diastolic" in low_eid
        if not (is_withings or is_health_dc):
            continue
        if other in low_eid or other in fname:
            if uname not in low_eid and uname not in fname:
                continue

        val = _num(s.get("state"))
        stamp = _ts(s)
        if val is None or not stamp:
            continue

        if dc == "weight" or ("weight" in low_eid and "fat" not in low_eid and "muscle" not in low_eid and "bone" not in low_eid):
            kg = round(val * 0.45359237, 2) if unit.lower() in {"lb", "lbs"} else round(val, 2)
            if 1 <= kg <= 750:
                rows.append({"kind": "weight", "timestamp": stamp, "value": kg, "source": "withings", "external_id": f"ha:{eid}:{stamp}"})
        elif dc == "temperature" or "body_temperature" in low_eid or ("temp" in low_eid and "withings" in low_eid):
            c = round((val - 32) * 5 / 9, 2) if "f" in unit.lower() else round(val, 2)
            if 20 <= c <= 50:
                rows.append({"kind": "temperature", "timestamp": stamp, "value": c, "source": "withings", "external_id": f"ha:{eid}:{stamp}"})
        elif "systolic" in low_eid or "systolic" in fname:
            bucket_key = stamp[:16]
            bp_buckets.setdefault(bucket_key, {"ts": stamp, "eid": eid})["sys"] = round(val)
        elif "diastolic" in low_eid or "diastolic" in fname:
            bucket_key = stamp[:16]
            bp_buckets.setdefault(bucket_key, {"ts": stamp})["dia"] = round(val)
        elif ("heart_rate" in low_eid or "pulse" in low_eid) and is_withings and unit.lower() in {"bpm", ""}:
            if 10 <= val <= 300:
                rows.append({"kind": "resting_heart_rate", "timestamp": stamp, "value": round(val), "source": "withings", "external_id": f"ha:{eid}:{stamp}"})
        elif "sleep" in low_eid and is_withings:
            mins = round(val * 60) if unit.lower() in {"h", "hr", "hrs", "hour", "hours"} else (round(val / 60) if unit.lower() in {"s", "sec", "seconds"} else round(val))
            if 0 <= mins <= 1440:
                rows.append({"kind": "sleep", "timestamp": stamp, "value": mins, "source": "withings", "external_id": f"ha:{eid}:{stamp}"})

    for bkey, pair in bp_buckets.items():
        if "sys" in pair and "dia" in pair and 20 <= pair["dia"] < pair["sys"] <= 350:
            rows.append({
                "kind": "blood_pressure", "timestamp": pair["ts"],
                "value": pair["sys"], "secondary": pair["dia"],
                "source": "withings", "external_id": f"ha:{pair.get('eid','bp')}:{pair['ts']}",
            })
    return rows


async def get_ha_health_readings(profile_username: str = "owner") -> list[dict[str, Any]]:
    if not _ha_token():
        return []
    try:
        states = await _fetch_all_ha_states(timeout=4.0)
    except Exception:
        return []
    return project_ha_health_readings(states, profile_username)


async def format_ha_context() -> str:
    if not _ha_token():
        return "Home Assistant token not configured yet."
    try:
        states = await _fetch_all_ha_states(timeout=5.0)
        lines: list[str] = []
        hue = _build_hue_summary_from_states(states)
        for r in hue.get("rooms", []):
            is_on = r.get("state") == "on"
            bri = r.get("brightness_pct")
            st_label = f"ON ({bri}%)" if is_on and bri else ("ON" if is_on else "OFF")
            lines.append(f"- {r.get('name')} ({r.get('entity_id')}): {st_label}")
        if hue.get("stairs"):
            st_parts = []
            for st in hue["stairs"]:
                lbl = f"ON ({st['brightness_pct']}%)" if st.get("state") == "on" else st.get("state", "off").upper()
                st_parts.append(f"{st['label']}: {lbl}")
            lines.append("- Hallway Stairs: " + ", ".join(st_parts))
        g = hue.get("guardian") or {}
        if any(v is not None for v in g.values()):
            parts: list[str] = []
            if g.get("temperature_c") is not None:
                parts.append(f"{g['temperature_c']}°C")
            if g.get("motion") is not None:
                parts.append("motion detected" if g["motion"] else "clear")
            if g.get("illuminance_lx") is not None:
                parts.append(f"{g['illuminance_lx']} lx")
            if g.get("battery_pct") is not None:
                parts.append(f"battery {g['battery_pct']}%")
            lines.append("- Backyard Guardian (outdoor motion/temp sensor): " + ", ".join(parts))

        extra: list[str] = []
        for s in states:
            eid = str(s.get("entity_id", ""))
            if eid.startswith("sensor.backup_") or eid.startswith("sensor.sun_"):
                continue
            dom = eid.split(".")[0]
            if dom in {"climate", "camera", "media_player", "switch", "person"}:
                name = (s.get("attributes") or {}).get("friendly_name") or eid
                extra.append(f"- {name} ({eid}): {s.get('state')}")
                if len(extra) >= 15:
                    break
        lines.extend(extra)
        return "\n".join(lines) or "(no entities)"
    except Exception as exc:
        return f"Home Assistant unavailable: {exc}"


def _tg_config() -> tuple[str, set[int]]:
    tok = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    raw_ids = os.environ.get("TELEGRAM_ALLOWED_USER_IDS", "").strip()
    ids: set[int] = set()
    for part in raw_ids.split(","):
        s = part.strip()
        if s.lstrip("-").isdigit():
            ids.add(int(s))
    return tok, ids


def get_telegram_status() -> dict[str, Any]:
    tok, ids = _tg_config()
    return {
        "configured": bool(tok and ids),
        "has_token": bool(tok),
        "allowed_count": len(ids),
        "polling_active": _TG_POLLING_ACTIVE,
        "bot_username": _TG_BOT_USERNAME,
    }


async def send_telegram_message(text: str, chat_id: int | None = None) -> bool:
    tok, ids = _tg_config()
    if not tok or not ids:
        return False
    target = chat_id if chat_id is not None else sorted(ids)[0]
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            r = await client.post(
                f"https://api.telegram.org/bot{tok}/sendMessage",
                json={"chat_id": target, "text": text[:3900]},
            )
            return r.status_code == 200
    except Exception:
        return False


async def telegram_poll_loop(reply_handler: Callable[[str, str], Awaitable[str]]) -> None:
    global _TG_POLLING_ACTIVE, _TG_BOT_USERNAME
    offset = 0
    while True:
        try:
            tok, ids = _tg_config()
            if not tok or not ids:
                _TG_POLLING_ACTIVE = False
                await asyncio.sleep(15)
                continue

            async with httpx.AsyncClient(timeout=35.0) as client:
                if _TG_BOT_USERNAME is None:
                    try:
                        me = await client.get(f"https://api.telegram.org/bot{tok}/getMe")
                        if me.status_code == 200:
                            _TG_BOT_USERNAME = (me.json().get("result") or {}).get("username")
                    except Exception:
                        pass

                _TG_POLLING_ACTIVE = True
                r = await client.get(
                    f"https://api.telegram.org/bot{tok}/getUpdates",
                    params={"offset": offset, "timeout": 25, "allowed_updates": '["message"]'},
                )
                if r.status_code != 200:
                    await asyncio.sleep(10)
                    continue
                updates = r.json().get("result") or []

            for upd in updates:
                offset = max(offset, int(upd.get("update_id", 0)) + 1)
                msg = upd.get("message") or {}
                sender = msg.get("from") or {}
                uid = sender.get("id")
                text = (msg.get("text") or "").strip()
                if uid not in ids or not text:
                    continue
                speaker = (sender.get("first_name") or "Owner").strip() or "Owner"
                chat_id = (msg.get("chat") or {}).get("id") or uid
                try:
                    reply = await reply_handler(text, speaker)
                except Exception as exc:
                    reply = f"Error: {exc}"
                await send_telegram_message(reply, chat_id=chat_id)
        except asyncio.CancelledError:
            _TG_POLLING_ACTIVE = False
            break
        except Exception:
            _TG_POLLING_ACTIVE = False
            await asyncio.sleep(10)
