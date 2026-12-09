"""Portal-facing Scene Studio. The browser marker mitigates CSRF, not user access."""
from __future__ import annotations

import asyncio
import sqlite3

from fastapi import APIRouter, HTTPException, Request, Response

import scene_studio as studio


def router_for(get_store, catalog, write_light, *, apply_enabled=False):
    router = APIRouter(prefix="/api/scene-studio")
    applier = studio.Applier(catalog, write_light)

    async def local(operation, *args):
        def run():
            return getattr(get_store(), operation)(*args)
        try:
            return await asyncio.to_thread(run)
        except (OSError, sqlite3.Error):
            raise studio.StudioError("The scene store is unavailable.", 503) from None

    async def action(request, response, kind):
        response.headers["Cache-Control"] = "no-store"
        if request.headers.get("x-hivemind") != "1":
            raise HTTPException(403, "Scene request origin rejected.", headers={"Cache-Control": "no-store"})
        if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
            raise HTTPException(415, "Expected scene JSON.", headers={"Cache-Control": "no-store"})
        try:
            if kind == "apply" and not apply_enabled:
                raise studio.StudioError("Live scene application is off on this Director. Preview and save still work.", 403)
            payload = await studio.parse_body(request.stream())
            if kind == "save":
                # Import/save only inert data; no upstream call or equipment write.
                return {"recipe": await local("save", studio.recipe(payload))}
            ref, revision = studio.reference(payload)
            if kind == "delete":
                await local("delete", ref, revision)
                return {"ok": True}
            async def load(ref, revision):
                return await local("get", ref, revision)
            return await applier.apply(load, ref, revision)
        except studio.StudioError as exc:
            raise HTTPException(exc.status, str(exc), headers={"Cache-Control": "no-store"}) from None

    @router.get("")
    async def list_scenes(response: Response):
        response.headers["Cache-Control"] = "no-store"
        try:
            recipes, rooms = await asyncio.gather(local("list"), catalog())
        except studio.StudioError as exc:
            raise HTTPException(exc.status, str(exc), headers={"Cache-Control": "no-store"}) from None
        return {"available": rooms is not None, "rooms": rooms or [], "recipes": recipes,
                "apply_enabled": bool(apply_enabled)}

    @router.post("/save")
    async def save(request: Request, response: Response):
        return await action(request, response, "save")

    @router.post("/delete")
    async def delete(request: Request, response: Response):
        return await action(request, response, "delete")

    @router.post("/apply")
    async def apply(request: Request, response: Response):
        return await action(request, response, "apply")

    return router
