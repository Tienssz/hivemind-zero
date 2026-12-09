"""Home Assistant climate projection and validation, without I/O."""
from __future__ import annotations

import json
import math
import re

ENTITY = re.compile(r"climate\.[a-z0-9_]{1,120}")
ROOM = re.compile(r"[a-z0-9][a-z0-9_-]{0,59}")
HVAC = ("off", "heat", "cool", "heat_cool", "auto", "dry", "fan_only")
HVAC_ACTIONS = ("off", "heating", "cooling", "drying", "idle", "fan", "preheating", "defrosting")
SINGLE_MODE = ("heat", "cool")
OPERATIONS = ("temperature", "mode", "fan_mode")
TEMP_SENSOR_SUFFIXES = {"indoor": ("indoor", "indoor_temperature"), "outdoor": ("outdoor", "outdoor_temperature")}
TARGET_TEMPERATURE = 1
FAN_MODE = 8
MAX_BODY = 1024


class ClimateError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def _number(value):
    if type(value) not in (int, float, str) or isinstance(value, str) and len(value) > 32:
        return None
    try:
        n = float(value)
    except (ValueError, OverflowError):
        return None
    return n if math.isfinite(n) else None


def _unit(value):
    return value if isinstance(value, str) and value in ("°C", "°F") else None


def _celsius(value, unit, *, delta=False):
    n = _number(value)
    if n is None or unit is None:
        return None
    result = ((n if delta else n - 32) * 5 / 9) if unit == "°F" else n
    return round(result, 4) if (-100 <= result <= 100) and (not delta or 0 < result <= 5) else None


def _label(value, limit=72):
    # Display values only. Drop URLs, addresses, identifiers resembling tokens,
    # and config-like strings rather than serializing arbitrary HA attributes.
    if not isinstance(value, str) or len(value) > limit:
        return ""
    value = value.strip()
    if not value or not all(c.isalnum() or c in " -_'’().+°" for c in value):
        return ""
    if re.search(r"\b(?:bearer|password|token|secret|apikey|authorization)\b|\b[0-9]+(?:\.[0-9]+){3}\b|[A-Za-z0-9]{24,}", value, re.I):
        return ""
    return value


_KNOWN_ROOMS = (
    "living_room", "bedroom_2", "guest_room", "office",
    "roof_terrace", "bathroom", "kitchen", "hallway", "bedroom",
)

def _room(entity_id, attrs, room_map):
    value = room_map.get(entity_id)
    if isinstance(value, str) and ROOM.fullmatch(value):
        return value
    for key in ("area_id", "area_name"):
        area = attrs.get(key)
        if isinstance(area, str):
            value = area.strip().lower().replace(" ", "_")
            if ROOM.fullmatch(value):
                return value
    hay = (str(attrs.get("friendly_name") or "") + " " + str(entity_id)).lower().replace("’", "").replace("'", "").replace(" ", "_")
    for room in _KNOWN_ROOMS:
        if room in hay:
            return room
    return None


def _sensor(index, slug, kind, value_unit):
    if kind == "humidity":
        suffixes = ("humidity", "current_humidity")
    else:
        suffixes = TEMP_SENSOR_SUFFIXES.get(kind, ("energy", "energy_total", "energy_usage_total", "total_energy"))
    for suffix in suffixes:
        sensor = index.get("sensor." + slug + "_" + suffix, {})
        attrs = sensor.get("attributes")
        if not isinstance(attrs, dict):
            continue
        unit = attrs.get("unit_of_measurement")
        if kind == "humidity":
            if attrs.get("device_class") in (None, "humidity") and unit == "%":
                n = _number(sensor.get("state"))
                if n is not None and 0 <= n <= 100:
                    return {"value": round(n, 1), "unit": "%"}
        elif kind != "energy":
            if attrs.get("device_class") not in (None, "temperature"):
                continue
            n = _celsius(sensor.get("state"), _unit(unit) or (_unit(value_unit) if unit is None else None))
            if n is not None:
                return {"value": n, "unit": "°C"}
        elif attrs.get("device_class") in (None, "energy") and unit in ("Wh", "kWh", "MWh", "J", "kJ", "MJ"):
            n = _number(sensor.get("state"))
            if n is not None and 0 <= n <= 1e15:
                return {"value": n, "unit": unit}
    return None


def project_devices(states, fallback_unit=None, room_map=None):
    if not isinstance(states, list):
        return []
    index = {x["entity_id"]: x for x in states if isinstance(x, dict) and isinstance(x.get("entity_id"), str)}
    result = []
    for entity_id, row in index.items():
        if not ENTITY.fullmatch(entity_id):
            continue
        slug = entity_id.split(".", 1)[1]
        attrs = row.get("attributes")
        attrs = attrs if isinstance(attrs, dict) else {}
        state = row.get("state")
        available = state in HVAC
        unit = _unit(attrs.get("temperature_unit")) or _unit(fallback_unit)
        modes = attrs.get("hvac_modes")
        modes = list(dict.fromkeys(m for m in modes if isinstance(m, str) and m in HVAC)) if isinstance(modes, list) else []
        raw_fans = attrs.get("fan_modes")
        fans = list(dict.fromkeys(f for m in raw_fans[:24] if (f := _label(m, 30)))) if isinstance(raw_fans, list) else []
        features = attrs.get("supported_features")
        features = features if type(features) is int and features >= 0 else None
        target = _celsius(attrs.get("temperature"), unit) if available else None
        low = _celsius(attrs.get("min_temp"), unit)
        high = _celsius(attrs.get("max_temp"), unit)
        reported_step = attrs.get("target_temp_step")
        step = _celsius(reported_step if reported_step is not None else (1 if unit == "°F" else .5), unit, delta=True)
        allow_target = (state in SINGLE_MODE and (features is None or bool(features & TARGET_TEMPERATURE))
                        and all(x is not None for x in (target, low, high, step)) and low < high)
        current = _celsius(attrs.get("current_temperature"), unit) if available else None
        indoor = _sensor(index, slug, "indoor", unit)
        outdoor = _sensor(index, slug, "outdoor", unit)
        energy = _sensor(index, slug, "energy", unit)
        humidity = _sensor(index, slug, "humidity", unit)
        if humidity is None and available:
            h_num = _number(attrs.get("current_humidity"))
            if h_num is not None and 0 <= h_num <= 100:
                humidity = {"value": round(h_num, 1), "unit": "%"}
        if indoor is None and current is not None:
            indoor = {"value": current, "unit": "°C"}
        raw_action = attrs.get("hvac_action")
        hvac_action = raw_action if (available and isinstance(raw_action, str) and raw_action in HVAC_ACTIONS) else None
        advertised_fans = fans if features is None or features & FAN_MODE else []
        result.append({
            "entity_id": entity_id, "name": _label(attrs.get("friendly_name")) or slug.replace("_", " "),
            "room_id": _room(entity_id, attrs, room_map or {}), "state": state if available else "unavailable",
            "available": available, "modes": modes if available else [], "unit": "°C",
            "current_temperature": current, "target_temperature": target, "can_set_temperature": bool(allow_target),
            "min_temp": low, "max_temp": high, "target_temp_step": step,
            "target_low": _celsius(attrs.get("target_temp_low"), unit) if available else None,
            "target_high": _celsius(attrs.get("target_temp_high"), unit) if available else None,
            "fan_mode": (_label(attrs.get("fan_mode"), 30) or None) if available else None,
            "fan_modes": advertised_fans if available else [],
            "can_set_fan_mode": bool(available and state != "off" and advertised_fans),
            "indoor_temperature": indoor, "outdoor_temperature": outdoor, "energy": energy,
            "humidity": humidity, "hvac_action": hvac_action,
        })
    return sorted(result, key=lambda x: (x["name"].casefold(), x["entity_id"]))


def validate_payload(payload):
    if not isinstance(payload, dict) or set(payload) - {"entity_id", *OPERATIONS}:
        raise ClimateError("Provide one climate setting and one device.")
    entity_id = payload.get("entity_id")
    if not isinstance(entity_id, str) or not ENTITY.fullmatch(entity_id):
        raise ClimateError("Choose a valid climate device.")
    keys = [key for key in OPERATIONS if key in payload]
    if len(keys) != 1:
        raise ClimateError("Change one climate setting at a time.")
    key = keys[0]
    value = payload[key]
    if key == "temperature":
        if type(value) not in (int, float) or _number(value) is None:
            raise ClimateError("Provide a numeric target temperature in Celsius.")
    elif key == "mode" and (not isinstance(value, str) or value not in HVAC):
        raise ClimateError("Choose a valid HVAC mode.")
    elif key == "fan_mode" and (not isinstance(value, str) or not _label(value, 30) or _label(value, 30) != value):
        raise ClimateError("Choose a valid fan mode.")
    return entity_id, key, value


def plan_change(device, payload):
    """Check user input against a freshly projected, exact device."""
    entity_id, key, value = validate_payload(payload)
    if not device or device.get("entity_id") != entity_id:
        raise ClimateError("Climate device not found.", 404)
    if not device.get("available"):
        raise ClimateError("Climate device is unavailable.", 409)
    if key == "mode":
        if value not in device["modes"]:
            raise ClimateError("This device does not offer that HVAC mode.")
        return "set_hvac_mode", {"entity_id": entity_id, "hvac_mode": value}
    if key == "fan_mode":
        if not device["can_set_fan_mode"] or value not in device["fan_modes"]:
            raise ClimateError("This device does not offer that fan mode right now.")
        return "set_fan_mode", {"entity_id": entity_id, "fan_mode": value}
    if not device.get("can_set_temperature"):
        raise ClimateError("Single-target temperature is unavailable in this mode.", 409)
    low, high, step = device["min_temp"], device["max_temp"], device["target_temp_step"]
    if not low - .015 <= value <= high + .015:
        raise ClimateError("Target temperature is outside this device’s range.")
    snapped = min(high, max(low, low + round((value - low) / step) * step))
    if abs(value - snapped) > .015:
        raise ClimateError("Choose a target on this device’s temperature increment.")
    return "set_temperature", {"entity_id": entity_id, "temperature": round(snapped, 4)}


def ha_temperature(value, unit):
    # Climate REST services accept HA's configured (not device-native) unit.
    return round(value * 9 / 5 + 32, 2) if unit == "°F" else value


def _unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate key")
        result[key] = value
    return result


async def parse_body(chunks):
    data = bytearray()
    async for chunk in chunks:
        if len(data) + len(chunk) > MAX_BODY:
            raise ClimateError("Climate request is too large.", 413)
        data.extend(chunk)
    try:
        payload = json.loads(data, object_pairs_hook=_unique_pairs)
    except (ValueError, RecursionError):
        raise ClimateError("Expected a climate JSON object.") from None
    validate_payload(payload)
    return payload
