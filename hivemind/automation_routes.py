"""Director automation API: drafts, simulation, and configured live execution."""
from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime

from fastapi import APIRouter, HTTPException, Request, Response

from automation_engine import RULE_ID, Conflict, simulate, validate_rule
from automation_imports import preview_import
from automation_runtime import allowed_rule, entity_catalog, execute_rule_now, resolve_allowed
from light_sweep import SweepStopped, public_plan, run_sweep

_ENTITY = re.compile(r"(?:person|device_tracker|binary_sensor|sensor)\.[a-z0-9_]{1,120}")


def _unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON field.")
        result[key] = value
    return result


def _invalid_constant(_):
    raise ValueError("Invalid JSON number.")


async def _body(request, required, optional=()):
    if request.headers.get("x-hivemind") != "1":
        raise HTTPException(403, "Automation request origin rejected.")
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise HTTPException(415, "Expected automation JSON.")
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 80 * 1024:
            raise HTTPException(413, "Automation input exceeds 80 KiB.")
        raw.extend(chunk)
    try:
        value = json.loads(raw, object_pairs_hook=_unique_pairs, parse_constant=_invalid_constant)
    except (ValueError, RecursionError):
        raise HTTPException(400, "Invalid automation JSON.") from None
    if not isinstance(value, dict) or not set(required) <= value.keys() <= set(required) | set(optional):
        raise HTTPException(422, "Unexpected automation fields.")
    return value


async def _store(call, *args, **kwargs):
    try:
        return await asyncio.to_thread(call, *args, **kwargs)
    except Conflict as exc:
        raise HTTPException(409, str(exc)) from None
    except KeyError:
        raise HTTPException(404, "Automation not found.") from None
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None


def _identifier(value):
    if not isinstance(value, str) or not RULE_ID.fullmatch(value):
        raise HTTPException(422, "Invalid automation ID.")
    return value


def _revision(value):
    if type(value) is not int or not 1 <= value <= 2**31 - 1:
        raise HTTPException(422, "Invalid automation revision.")
    return value


def router_for(get_store, *, allowed=frozenset(), runner_enabled=False,
               live_available=False, entity_provider=None, allowed_provider=None, apply_action=None,
               sweep_plan=(), sweep_approval=None, sweep_preflight=None, sweep_pulse=None):
    api = APIRouter(prefix="/api/automations")

    async def run(method, *args, **kwargs):
        return await _store(lambda: getattr(get_store(), method)(*args, **kwargs))

    async def _current_allowed():
        return await resolve_allowed(allowed_provider if allowed_provider is not None else allowed)

    @api.get("")
    async def index(response: Response):
        response.headers["Cache-Control"] = "no-store"
        if entity_provider is not None:
            try:
                entities = await entity_provider()
            except Exception:
                entities = entity_catalog(allowed)
        else:
            entities = entity_catalog(allowed)
        return {"rules": await run("list"), "live_available": bool(live_available),
                "runner_enabled": runner_enabled, "entities": entities}

    @api.post("")
    async def save(request: Request):
        data = await _body(request, {"rule"}, {"id", "revision"})
        edit = "id" in data or "revision" in data
        args = {"id": _identifier(data.get("id")), "revision": _revision(data.get("revision"))} if edit else {}
        return await run("save", data["rule"], **args)

    @api.post("/preview")
    async def preview(request: Request):
        data = await _body(request, {"rule", "at", "event"})
        event = data["event"]
        try:
            if not isinstance(data["at"], str) or len(data["at"]) > 42 or "T" not in data["at"]:
                raise ValueError
            at = datetime.fromisoformat(data["at"].replace("Z", "+00:00"))
            if not at.tzinfo or not 2000 <= at.year <= 2099 or not isinstance(event, dict):
                raise ValueError
            kind = event.get("kind")
            if kind not in ("manual", "schedule", "arrival", "departure", "sun", "motion", "sensor"):
                raise ValueError
            if kind in ("manual", "schedule"):
                if set(event) != {"kind"}:
                    raise ValueError
            elif kind in ("arrival", "departure"):
                if (
                    set(event) != {"kind", "entity"}
                    or not isinstance(event.get("entity"), str)
                    or not re.fullmatch(r"(?:person|device_tracker)\.[a-z0-9_]{1,120}", event["entity"])
                ):
                    raise ValueError
            elif kind == "sun":
                if set(event) != {"kind", "event"} or event.get("event") not in ("sunset", "sunrise"):
                    raise ValueError
            elif kind == "motion":
                if (
                    set(event) != {"kind", "entity", "state"}
                    or not isinstance(event.get("entity"), str)
                    or not re.fullmatch(r"binary_sensor\.[a-z0-9_]{1,120}", event["entity"])
                    or event.get("state") not in ("on", "off")
                ):
                    raise ValueError
            elif kind == "sensor":
                if (
                    set(event) != {"kind", "entity", "value"}
                    or not isinstance(event.get("entity"), str)
                    or not re.fullmatch(r"sensor\.[a-z0-9_]{1,120}", event["entity"])
                ):
                    raise ValueError
        except (ValueError, OverflowError):
            raise HTTPException(422, "Choose a valid example time and trigger.") from None
        try:
            return simulate(validate_rule(data["rule"]), at, event)
        except (ValueError, OverflowError) as exc:
            raise HTTPException(422, str(exc)) from None

    @api.post("/import")
    async def import_preview(request: Request):
        data = await _body(request, {"source", "text", "mapping"})
        try:
            result = await asyncio.to_thread(preview_import, data["source"], data["text"], data["mapping"])
            return {"rules": [validate_rule(r) for r in result["rules"]], "warnings": result["warnings"]}
        except (ValueError, RecursionError) as exc:
            raise HTTPException(422, str(exc)) from None

    @api.get("/light-sweep")
    async def sweep_preview(request: Request, response: Response):
        response.headers["Cache-Control"] = "no-store"
        return public_plan(sweep_plan, sweep_approval is not None)

    @api.post("/light-sweep")
    async def sweep_once(request: Request, response: Response):
        response.headers["Cache-Control"] = "no-store"
        data = await _body(request, {"code", "ready"})
        if not sweep_plan or sweep_approval is None or sweep_preflight is None or sweep_pulse is None:
            raise HTTPException(403, "Live sweep has not been configured.")
        if request.url.scheme != "https" or request.headers.get("origin") != f"https://{request.url.netloc}":
            raise HTTPException(403, "Open Director from its trusted HTTPS address.")
        if data["ready"] is not True:
            raise HTTPException(422, "Confirm everyone is ready before running the sweep.")
        await _store(get_store)  # Enforce the dedicated private database invariant before issuing any claim.
        if not await asyncio.to_thread(sweep_approval.consume, data["code"]):
            raise HTTPException(403, "Approval code is invalid, expired or already used.")
        try:
            completed = await run_sweep(sweep_plan, sweep_preflight, sweep_pulse)
        except SweepStopped as exc:
            if not exc.completed:
                detail = "Sweep not verified. Check device readiness and the ground floor before retrying."
            else:
                detail = f"Sweep stopped after {exc.completed} confirmed floor command(s). Check the lights."
            raise HTTPException(409, detail) from None
        return {"completed": completed}

    @api.post("/pause-all")
    async def pause_all(request: Request):
        data = await _body(request, {"confirm"})
        if data["confirm"] is not True:
            raise HTTPException(422, "Confirm that all live rules should pause.")
        return {"paused": await run("pause_all")}

    @api.post("/{rule_id}/enabled")
    async def enable(rule_id: str, request: Request):
        data = await _body(request, {"enabled", "revision"})
        desired = data["enabled"]
        if type(desired) is not bool:
            raise HTTPException(422, "Choose whether this automation is enabled.")
        ident = _identifier(rule_id)
        rev = _revision(data["revision"])
        if desired:
            if not live_available:
                raise HTTPException(403, "Live activation requires an authorized host operator.")
            saved = await run("get", ident)
            if saved["trigger"]["kind"] == "manual":
                raise HTTPException(422, "One-tap manual automations run on demand and cannot be armed in the background.")
            current_allowed = await _current_allowed()
            if not allowed_rule(saved, current_allowed):
                raise HTTPException(422, "One or more devices in this automation are not currently available.")
        return await run("set_enabled", ident, rev, desired)

    @api.post("/{rule_id}/run")
    async def run_now(rule_id: str, request: Request):
        data = await _body(request, {"confirm", "revision"})
        if not live_available or apply_action is None:
            raise HTTPException(403, "Live execution is disabled on this host.")
        if data["confirm"] is not True:
            raise HTTPException(422, "Confirm before running this automation.")
        ident = _identifier(rule_id)
        rev = _revision(data["revision"])
        try:
            return await execute_rule_now(
                get_store(), ident, rev,
                allowed_provider if allowed_provider is not None else allowed,
                apply_action,
            )
        except Conflict as exc:
            raise HTTPException(409, str(exc)) from None
        except KeyError:
            raise HTTPException(404, "Automation not found.") from None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None

    @api.get("/{rule_id}/history")
    async def history(rule_id: str, response: Response):
        response.headers["Cache-Control"] = "no-store"
        return {"runs": await run("history", _identifier(rule_id))}

    @api.delete("/{rule_id}")
    async def delete(rule_id: str, request: Request):
        data = await _body(request, {"revision"})
        await run("delete", _identifier(rule_id), _revision(data["revision"]))
        return {"ok": True}

    return api
