"""Pure, bounded preview of a small subset of Google Home and Hue routines."""

from __future__ import annotations

import json
import re

from automation_engine import MAX_ACTIONS, validate_rule

MAX_BYTES = 32768
MAX_RULES = 20
TZ = "Europe/Amsterdam"
DAYS = ("MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY")
WEEKDAY = {s: i for i, day in enumerate(DAYS) for s in (day, day[:3])}
ENTITY = re.compile(r"(?:light|scene|climate)\.[a-z0-9_]{1,120}")


class Unsupported(ValueError):
    """Fixed, safe operator-facing reason to skip a whole routine."""


def _pairs(pairs):
    result = {}
    for key, value in pairs:
        if not isinstance(key, str) or key in result:
            raise ValueError("Duplicate or non-text key.")
        result[key] = value
    return result


def _yaml(text):
    try:
        import yaml
    except ImportError:
        raise ValueError("YAML support is unavailable here. Paste equivalent JSON.") from None

    class PreviewLoader(yaml.SafeLoader):
        yaml_implicit_resolvers = {
            k: [(tag, pattern) for tag, pattern in entries if tag not in {
                "tag:yaml.org,2002:bool", "tag:yaml.org,2002:int", "tag:yaml.org,2002:timestamp"
            }]
            for k, entries in yaml.SafeLoader.yaml_implicit_resolvers.items()
        }

    # Google guidance treats unquoted "on" as a field name and "18:30" as
    # a clock string, not YAML 1.1 booleans or sexagesimal integers.
    PreviewLoader.add_implicit_resolver("tag:yaml.org,2002:bool", re.compile(r"^(?:true|false)$", re.I), list("tTfF"))
    PreviewLoader.add_implicit_resolver("tag:yaml.org,2002:int", re.compile(r"^[+-]?(?:0|[1-9][0-9]*)$"), list("+-0123456789"))

    def mapping(loader, node):
        return _pairs(loader.construct_pairs(node, deep=True))

    PreviewLoader.add_constructor("tag:yaml.org,2002:map", mapping)
    try:
        depth = nodes = 0
        starts = (yaml.events.SequenceStartEvent, yaml.events.MappingStartEvent)
        ends = (yaml.events.SequenceEndEvent, yaml.events.MappingEndEvent)
        for event in yaml.parse(text, Loader=PreviewLoader):
            nodes += 1
            if (nodes > 2048 or getattr(event, "anchor", None) is not None
                    or getattr(event, "tag", None) is not None or isinstance(event, yaml.events.AliasEvent)):
                raise ValueError
            if isinstance(event, starts):
                depth += 1
            elif isinstance(event, ends):
                depth -= 1
            if depth > 16:
                raise ValueError
        return yaml.load(text, Loader=PreviewLoader)
    except (yaml.YAMLError, ValueError, RecursionError):
        raise ValueError("Could not read the YAML. Use one plain document without aliases, tags, or duplicate keys.") from None


def _load(source, text):
    try:
        size = len(text.encode("utf-8")) if isinstance(text, str) and len(text) <= MAX_BYTES else 0
    except UnicodeError:
        size = 0
    if not 0 < size <= MAX_BYTES or not text.strip():
        raise ValueError("Paste nonempty automation text (up to 32 KiB).")
    # JSON document errors stay JSON errors; do not reparse duplicate keys
    # or other invalid JSON structures through a second, more permissive parser.
    if text.lstrip().startswith(("{", "[")) or source == "hue":
        def reject_non_finite(_):
            raise ValueError
        try:
            return json.loads(text, object_pairs_hook=_pairs, parse_constant=reject_non_finite)
        except (ValueError, RecursionError):
            raise ValueError("Could not read JSON. Use one object without duplicate keys.") from None
    return _yaml(text)


def _mapping(value):
    if not isinstance(value, dict) or len(value) > 128:
        raise ValueError("Provide up to 128 explicit device-to-entity mappings.")
    for name, entity in value.items():
        if (not isinstance(name, str) or not 1 <= len(name) <= 120 or not name.strip()
                or not name.isprintable() or not isinstance(entity, str) or not ENTITY.fullmatch(entity)):
            raise ValueError("Map exact device names to Home Assistant light, scene, or climate entity IDs.")
    return value


def _objects(value):
    values = value if isinstance(value, list) else [value]
    if not 1 <= len(values) <= MAX_RULES or not all(isinstance(obj, dict) for obj in values):
        raise Unsupported("Expected a bounded list of objects.")
    return values


def _keys(data, allowed, required=()):
    if not set(required) <= data.keys() <= set(allowed):
        raise Unsupported("Contains unsupported or missing fields.")


def _time(value):
    match = re.fullmatch(r"(\d{1,2})(?::([0-5]\d)(?::00)?)?\s*(am|pm)?", value.strip(), re.I | re.ASCII) if isinstance(value, str) else None
    if match is None:
        raise Unsupported("Use a fixed clock time; sunrise, sunset, offsets, and random schedules need manual setup.")
    hour, minute, suffix = match.groups()
    h = int(hour)
    if suffix:
        if not 1 <= h <= 12:
            raise Unsupported("Invalid 12-hour clock time.")
        h = h % 12 + (12 if suffix.lower() == "pm" else 0)
    elif minute is None or h > 23:
        raise Unsupported("Use a fixed time such as 18:30.")
    return f"{h:02d}:{int(minute or 0):02d}"


def _resolve(value, mapping, domain):
    labels = value if isinstance(value, list) else [value]
    if not 1 <= len(labels) <= MAX_ACTIONS or not all(isinstance(label, str) for label in labels):
        raise Unsupported("Select a supported target device.")
    devices = [mapping.get(label, "") for label in labels]
    if any(not entity.startswith(domain + ".") for entity in devices):
        raise Unsupported("An action needs an explicit mapping to a compatible Home Assistant entity.")
    if len(set(devices)) != len(devices):
        raise Unsupported("An action maps multiple source devices to the same entity.")
    return devices


def _title(value, fallback):
    if (isinstance(value, str) and 1 <= len(value.strip()) <= 72 and value.isprintable()
            and all(c.isalnum() or c in " -_().&',°" for c in value)
            and not re.search(r"\b(?:token|secret|password|authorization|apikey)\b|[A-Za-z0-9]{24,}", value, re.I)):
        return value.strip()
    return fallback


def _temp(value):
    match = re.fullmatch(r"([+-]?\d{1,3}(?:\.\d{1,3})?)\s*°?([CF])", value.strip(), re.I | re.ASCII) if isinstance(value, str) else None
    if not match:
        raise Unsupported("Thermostat setpoint needs an explicit C or F unit.")
    amount, unit = match.groups()
    celsius = float(amount)
    if unit.lower() == "f":
        celsius = (celsius - 32) * 5 / 9
    if not 16 <= celsius <= 24:
        raise Unsupported("Thermostat setpoint is outside Director’s supported range.")
    return round(celsius, 3)


def _google_actions(values, mapping):
    result = []
    for action in _objects(values):
        kind = action.get("type")
        if kind == "device.command.OnOff":
            _keys(action, ("type","devices","on"), ("devices","on"))
            if type(action["on"]) is not bool:
                raise Unsupported("On/off must be true or false.")
            result.extend({"kind":"light","entity":entity,"state":"on" if action["on"] else "off"}
                          for entity in _resolve(action["devices"],mapping,"light"))
        elif kind == "device.command.BrightnessAbsolute":
            _keys(action, ("type","devices","brightness"), ("devices","brightness"))
            brightness = action["brightness"]
            if type(brightness) is not int or not 0 <= brightness <= 100:
                raise Unsupported("Brightness must be a whole percentage from 0 to 100.")
            result.extend({"kind":"light","entity":entity,"state":"on","brightness":brightness} if brightness
                          else {"kind":"light","entity":entity,"state":"off"}
                          for entity in _resolve(action["devices"],mapping,"light"))
        elif kind == "device.command.ActivateScene":
            _keys(action, ("type","devices","activate"), ("devices","activate"))
            if action["activate"] is not True:
                raise Unsupported("Scene deactivation cannot be represented in Director.")
            result.extend({"kind":"scene","entity":entity} for entity in _resolve(action["devices"],mapping,"scene"))
        elif kind == "device.command.ThermostatTemperatureSetpoint":
            _keys(action, ("type","devices","thermostatTemperatureSetpoint"), ("devices","thermostatTemperatureSetpoint"))
            temperature = _temp(action["thermostatTemperatureSetpoint"])
            result.extend({"kind":"climate","entity":entity,"temperature":temperature}
                          for entity in _resolve(action["devices"],mapping,"climate"))
        else:
            raise Unsupported("Contains an unsupported action (e.g. voice commands, delays, or security devices).")
        if len(result) > MAX_ACTIONS:
            raise Unsupported("Too many actions after mapping the source targets.")
    return result


def _google_rule(item, mapping, name):
    _keys(item, ("name","description","starters","condition","actions"), ("starters","actions"))
    starters = _objects(item["starters"])
    if len(starters) != 1 or starters[0].get("type") != "time.schedule":
        raise Unsupported("Only one fixed-time starter is supported; presence, device states, and multiple starters need manual setup.")
    starter = starters[0]
    _keys(starter, ("type","at","weekdays"), ("at",))
    weekdays = starter.get("weekdays", list(DAYS))
    weekdays = weekdays if isinstance(weekdays, list) else [weekdays]
    if not 1 <= len(weekdays) <= 7 or any(not isinstance(day,str) or day.upper() not in WEEKDAY for day in weekdays):
        raise Unsupported("Use explicit supported weekday names.")
    condition = item.get("condition")
    if condition is not None:
        if not isinstance(condition,dict) or condition.get("type") != "time.between":
            raise Unsupported("Only a fixed-time between condition can be imported.")
        _keys(condition, ("type","after","before"), ("after","before"))
        start, end = _time(condition["after"]), _time(condition["before"])
        # Google and Director's partial/overnight window rules are not assumed
        # equivalent. Equal or wrapping windows stay manual.
        if start >= end:
            raise Unsupported("Overnight or equal time windows need manual review.")
        condition = {"start":start,"end":end,"timezone":TZ}
    return {"name":_title(item.get("name"),name),
            "trigger":{"kind":"schedule","time":_time(starter["at"]),
                       "days":sorted({WEEKDAY[day.upper()] for day in weekdays}),"timezone":TZ},
            "condition":condition,"actions":_google_actions(item["actions"],mapping),"cooldown_minutes":0}


def _hue_rule(item, mapping, name):
    _keys(item, ("name","time","days","actions"), ("time","days","actions"))
    days = item["days"]
    if not isinstance(days, list) or not 1 <= len(days) <= 7 or any(type(day) is not int or not 0 <= day < 7 for day in days):
        raise Unsupported("Provide weekday integers 0–6 (Monday first).")
    # This is explicitly a person-verified, normalized inventory, not a
    # native Hue bridge export. Only the matching light/scene subset is allowed.
    actions = []
    for action in _objects(item["actions"]):
        kind = action.get("kind")
        if kind == "light":
            _keys(action, ("kind","device","state","brightness"), ("device","state"))
            state = action["state"]
            if state not in ("on","off"):
                raise Unsupported("Hue light state must be on or off.")
            brightness = action.get("brightness")
            if "brightness" in action and (state != "on" or type(brightness) is not int or not 1 <= brightness <= 100):
                raise Unsupported("Hue brightness needs a whole percentage from 1 to 100 on a light that turns on.")
            for entity in _resolve(action["device"],mapping,"light"):
                draft = {"kind":"light","entity":entity,"state":state}
                if brightness is not None:
                    draft["brightness"] = brightness
                actions.append(draft)
        elif kind == "scene":
            _keys(action, ("kind","device"), ("device",))
            actions.extend({"kind":"scene","entity":entity} for entity in _resolve(action["device"],mapping,"scene"))
        else:
            raise Unsupported("Normalized Hue import supports light and scene actions only.")
        if len(actions) > MAX_ACTIONS:
            raise Unsupported("Too many actions after mapping the source targets.")
    return {"name":_title(item.get("name"),name),
            "trigger":{"kind":"schedule","time":_time(item["time"]),"days":sorted(set(days)),"timezone":TZ},
            "condition":None,"actions":actions,"cooldown_minutes":0}


def preview_import(source, text, mapping):
    """Return ready-for-human-review rule inputs; never persist or contact a vendor."""
    if source not in ("google","hue"):
        raise ValueError("Choose Google Home or Philips Hue.")
    data, mapping = _load(source,text), _mapping(mapping)
    if not isinstance(data, dict):
        raise ValueError("Expected an automation document object.")
    if source == "google":
        _keys(data, ("metadata","automations"), ("automations",))
        metadata = data.get("metadata")
        if metadata is not None and not isinstance(metadata,dict):
            raise ValueError("Invalid Google Home metadata.")
        rules = _objects(data["automations"])
        title = _title((metadata or {}).get("name"),"Google Home routine")
        convert = _google_rule
    else:
        if data.get("format") != "hue-schedule-inventory-v1":
            if isinstance(data.get("data"),list):
                count = sum(isinstance(item,dict) and item.get("type") in ("behavior_instance","smart_scene") for item in data["data"])
                return {"rules":[], "warnings":[f"Found {count} Hue automation or smart scene records. Native Hue data is inventory only; recreate the routine manually or transcribe a simple schedule into the documented Hue format."]}
            if "schedules" in data or "rules" in data:
                return {"rules":[], "warnings":["Legacy Hue data is inventory only. Recreate routines manually or use the normalized schedule format. Never paste bridge credentials or a full backup."]}
            raise ValueError("Use the normalized Hue schedule JSON format or an already sanitized Hue inventory.")
        _keys(data, ("format","automations"), ("automations",))
        rules = _objects(data["automations"])
        title = "Hue routine"
        convert = _hue_rule
    preview = []
    warnings = []
    for i, rule in enumerate(rules, 1):
        try:
            name = title if len(rules) == 1 else title[:67] + f" #{i}"
            candidate = convert(rule,mapping,name)
            if len({action["entity"] for action in candidate["actions"]}) != len(candidate["actions"]):
                raise Unsupported("Director permits only one action per target. Combine repeated actions manually.")
            preview.append(validate_rule(candidate))
        except Unsupported as exc:
            warnings.append(f"Routine {i} skipped: {exc}")
        except ValueError:
            warnings.append(f"Routine {i} skipped: not valid under Director’s rule constraints.")
    if preview:
        warnings.append("Preview only. Verify Europe/Amsterdam time, actions, and targets before saving all rules disabled.")
    return {"rules":preview,"warnings":warnings}
