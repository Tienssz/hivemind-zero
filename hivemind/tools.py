from __future__ import annotations

import json
import os
import re
import sqlite3
import uuid
from datetime import datetime, timedelta
from typing import Any

import httpx

import household
import router
from action_state import take_pending
from climate import ClimateError, plan_change

OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
CHAT_MODEL = os.environ.get("CHAT_MODEL", "qwen2.5:3b")
PROPOSAL_TTL_MINUTES = 5

SUPPORTED_TOOLS = {
    "hue.set_light",
    "hue.activate_scene",
    "climate.set",
    "cinemind.set_watchlist",
    "cinemind.vote_night",
}

_READ_ONLY_PREFIX_RE = re.compile(
    r"^(?:are|is|was|were|what|which|how|who|when|where|why|do|does|did|have|has|show me|tell me|list|check)\b",
    re.I,
)
_ACTION_KEYWORD_RE = re.compile(
    r"\b(?:turn on|turn off|switch on|switch off|lights? on|lights? off|dim|brighten|brightness|scene|activate|watchlist|movie night|vote)\b",
    re.I,
)
_MUTATION_VERBS_RE = re.compile(
    r"\b(?:turn\s+(?:on|off)|switch\s+(?:on|off)|lights?\s+(?:on|off)|dim|brighten|set\b.*\b(?:brightness|to\s+\d{1,3}\s*%|\d{4}\s*k)|activate\b|(?:add|put|save|bookmark|remove|delete|drop)\b.*\bwatchlist\b|(?:vote|shortlist)\b)",
    re.I,
)

_ROOM_ALIASES: dict[str, list[str]] = {
    "light.living_room_living_room": ["living room", "livingroom", "woonkamer", "kitchen"],
    "light.office_office": ["office", "office", "office", "study"],
    "light.bedroom_2_bedroom_2": ["bedroom 2", "pink room", "bedroom", "master bedroom", "pink"],
    "light.guest_room_guest_room": ["guest room", "guest_room"],
    "light.roof_terrace_roof_terrace": ["roof terrace", "roof terrace", "roof terrace", "roof_terrace", "balcony"],
    "light.backyard_backyard": ["backyard", "garden", "garden"],
    "light.front_yard_main": [
        "front yard",
        "front yard",
        "frontyard",
        "front yard",
        "front lights",
        "front light",
        "front",
    ],
    "light.hallway_hallway": ["hallway", "hall"],
    "light.outside": ["outside", "all outside", "outdoor"],
}

_STAIR_ALIASES: dict[str, list[str]] = {
    "bg": ["entrance", "ground floor stairs", "first stairs", "bg stairs"],
    "1e": ["stairs 2e", "second floor stairs", "2nd floor stairs", "2e stairs", "1e stairs"],
    "2e": ["stairs 3e", "third floor stairs", "3rd floor stairs", "3e stairs", "2e stairs top"],
}


def _now_dt() -> datetime:
    return datetime.now().astimezone()


def _iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    d = dict(row)
    for src, dst in (
        ("args_json", "args"),
        ("before_state_json", "before_state"),
        ("after_state_json", "after_state"),
    ):
        raw = d.pop(src, "{}")
        try:
            d[dst] = json.loads(raw or "{}")
        except Exception:
            d[dst] = {}
    return d


def _log_action_heartbeat(conn: sqlite3.Connection, severity: str, summary: str, details: dict[str, Any]) -> None:
    conn.execute(
        "INSERT INTO heartbeat_logs(kind, severity, summary, details_json, created_at) VALUES ('action', ?, ?, ?, ?)",
        (severity, summary, json.dumps(details), _iso(_now_dt())),
    )


def _is_actionable_candidate(msg: str) -> bool:
    s = (msg or "").strip()
    if not s:
        return False
    low = s.lower()
    if low.startswith(("/remember", "/dream", "/status")):
        return False
    if _READ_ONLY_PREFIX_RE.match(low):
        return False
    if low.endswith("?") and not _MUTATION_VERBS_RE.search(low):
        return False
    return bool(_MUTATION_VERBS_RE.search(low) or _ACTION_KEYWORD_RE.search(low))


# Climate requests use an explicit, single-action grammar, not LLM intent
# extraction. An incomplete climate command must never fall through to Hue.
_CLIMATE_WORD = re.compile(
    r"\b(?:climate|hvac|thermostat|radiator|air[ -]?co(?:ndition(?:er|ing)?)?|air conditioner|a/c|ac|"
    r"aircon|heat pump|heating|cooling|temperature|temperatuur|verwarming)\b", re.I
)
_CLIMATE_VERB = re.compile(r"\b(?:set|change|adjust|switch|turn|enable|disable|heat|cool)\b", re.I)
_CLIMATE_VALUE = re.compile(
    r"\b(?:to|at)\s+(?:(?:mode\s+)?(?:heat|cool|dry|auto|heat[_ -]cool|fan[_ -]only)(?:\s+mode)?[.!?]?\s*$|"
    r"[+-]?\d+(?:[.,]\d+)?\s*(?:°\s*[cf]|degrees?\b|celsius\b|fahrenheit\b|[cf]\b))", re.I
)
_CLIMATE_PREFIX = r"(?:(?:please|(?:can|could|would) you)\s+){0,2}"
_CLIMATE_TEMP = re.compile(r"([+-]?\d{1,3}(?:[.,]\d{1,3})?)\s*(?:°\s*c|c|celsius|degrees?\s+celsius)", re.I)
_CLIMATE_MODES = {
    "off": "off", "heat": "heat", "cool": "cool", "dry": "dry", "auto": "auto",
    "heat cool": "heat_cool", "fan only": "fan_only",
}


def is_climate_request(msg: str) -> bool:
    text = (msg or "").strip()
    if not text or re.match(r"^/(?:remember|dream|status)\b", text, re.I) or _READ_ONLY_PREFIX_RE.match(text):
        return False
    # Keep existing Hue Kelvin commands out of climate intent detection.
    intent = re.sub(r"\bcolou?r temperature\b", "", text, flags=re.I)
    return bool(_CLIMATE_VERB.search(text) and (_CLIMATE_WORD.search(intent) or _CLIMATE_VALUE.search(intent)))


def _climate_key(text: str) -> str:
    return re.sub(r"[\s_-]+", " ", text.strip().casefold())


def _climate_command(msg: str) -> tuple[str, str, str | float] | None:
    text = msg.strip()
    if len(text) > 240 or "\n" in text or "\r" in text:
        return None
    text = re.sub(r"[.!?]$", "", text).strip()
    matches = re.fullmatch(_CLIMATE_PREFIX + r"(?:set|change|adjust|switch)\s+(.+?)\s+to\s+(.+)", text, re.I)
    if matches:
        raw_target, raw_value = matches.groups()
    else:
        matches = re.fullmatch(_CLIMATE_PREFIX + r"(?:turn|switch)\s+off\s+(.+)", text, re.I)
        if not matches:
            matches = re.fullmatch(_CLIMATE_PREFIX + r"(?:turn|switch)\s+(.+?)\s+off", text, re.I)
        if not matches:
            return None
        raw_target, raw_value = matches.group(1), "off"
    target = re.sub(r"^the\s+", "", raw_target.strip(), flags=re.I)
    temp = _CLIMATE_TEMP.fullmatch(raw_value.strip())
    if temp:
        target = re.sub(r"\s+(?:target\s+)?temperature$", "", target, flags=re.I)
        return target, "temperature", float(temp.group(1).replace(",", "."))
    mode = _CLIMATE_MODES.get(_climate_key(re.sub(r"^mode\s+|\s+mode$", "", raw_value.strip(), flags=re.I)))
    if mode:
        return target, "mode", mode
    return None


def _match_climate_target(items: list[dict[str, Any]], target: str) -> dict[str, Any] | None:
    key = _climate_key(target)

    def unique(matches: list[dict[str, Any]]) -> dict[str, Any] | None:
        return matches[0] if len(matches) == 1 else None

    exact = [device for device in items if target.casefold() == device["entity_id"]]
    if exact:
        return unique(exact)
    room = re.sub(r"^(?:(?:thermostat|climate|radiator) (?:in|for) (?:the )?)", "", key)
    matches = [device for device in items if key in {
        _climate_key(device["name"]), _climate_key(device["entity_id"].removeprefix("climate."))
    } or (room and room == _climate_key(device.get("room_id") or ""))]
    if matches:
        return unique(matches)
    if key in {"airco", "air co", "aircon", "air conditioner", "a/c", "ac"}:
        # A plain "Airco" alias is safe only when exactly one device can cool.
        return unique([device for device in items if "cool" in device.get("modes", [])])
    return None


async def _build_climate_proposal(msg: str) -> dict[str, Any] | None:
    command = _climate_command(msg)
    if command is None:
        return None
    target, field, value = command
    snapshot = await household.get_climate()
    if not snapshot.get("available"):
        return None
    device = _match_climate_target(snapshot.get("items") or [], target)
    if not device:
        return None
    args = {"entity_id": device["entity_id"], field: value}
    try:
        _, change = plan_change(device, args)
    except ClimateError:
        return None
    action = f"Set {device['name']} to {change['temperature']:g}°C" if field == "temperature" else (
        f"Set {device['name']} mode to {str(value).replace('_', ' ')}"
    )
    return {
        "tool": "climate.set",
        "args": args,
        "summary": action,
        "before_state": {key: device.get(key) for key in ("entity_id", "state", "target_temperature", "unit")},
    }


def _find_hue_target(low: str, hue: dict[str, Any]) -> dict[str, Any] | None:
    candidates: list[tuple[str, dict[str, Any]]] = []

    for st in hue.get("stairs") or []:
        sid = st.get("id", "")
        aliases = [st.get("label", "").lower(), *_STAIR_ALIASES.get(sid, [])]
        for al in aliases:
            if al:
                candidates.append((al, {"kind": "stairs", "item": st}))

    rooms_and_outside = list(hue.get("rooms") or [])
    if hue.get("outside"):
        rooms_and_outside.append(hue["outside"])

    for rm in rooms_and_outside:
        eid = rm.get("entity_id", "")
        aliases = [rm.get("name", "").lower(), *_ROOM_ALIASES.get(eid, [])]
        for al in aliases:
            if al:
                candidates.append((al, {"kind": "room", "item": rm}))

    candidates.sort(key=lambda pair: len(pair[0]), reverse=True)
    for phrase, target in candidates:
        if re.search(rf"(?<![a-z0-9]){re.escape(phrase)}(?![a-z0-9])", low):
            return target
    return None


def _extract_brightness(low: str) -> int | None:
    m = re.search(r"\b(\d{1,3})\s*%", low)
    if m:
        return max(1, min(100, int(m.group(1))))
    if re.search(r"\bdim\b", low):
        return 30
    return None


def _extract_kelvin(low: str) -> int | None:
    m = re.search(r"\b(\d{4})\s*k\b", low)
    if m:
        return max(2000, min(6500, int(m.group(1))))
    if "warm white" in low or "cozy warm" in low:
        return 2700
    if "cool white" in low or "daylight" in low:
        return 4500
    return None


def _build_hue_proposal(low: str, hue: dict[str, Any]) -> dict[str, Any] | None:
    target = _find_hue_target(low, hue)
    if not target:
        return None
    kind = target["kind"]
    item = target["item"]

    if kind == "room":
        scenes = item.get("scenes") or []
        wants_scene = bool(re.search(r"\b(?:scene|activate|preset)\b", low))
        matched_scene = None
        for sc in sorted(scenes, key=lambda x: len(x.get("name", "")), reverse=True):
            sname = (sc.get("name") or "").strip().lower()
            if sname and re.search(rf"(?<![a-z0-9]){re.escape(sname)}(?![a-z0-9])", low):
                matched_scene = sc
                break
        if matched_scene and (wants_scene or not re.search(r"\b(?:turn off|switch off|off)\b", low)):
            return {
                "tool": "hue.activate_scene",
                "args": {"entity_id": matched_scene["entity_id"]},
                "summary": f"Activate Hue scene '{matched_scene['name']}' in {item['name']}",
                "before_state": {
                    "entity_id": item["entity_id"],
                    "name": item["name"],
                    "state": item.get("state"),
                    "brightness_pct": item.get("brightness_pct"),
                },
            }

        eid = item["entity_id"]
        name = item["name"]
    else:
        eid = item["entity_ids"]
        name = f"Hallway {item['label']}"

    bri = _extract_brightness(low)
    kelvin = _extract_kelvin(low)
    is_off = bool(re.search(r"\b(?:turn off|switch off|lights? off|off)\b", low)) and not bool(
        re.search(r"\b(?:turn on|switch on|lights? on|dim|brightness)\b", low) or bri is not None
    )
    turn_on = not is_off

    if turn_on and not (
        re.search(r"\b(?:turn on|switch on|lights? on|dim|brighten|brightness)\b", low)
        or bri is not None
        or kelvin is not None
    ):
        return None

    args: dict[str, Any] = {"entity_id": eid, "turn_on": turn_on}
    if turn_on:
        if bri is not None:
            args["brightness_pct"] = bri
        if kelvin is not None:
            args["color_temp_kelvin"] = kelvin

    if not turn_on:
        summary = f"Turn OFF {name} lights"
    else:
        details = []
        if bri is not None:
            details.append(f"{bri}%")
        if kelvin is not None:
            details.append(f"{kelvin}K")
        suffix = f" ({', '.join(details)})" if details else ""
        summary = f"Turn ON {name} lights{suffix}"

    return {
        "tool": "hue.set_light",
        "args": args,
        "summary": summary,
        "before_state": {
            "entity_id": eid,
            "name": name,
            "state": item.get("state"),
            "brightness_pct": item.get("brightness_pct"),
        },
    }


async def _build_cinemind_proposal(msg: str, speaker: str) -> dict[str, Any] | None:
    low = msg.lower().strip()

    # Watchlist add/remove
    m_add = re.search(
        r"(?:add|put|save|bookmark)\s+['\"]?(.+?)['\"]?\s+(?:to|on|onto)\s+(?:the\s+|our\s+|my\s+)?watchlist\b",
        msg,
        re.I,
    )
    m_rem = re.search(
        r"(?:remove|delete|drop|take)\s+['\"]?(.+?)['\"]?\s+from\s+(?:the\s+|our\s+|my\s+)?watchlist\b",
        msg,
        re.I,
    )
    if m_add or m_rem:
        watchlist = bool(m_add)
        query = (m_add or m_rem).group(1).strip(" '\".,!?")  # type: ignore[union-attr]
        if len(query) >= 2:
            results = await household.search_cinemind(query, profile="together")
            if results:
                top = results[0]
                mtype = str(top.get("type") or "movie")
                mid = top.get("id")
                key = f"{mtype}-{mid}"
                title = str(top.get("title") or top.get("name") or query)
                date_str = str(top.get("date") or "")
                year = f" ({date_str[:4]})" if len(date_str) >= 4 else ""
                verb = "Add" if watchlist else "Remove"
                prep = "to" if watchlist else "from"
                return {
                    "tool": "cinemind.set_watchlist",
                    "args": {"key": key, "title": title, "watchlist": watchlist, "profile": "together"},
                    "summary": f"{verb} '{title}{year}' {prep} CineMind Together watchlist",
                    "before_state": {"key": key, "title": title, "profile": "together"},
                }

    # Movie night vote
    m_vote = re.search(
        r"(?:vote|mark)\s+(like|shortlist|pass)\s+(?:for|on)?\s*['\"]?(.+?)['\"]?(?:\s+(?:on|for)\s+movie\s+night)?$",
        low,
    ) or re.search(
        r"(like|shortlist|pass)\s+['\"]?(.+?)['\"]?\s+for\s+movie\s+night\b",
        low,
    )
    if m_vote:
        choice = m_vote.group(1).lower()
        query = m_vote.group(2).strip(" '\".,!?")
        prof = "partner" if "partner" in speaker.lower() else "owner"
        if len(query) >= 2:
            results = await household.search_cinemind(query, profile=prof)
            movies = [r for r in results if r.get("type") == "movie"]
            if movies:
                top = movies[0]
                key = f"movie-{top.get('id')}"
                title = str(top.get("title") or query)
                return {
                    "tool": "cinemind.vote_night",
                    "args": {"key": key, "title": title, "choice": choice, "profile": prof},
                    "summary": f"Vote '{choice}' on '{title}' for {prof.title()}'s Movie Night",
                    "before_state": {"key": key, "title": title, "profile": prof},
                }
    return None


async def _ollama_extract_proposal(msg: str, speaker: str, hue: dict[str, Any] | None) -> dict[str, Any] | None:
    room_names = [r["name"] for r in (hue or {}).get("rooms", [])]
    stair_names = [f"Hallway {s['label']}" for s in (hue or {}).get("stairs", [])]
    prompt = (
        "Extract ONE clear smart-home or CineMind action if the user explicitly requested a state change, else {\"tool\": \"none\"}.\n"
        f"Valid Hue targets: {', '.join(room_names + stair_names) or 'none'}.\n"
        'Return strict JSON: {"tool":"hue.set_light|hue.activate_scene|cinemind.set_watchlist|none","target":"","turn_on":true,"brightness_pct":null,"scene":"","movie_query":"","watchlist":true}\n\n'
        f"User ({speaker}): {msg[:400]}"
    )
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            r = await client.post(
                f"{__import__('router').get_ollama_url()}/api/chat",
                json={
                    "model": CHAT_MODEL,
                    "stream": False,
                    "think": False,
                    "format": "json",
                    "messages": [{"role": "user", "content": prompt}],
                },
            )
        if r.status_code != 200:
            return None
        data = json.loads(router.clean_llm_reply(r.json().get("message", {}).get("content", "{}")))
    except Exception:
        return None

    tool = str(data.get("tool") or "none").strip()
    if tool == "hue.set_light" and hue and data.get("target"):
        synth = f"{'turn on' if data.get('turn_on', True) else 'turn off'} {data['target']}"
        if data.get("brightness_pct"):
            synth += f" {int(data['brightness_pct'])}%"
        return _build_hue_proposal(synth.lower(), hue)
    if tool == "hue.activate_scene" and hue and data.get("target") and data.get("scene"):
        synth = f"activate scene {data['scene']} in {data['target']}"
        return _build_hue_proposal(synth.lower(), hue)
    if tool == "cinemind.set_watchlist" and data.get("movie_query"):
        verb = "add" if data.get("watchlist", True) else "remove"
        prep = "to" if data.get("watchlist", True) else "from"
        return await _build_cinemind_proposal(f"{verb} {data['movie_query']} {prep} watchlist", speaker)
    return None


def _persist_proposal(
    conn: sqlite3.Connection,
    proposal: dict[str, Any],
    speaker: str,
    conversation_id: str,
) -> dict[str, Any]:
    now = _now_dt()
    exp = now + timedelta(minutes=PROPOSAL_TTL_MINUTES)
    action_id = uuid.uuid4().hex[:12]
    created_at = _iso(now)
    expires_at = _iso(exp)
    conn.execute(
        """
        INSERT INTO action_audit(
            id, conversation_id, speaker, tool, args_json, summary,
            before_state_json, after_state_json, status, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 'pending', ?, ?)
        """,
        (
            action_id,
            conversation_id,
            speaker,
            proposal["tool"],
            json.dumps(proposal["args"]),
            proposal["summary"],
            json.dumps(proposal.get("before_state") or {}),
            created_at,
            expires_at,
        ),
    )
    conn.commit()
    return {
        "id": action_id,
        "conversation_id": conversation_id,
        "speaker": speaker,
        "tool": proposal["tool"],
        "args": proposal["args"],
        "summary": proposal["summary"],
        "before_state": proposal.get("before_state") or {},
        "status": "pending",
        "created_at": created_at,
        "expires_at": expires_at,
    }


async def propose_action_from_message(
    msg: str,
    speaker: str = "Owner",
    *,
    conn: sqlite3.Connection | None = None,
    conversation_id: str = "default",
) -> dict[str, Any] | None:
    if is_climate_request(msg):
        proposal = await _build_climate_proposal(msg)
    else:
        if not _is_actionable_candidate(msg):
            return None

        low = msg.lower().strip()
        proposal: dict[str, Any] | None = None
        hue: dict[str, Any] | None = None

        if "watchlist" in low or "movie night" in low or re.search(r"\b(?:vote|shortlist)\b", low):
            try:
                proposal = await _build_cinemind_proposal(msg, speaker)
            except Exception:
                proposal = None

        if proposal is None and re.search(
            r"\b(?:light|lights|lamp|hue|scene|dim|brightness|kelvin|turn on|turn off|switch on|switch off|living room|office|office|pink|guest_room|roof_terrace|balcony|backyard|garden|front|frontyard|hallway|entrance|stairs|outside)\b",
            low,
        ):
            hue = await household.get_hue_summary()
            if hue.get("available"):
                proposal = _build_hue_proposal(low, hue)

        if proposal is None and _ACTION_KEYWORD_RE.search(low):
            if hue is None and "watchlist" not in low:
                hue = await household.get_hue_summary()
            proposal = await _ollama_extract_proposal(msg, speaker, hue if (hue and hue.get("available")) else None)

    if proposal is None or proposal.get("tool") not in SUPPORTED_TOOLS:
        return None

    if conn is not None:
        return _persist_proposal(conn, proposal, speaker, conversation_id)
    return {
        "id": uuid.uuid4().hex[:12],
        "conversation_id": conversation_id,
        "speaker": speaker,
        "tool": proposal["tool"],
        "args": proposal["args"],
        "summary": proposal["summary"],
        "before_state": proposal.get("before_state") or {},
        "status": "pending",
        "created_at": _iso(_now_dt()),
        "expires_at": _iso(_now_dt() + timedelta(minutes=PROPOSAL_TTL_MINUTES)),
    }


def get_action(conn: sqlite3.Connection, action_id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM action_audit WHERE id = ?", (action_id,)).fetchone()
    return _row_to_dict(row) if row else None


def list_actions(
    conn: sqlite3.Connection,
    conversation_id: str | None = None,
    status: str | None = None,
    limit: int = 30,
) -> list[dict[str, Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    if conversation_id:
        clauses.append("conversation_id = ?")
        params.append(conversation_id)
    if status:
        clauses.append("status = ?")
        params.append(status)
    where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
    params.append(max(1, min(100, int(limit))))
    rows = conn.execute(
        f"SELECT * FROM action_audit {where} ORDER BY created_at DESC LIMIT ?",
        params,
    ).fetchall()
    return [_row_to_dict(r) for r in rows]


async def execute_action(conn: sqlite3.Connection, action_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM action_audit WHERE id = ?", (action_id,)).fetchone()
    if not row:
        raise KeyError(f"Action '{action_id}' not found")
    item = _row_to_dict(row)
    if item["status"] != "pending":
        raise ValueError(f"Action '{action_id}' is already {item['status']}")

    now = _now_dt()
    decided = _iso(now)
    try:
        expiry = datetime.fromisoformat(item["expires_at"])
        expired = expiry.tzinfo is None or now >= expiry
    except (ValueError,TypeError):
        expired = True
    if expired:
        take_pending(conn, action_id, "expired", decided, "Proposal no longer valid")
        _log_action_heartbeat(conn, "warn", "Action proposal expired", {"action_id": action_id, "tool": item["tool"]})
        conn.commit()
        raise ValueError("Action proposal expired; please request it again")

    # Commit the claim before awaiting any external action. A competing decision
    # then fails closed without holding a SQLite transaction across network I/O.
    take_pending(conn, action_id, "executing", decided)
    conn.commit()
    tool = item["tool"]
    args = item["args"]
    after_state: dict[str, Any] = {}

    try:
        if tool == "hue.set_light":
            res = await household.set_hue_light(
                args["entity_id"],
                bool(args.get("turn_on", True)),
                brightness_pct=args.get("brightness_pct"),
                rgb_color=args.get("rgb_color"),
                color_temp_kelvin=args.get("color_temp_kelvin"),
                transition=args.get("transition"),
            )
            after_state = res
        elif tool == "climate.set":
            await household.set_climate(args)
            after_state = {"ok": True}
        elif tool == "hue.activate_scene":
            after_state = await household.activate_hue_scene(args["entity_id"])
        elif tool == "cinemind.set_watchlist":
            after_state = await household.set_cinemind_watchlist(
                args["key"],
                bool(args.get("watchlist", True)),
                profile=str(args.get("profile") or "together"),
            )
        elif tool == "cinemind.vote_night":
            after_state = await household.vote_cinemind_night(
                args["key"],
                str(args.get("choice") or "like"),
                profile=str(args.get("profile") or "owner"),
            )
        else:
            raise ValueError(f"Unsupported tool: {tool}")

        conn.execute(
            "UPDATE action_audit SET status = 'executed', after_state_json = ?, decided_at = ?, error = NULL WHERE id = ?",
            (json.dumps(after_state), decided, action_id),
        )
        _log_action_heartbeat(
            conn,
            "ok",
            f"Executed ({item['speaker']}): {item['summary']}",
            {"action_id": action_id, "tool": tool, "args": args, "after": after_state},
        )
        conn.commit()
    except Exception as exc:
        err_msg = ("Couldn’t change climate settings. Check the device and try again."
                   if tool == "climate.set" and not isinstance(exc, ClimateError) else str(exc)[:400])
        conn.execute(
            "UPDATE action_audit SET status = 'failed', decided_at = ?, error = ? WHERE id = ?",
            (decided, err_msg, action_id),
        )
        _log_action_heartbeat(
            conn,
            "warn",
            f"Failed ({item['speaker']}): {item['summary']} — {err_msg}",
            {"action_id": action_id, "tool": tool, "error": err_msg},
        )
        conn.commit()
        if tool == "climate.set":
            raise RuntimeError(err_msg) from None
        raise RuntimeError(err_msg) from exc

    updated = get_action(conn, action_id)
    assert updated is not None
    return updated


def cancel_action(conn: sqlite3.Connection, action_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM action_audit WHERE id = ?", (action_id,)).fetchone()
    if not row:
        raise KeyError(f"Action '{action_id}' not found")
    item = _row_to_dict(row)
    if item["status"] != "pending":
        raise ValueError(f"Action '{action_id}' is already {item['status']}")

    decided = _iso(_now_dt())
    take_pending(conn, action_id, "cancelled", decided)
    _log_action_heartbeat(
        conn,
        "ok",
        f"Cancelled ({item['speaker']}): {item['summary']}",
        {"action_id": action_id, "tool": item["tool"]},
    )
    conn.commit()
    updated = get_action(conn, action_id)
    assert updated is not None
    return updated
