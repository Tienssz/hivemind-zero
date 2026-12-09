"""Built-in local weather and solar horizon service (Open-Meteo + math fallback)."""

from __future__ import annotations

import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Any
from zoneinfo import ZoneInfo

import httpx

_COUNTRY_DEFAULT_COORDS: dict[str, tuple[str, float, float]] = {
    "NL": ("Amsterdam, NL", 52.3676, 4.9041),
    "US": ("New York, US", 40.7128, -74.0060),
    "GB": ("London, UK", 51.5072, -0.1276),
    "DE": ("Berlin, DE", 52.5200, 13.4050),
    "FR": ("Paris, FR", 48.8566, 2.3522),
    "CA": ("Toronto, CA", 43.6532, -79.3832),
    "AU": ("Sydney, AU", -33.8688, 151.2093),
    "JP": ("Tokyo, JP", 35.6762, 139.6503),
}

_WMO_CODES: dict[int, tuple[str, str]] = {
    0: ("Clear sky", "sun"),
    1: ("Mainly clear", "partly-cloudy"),
    2: ("Partly cloudy", "partly-cloudy"),
    3: ("Overcast", "cloud"),
    45: ("Fog", "fog"),
    48: ("Depositing rime fog", "fog"),
    51: ("Light drizzle", "rain"),
    53: ("Drizzle", "rain"),
    55: ("Dense drizzle", "rain"),
    56: ("Freezing drizzle", "rain"),
    57: ("Heavy freezing drizzle", "rain"),
    61: ("Light rain", "rain"),
    63: ("Rain", "rain"),
    65: ("Heavy rain", "rain"),
    66: ("Freezing rain", "rain"),
    67: ("Heavy freezing rain", "rain"),
    71: ("Light snow", "snow"),
    73: ("Snow", "snow"),
    75: ("Heavy snow", "snow"),
    77: ("Snow grains", "snow"),
    80: ("Light showers", "rain"),
    81: ("Showers", "rain"),
    82: ("Heavy showers", "rain"),
    85: ("Snow showers", "snow"),
    86: ("Heavy snow showers", "snow"),
    95: ("Thunderstorm", "storm"),
    96: ("Thunderstorm with hail", "storm"),
    99: ("Severe thunderstorm", "storm"),
}

_CACHE_TTL_S = 900.0
_CACHE_LOCK: asyncio.Lock | None = None
_WEATHER_CACHE: dict[tuple[float, float, str], tuple[float, dict[str, Any]]] = {}


def _get_cache_lock() -> asyncio.Lock:
    global _CACHE_LOCK
    if _CACHE_LOCK is None:
        _CACHE_LOCK = asyncio.Lock()
    return _CACHE_LOCK


def describe_wmo(code: int | None) -> tuple[str, str]:
    if code is None:
        return "Weather", "cloud"
    return _WMO_CODES.get(int(code), ("Cloudy", "cloud"))


def resolve_coordinates(profile: dict[str, Any] | None) -> dict[str, Any]:
    prof = profile or {}
    country = str(prof.get("country") or "NL").strip().upper()
    tz = str(prof.get("timezone") or "Europe/Amsterdam").strip() or "Europe/Amsterdam"
    lat_raw = prof.get("latitude")
    lon_raw = prof.get("longitude")
    loc_name = str(prof.get("location_name") or "").strip()
    if lat_raw is not None and lon_raw is not None:
        try:
            lat = float(lat_raw)
            lon = float(lon_raw)
            if -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0:
                return {
                    "latitude": round(lat, 4),
                    "longitude": round(lon, 4),
                    "location_name": loc_name or f"{lat:.2f}, {lon:.2f}",
                    "location_is_default": False,
                    "timezone": tz,
                }
        except (TypeError, ValueError):
            pass
    default_name, def_lat, def_lon = _COUNTRY_DEFAULT_COORDS.get(country, ("Amsterdam, NL", 52.3676, 4.9041))
    return {
        "latitude": def_lat,
        "longitude": def_lon,
        "location_name": loc_name or default_name,
        "location_is_default": True,
        "timezone": tz,
    }


def solar_above_horizon_fallback(lat: float, lon: float, at_utc: datetime | None = None) -> str:
    """Estimate solar elevation sign using low-precision astronomical solar position (~0.1 deg)."""
    now = (at_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    doy = now.timetuple().tm_yday
    hours = now.hour + now.minute / 60.0 + now.second / 3600.0
    gamma = 2.0 * math.pi / 365.0 * (doy - 1 + (hours - 12.0) / 24.0)
    eqtime = 229.18 * (
        0.000075
        + 0.001868 * math.cos(gamma)
        - 0.032077 * math.sin(gamma)
        - 0.014615 * math.cos(2 * gamma)
        - 0.040849 * math.sin(2 * gamma)
    )
    decl = (
        0.006918
        - 0.399912 * math.cos(gamma)
        + 0.070257 * math.sin(gamma)
        - 0.006758 * math.cos(2 * gamma)
        + 0.000907 * math.sin(2 * gamma)
        - 0.002697 * math.cos(3 * gamma)
        + 0.001480 * math.sin(3 * gamma)
    )
    true_solar_min = (hours * 60.0 + eqtime + 4.0 * lon) % 1440.0
    ha = math.radians(true_solar_min / 4.0 - 180.0)
    lat_r = math.radians(lat)
    cos_zenith = math.sin(lat_r) * math.sin(decl) + math.cos(lat_r) * math.cos(decl) * math.cos(ha)
    cos_zenith = max(-1.0, min(1.0, cos_zenith))
    elevation_deg = 90.0 - math.degrees(math.acos(cos_zenith))
    return "above_horizon" if elevation_deg >= -0.833 else "below_horizon"


def _hhmm(iso_str: Any) -> str:
    s = str(iso_str or "")
    if "T" in s and len(s) >= 16:
        return s.split("T", 1)[1][:5]
    return ""


def _parse_open_meteo(data: dict[str, Any], loc: dict[str, Any]) -> dict[str, Any]:
    cur = data.get("current") or {}
    daily = data.get("daily") or {}
    code = cur.get("weather_code")
    cond, icon = describe_wmo(int(code) if code is not None else None)

    sunrises = daily.get("sunrise") or []
    sunsets = daily.get("sunset") or []
    highs = daily.get("temperature_2m_max") or []
    lows = daily.get("temperature_2m_min") or []
    precips = daily.get("precipitation_probability_max") or []

    def day_entry(idx: int) -> dict[str, Any]:
        sr = sunrises[idx] if idx < len(sunrises) else None
        ss = sunsets[idx] if idx < len(sunsets) else None
        return {
            "sunrise": _hhmm(sr),
            "sunset": _hhmm(ss),
            "sunrise_iso": sr,
            "sunset_iso": ss,
            "high_c": highs[idx] if idx < len(highs) else None,
            "low_c": lows[idx] if idx < len(lows) else None,
            "precip_prob": precips[idx] if idx < len(precips) else None,
        }

    is_day = cur.get("is_day")
    if is_day in (0, 1):
        sun_state = "above_horizon" if int(is_day) == 1 else "below_horizon"
    else:
        sun_state = solar_above_horizon_fallback(loc["latitude"], loc["longitude"])

    return {
        "available": True,
        "source": "open-meteo",
        "location_name": loc["location_name"],
        "location_is_default": loc["location_is_default"],
        "latitude": loc["latitude"],
        "longitude": loc["longitude"],
        "timezone": str(data.get("timezone") or loc["timezone"]),
        "temperature_c": cur.get("temperature_2m"),
        "apparent_temperature_c": cur.get("apparent_temperature"),
        "humidity_pct": cur.get("relative_humidity_2m"),
        "wind_kmh": cur.get("wind_speed_10m"),
        "weather_code": code,
        "condition": cond,
        "icon": icon,
        "is_day": bool(sun_state == "above_horizon"),
        "sun_state": sun_state,
        "today": day_entry(0),
        "tomorrow": day_entry(1),
        "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }


def _sun_state_from_snapshot(snap: dict[str, Any]) -> str:
    """Derive current horizon state dynamically from today's cached sunrise/sunset timestamps if present."""
    today = snap.get("today") or {}
    sr_iso = today.get("sunrise_iso")
    ss_iso = today.get("sunset_iso")
    tz_name = str(snap.get("timezone") or "UTC")
    if sr_iso and ss_iso:
        try:
            tz = ZoneInfo(tz_name)
            now_local = datetime.now(tz)
            sr_dt = datetime.fromisoformat(str(sr_iso)).replace(tzinfo=tz)
            ss_dt = datetime.fromisoformat(str(ss_iso)).replace(tzinfo=tz)
            return "above_horizon" if sr_dt <= now_local < ss_dt else "below_horizon"
        except Exception:
            pass
    return solar_above_horizon_fallback(float(snap.get("latitude") or 52.3676), float(snap.get("longitude") or 4.9041))


async def fetch_weather(profile: dict[str, Any] | None, *, force: bool = False) -> dict[str, Any]:
    loc = resolve_coordinates(profile)
    key = (round(float(loc["latitude"]), 3), round(float(loc["longitude"]), 3), str(loc["timezone"]))
    now = time.monotonic()

    if not force:
        cached = _WEATHER_CACHE.get(key)
        if cached and (now - cached[0]) < _CACHE_TTL_S:
            out = dict(cached[1])
            out["location_name"] = loc["location_name"]
            out["location_is_default"] = loc["location_is_default"]
            out["sun_state"] = _sun_state_from_snapshot(out)
            out["is_day"] = out["sun_state"] == "above_horizon"
            return out

    async with _get_cache_lock():
        if not force:
            cached = _WEATHER_CACHE.get(key)
            if cached and (time.monotonic() - cached[0]) < _CACHE_TTL_S:
                out = dict(cached[1])
                out["sun_state"] = _sun_state_from_snapshot(out)
                out["is_day"] = out["sun_state"] == "above_horizon"
                return out

        params = {
            "latitude": loc["latitude"],
            "longitude": loc["longitude"],
            "current": "temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day",
            "daily": "sunrise,sunset,temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code",
            "timezone": loc["timezone"] or "auto",
            "forecast_days": 2,
        }
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                res = await client.get("https://api.open-meteo.com/v1/forecast", params=params)
            if res.status_code == 200:
                parsed = _parse_open_meteo(res.json(), loc)
                _WEATHER_CACHE[key] = (time.monotonic(), parsed)
                return dict(parsed)
            err = f"Open-Meteo HTTP {res.status_code}"
        except Exception as exc:
            err = str(exc) or "Open-Meteo unreachable"

    sun_state = solar_above_horizon_fallback(loc["latitude"], loc["longitude"])
    return {
        "available": False,
        "source": "solar-fallback",
        "error": err,
        "location_name": loc["location_name"],
        "location_is_default": loc["location_is_default"],
        "latitude": loc["latitude"],
        "longitude": loc["longitude"],
        "timezone": loc["timezone"],
        "temperature_c": None,
        "apparent_temperature_c": None,
        "humidity_pct": None,
        "wind_kmh": None,
        "weather_code": None,
        "condition": "Unavailable",
        "icon": "cloud",
        "is_day": sun_state == "above_horizon",
        "sun_state": sun_state,
        "today": {},
        "tomorrow": {},
        "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }


async def geocode_city(query: str) -> list[dict[str, Any]]:
    q = (query or "").strip()
    if len(q) < 2:
        return []
    params = {"name": q[:80], "count": 6, "language": "en", "format": "json"}
    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            res = await client.get("https://geocoding-api.open-meteo.com/v1/search", params=params)
        if res.status_code != 200:
            return []
        raw_results = (res.json() or {}).get("results") or []
    except Exception:
        return []

    out: list[dict[str, Any]] = []
    for item in raw_results:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        lat = item.get("latitude")
        lon = item.get("longitude")
        if not name or lat is None or lon is None:
            continue
        admin1 = str(item.get("admin1") or "").strip()
        country = str(item.get("country") or item.get("country_code") or "").strip()
        cc = str(item.get("country_code") or "").strip().upper()
        parts = [p for p in (name, admin1, cc or country) if p]
        out.append({
            "name": name,
            "admin1": admin1,
            "country": country,
            "country_code": cc,
            "latitude": round(float(lat), 4),
            "longitude": round(float(lon), 4),
            "timezone": str(item.get("timezone") or ""),
            "label": ", ".join(dict.fromkeys(parts)),
        })
    return out


async def get_automation_weather_states(profile: dict[str, Any] | None) -> dict[str, str]:
    snap = await fetch_weather(profile)
    out: dict[str, str] = {
        "sun.sun": str(snap.get("sun_state") or "above_horizon"),
    }
    temp = snap.get("temperature_c")
    if temp is not None:
        out["sensor.hivemind_outside_temp"] = str(temp)
    return out
