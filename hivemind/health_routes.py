"""Private household Health endpoints. No generic portal incident or automation integration."""
from __future__ import annotations

import asyncio
import csv
import hashlib
import io
import json
import re
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from fastapi.routing import APIRoute

from health_credentials import LinkConflict
from health_providers import ProviderReconnectRequired

COOKIE = "__Host-HivemindHealth"
LAN_COOKIE = "HivemindHealthProfile"
PROVIDERS = {
    "withings": ("account.withings.com", "/oauth2_user/authorize2"),
    "google": ("accounts.google.com", "/o/oauth2/v2/auth"),
}
PROVIDER_KINDS = {"withings": {"weight","blood_pressure","temperature"}, "google": {"sleep"}}
COLUMNS = ("kind","timestamp","value","secondary","pulse")
MAX_CSV = 100 * 1024
MAX_IMPORT = 500
KINDS = {"weight", "blood_pressure", "temperature", "sleep", "resting_heart_rate", "steps"}


class HealthPrivacy:
    """Never cache or forward referrers from sensitive screens or callbacks."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = scope.get("path","")
        if scope["type"] != "http" or not (path.startswith("/api/health/") or path.startswith("/health-auth/")):
            return await self.app(scope, receive, send)
        async def send_private(message):
            if message["type"] == "http.response.start":
                private = {b"cache-control":b"no-store, private",b"referrer-policy":b"no-referrer",
                           b"x-robots-tag":b"noindex, nofollow",b"x-content-type-options":b"nosniff"}
                headers = [(k,v) for k,v in message.get("headers",[]) if k.lower() not in private]
                message = {**message, "headers":[*headers,*private.items()]}
            await send(message)
        return await self.app(scope, receive, send_private)


class HealthRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()
        async def private(request):
            try:
                return await handler(request)
            except HTTPException:
                raise
            except LinkConflict as exc:
                raise HTTPException(409,str(exc)) from None
            except PermissionError:
                raise HTTPException(403,"That profile is not shared with you.") from None
            except Exception:
                # Do not let provider payload, callback URL or account details enter shared incidents.
                raise HTTPException(503,"Health couldn't complete that request. Try again.") from None
        return private


def trusted_origin(raw):
    try:
        parts = urlsplit(raw)
        if (parts.scheme != "https" or not parts.hostname or parts.username or parts.password
                or parts.path or parts.query or parts.fragment or parts.port == 0
                or parts.netloc.lower() != raw.removeprefix("https://").lower()
                or not re.fullmatch(r"[a-zA-Z0-9.-]+",parts.hostname)):
            return ""
        return "https://" + parts.netloc.lower()
    except (ValueError,TypeError):
        return ""


def _pairs(entries):
    data = {}
    for key,value in entries:
        if key in data:
            raise ValueError
        data[key] = value
    return data


def _nonfinite(_):
    raise ValueError


async def _body(request, fields, limit=4096):
    if request.headers.get("x-hivemind") != "1":
        raise HTTPException(403,"Health request origin rejected.")
    if request.headers.get("content-type","").split(";",1)[0].strip().lower() != "application/json":
        raise HTTPException(415,"Expected Health JSON.")
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw)+len(chunk)>limit:
            raise HTTPException(413,"Health request is too large.")
        raw.extend(chunk)
    try:
        body = json.loads(raw,object_pairs_hook=_pairs,parse_constant=_nonfinite)
    except (ValueError,RecursionError):
        raise HTTPException(400,"Invalid Health JSON.") from None
    if not isinstance(body,dict) or body.keys()!=set(fields):
        raise HTTPException(422,"Unexpected Health request fields.")
    return body


def _parse_csv_timestamp(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        raise ValueError("Missing date")
    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=ZoneInfo("Europe/Amsterdam"))
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds")


def import_rows(text, validate):
    if not isinstance(text,str) or len(text.encode("utf-8",errors="replace"))>MAX_CSV:
        raise HTTPException(413,"Choose a CSV of 100 KiB or less.")
    try:
        entries=csv.reader(io.StringIO(text.removeprefix("\ufeff")),strict=True)
        header = tuple(next(entries,[]))
        if header == COLUMNS:
            result=[]
            for index,row in enumerate(entries,2):
                if index>MAX_IMPORT+1:
                    raise HTTPException(422,"Import up to 500 rows at a time.")
                try:
                    kind,at,value,secondary,pulse=row
                    record={"kind":kind,"timestamp":at,"value":float(value),"source":"file"}
                    if secondary:
                        record["secondary"]=float(secondary)
                    if pulse:
                        record["pulse"]=float(pulse)
                    validate(record)
                except (ValueError,OverflowError,TypeError):
                    raise HTTPException(422,f"Check the timestamp, metric, or value on CSV row {index}.") from None
                result.append(record)
            if not result:
                raise HTTPException(422,"The CSV doesn't contain readings.")
            return result

        norm = [h.strip().lower() for h in header]
        date_idx = next((i for i, h in enumerate(norm) if h in {"date", "timestamp", "time"}), None)
        weight_kg_idx = next((i for i, h in enumerate(norm) if h in {"weight (kg)", "weight"}), None)
        weight_lb_idx = next((i for i, h in enumerate(norm) if h in {"weight (lb)", "weight (lbs)"}), None)
        sys_idx = next((i for i, h in enumerate(norm) if h.startswith("systolic")), None)
        dia_idx = next((i for i, h in enumerate(norm) if h.startswith("diastolic")), None)
        hr_idx = next((i for i, h in enumerate(norm) if h in {"heart rate", "pulse", "heart rate (bpm)"}), None)
        temp_c_idx = next((i for i, h in enumerate(norm) if h in {"temperature (c)", "temperature (°c)", "body temperature"}), None)

        has_withings = date_idx is not None and (
            weight_kg_idx is not None or weight_lb_idx is not None
            or (sys_idx is not None and dia_idx is not None)
            or temp_c_idx is not None
        )
        if not has_withings:
            raise HTTPException(422,"Use columns: kind,timestamp,value,secondary,pulse (or upload a Withings weight/BP CSV export).")

        result = []
        for index, row in enumerate(entries, 2):
            if index > MAX_IMPORT + 1:
                raise HTTPException(422, "Import up to 500 rows at a time.")
            if not any(cell.strip() for cell in row):
                continue
            try:
                stamp = _parse_csv_timestamp(row[date_idx])
                if weight_kg_idx is not None and row[weight_kg_idx].strip():
                    rec = {"kind": "weight", "timestamp": stamp, "value": round(float(row[weight_kg_idx]), 2), "source": "withings"}
                    validate(rec)
                    result.append(rec)
                elif weight_lb_idx is not None and row[weight_lb_idx].strip():
                    rec = {"kind": "weight", "timestamp": stamp, "value": round(float(row[weight_lb_idx]) * 0.45359237, 2), "source": "withings"}
                    validate(rec)
                    result.append(rec)
                elif sys_idx is not None and dia_idx is not None and row[sys_idx].strip() and row[dia_idx].strip():
                    rec = {"kind": "blood_pressure", "timestamp": stamp, "value": round(float(row[sys_idx])), "secondary": round(float(row[dia_idx])), "source": "withings"}
                    if hr_idx is not None and hr_idx < len(row) and row[hr_idx].strip():
                        rec["pulse"] = round(float(row[hr_idx]))
                    validate(rec)
                    result.append(rec)
                elif temp_c_idx is not None and row[temp_c_idx].strip():
                    rec = {"kind": "temperature", "timestamp": stamp, "value": round(float(row[temp_c_idx]), 2), "source": "withings"}
                    validate(rec)
                    result.append(rec)
            except (ValueError, OverflowError, TypeError, IndexError):
                raise HTTPException(422, f"Check the date or measurement on CSV row {index}.") from None
        if not result:
            raise HTTPException(422, "The CSV doesn't contain readings.")
        return result
    except csv.Error:
        raise HTTPException(422,"The CSV couldn't be read.") from None


def _iso(stamp):
    return datetime.fromtimestamp(stamp,timezone.utc).isoformat() if stamp is not None else None


def health_router(get_store, *, origin="", get_credentials=None, providers=None, lan_mode=False, ha_sync=None):
    from health_store import MAX_BATCH, validate_record

    router = APIRouter(route_class=HealthRoute)
    origin = trusted_origin(origin)
    lan_enabled = bool(lan_mode and get_store is not None)
    def _valid_provider(name, p):
        if name not in PROVIDERS or get_credentials is None:
            return False
        if origin:
            return p.redirect_uri == origin + "/health-auth/" + name
        if lan_enabled and isinstance(getattr(p, "redirect_uri", None), str):
            u = urlsplit(p.redirect_uri)
            return u.scheme in ("http", "https") and bool(u.netloc) and u.path == "/health-auth/" + name
        return False
    providers = {name: p for name, p in (providers or {}).items() if _valid_provider(name, p)}

    def is_origin(request, mutation=False):
        actual = f"{request.url.scheme}://{request.url.netloc.lower()}"
        if lan_enabled:
            if request.url.scheme not in ("http", "https"):
                return False
            if not mutation:
                return True
            req_origin = request.headers.get("origin", "").lower()
            return (not req_origin) or req_origin == actual
        return bool(origin and origin==actual and (not mutation or request.headers.get("origin","").lower()==origin))

    async def identity(request, *, optional=False, mutation=False):
        if not is_origin(request,mutation):
            if optional:
                return None
            raise HTTPException(403,"Open Health from its trusted HTTPS address.")
        if lan_enabled:
            profiles = await asyncio.to_thread(lambda: get_store().ensure_lan_profiles())
            wanted = request.cookies.get(LAN_COOKIE, "")
            return next((p for p in profiles if p["id"] == wanted), profiles[0])
        token = request.cookies.get(COOKIE,"")
        profile = await asyncio.to_thread(lambda:get_store().authenticate(token)) if token else None
        if not profile and not optional:
            raise HTTPException(401,"Sign in to Health first.")
        return profile

    async def action(request,fields,limit=4096):
        profile=await identity(request,mutation=True)
        return profile["id"],await _body(request,fields,limit)

    async def update(method,*args):
        try:
            return await asyncio.to_thread(lambda:getattr(get_store(),method)(*args))
        except ValueError:
            raise HTTPException(422,"Check the Health fields and try again.") from None

    @router.get("/api/health/session")
    async def session(request: Request):
        if not is_origin(request):
            return {"available":False,"profile":None}
        me=await identity(request,optional=True)
        if me is None:
            return {"available":True,"profile":None}
        owner=me["id"]
        links=await asyncio.to_thread(lambda:get_credentials().statuses(owner)) if get_credentials else {}
        payload = {
            "available":True,
            "profile":me,
            "subjects":await update("subjects",owner),
            "peers":await update("peers",owner),
            "providers":{name:{"available":name in providers,"connected":name in links,
                               "last_sync":_iso(links.get(name))} for name in PROVIDERS},
        }
        payload["ha_sync_available"] = ha_sync is not None
        if lan_enabled:
            payload["lan_mode"] = True
            payload["profiles"] = await asyncio.to_thread(lambda: get_store().ensure_lan_profiles())
        return payload

    @router.post("/api/health/ha-sync")
    async def sync_from_ha(request: Request):
        me = await identity(request, mutation=True)
        await _body(request, set())
        if ha_sync is None:
            raise HTTPException(404, "Home Assistant health sync is not enabled.")
        rows = await ha_sync(me["username"])
        if not rows:
            return {"found": 0, "added": 0}
        res = await update("insert", me["id"], rows)
        return {"found": len(rows), "added": res["added"]}

    @router.post("/api/health/profile")
    async def switch_lan_profile(request: Request, response: Response):
        if not lan_enabled:
            raise HTTPException(404, "Profile switching is unavailable.")
        if not is_origin(request, True):
            raise HTTPException(403, "Health request origin rejected.")
        body = await _body(request, {"profile_id"})
        profiles = await asyncio.to_thread(lambda: get_store().ensure_lan_profiles())
        chosen = next((p for p in profiles if p["id"] == body["profile_id"]), None)
        if chosen is None:
            raise HTTPException(404, "Health profile not found.")
        response.set_cookie(
            LAN_COOKIE, chosen["id"], max_age=365 * 86400,
            secure=(request.url.scheme == "https"), httponly=True, samesite="lax", path="/",
        )
        return {"ok": True, "profile": chosen}

    @router.post("/api/health/enroll")
    async def enroll(request: Request, response: Response):
        if not is_origin(request,True):
            raise HTTPException(403,"Open Health from its trusted HTTPS address.")
        body=await _body(request,{"invite","password"})
        if await identity(request,optional=True):
            raise HTTPException(409,"Sign out of your other Health profile first.")
        peer=request.client.host if request.client else "local"
        token=await update("redeem_invite",body["invite"],body["password"],peer)
        if not token:
            raise HTTPException(400,"This Health invitation is unavailable. Use an unused invitation or sign in.")
        response.set_cookie(COOKIE,token,max_age=8*3600,secure=True,httponly=True,samesite="strict",path="/")
        return {"ok":True}

    @router.post("/api/health/login")
    async def login(request: Request, response: Response):
        if not is_origin(request,True):
            raise HTTPException(403,"Open Health from its trusted HTTPS address.")
        body=await _body(request,{"username","password"})
        peer=request.client.host if request.client else "local"
        token=await update("login",body["username"],body["password"],peer)
        if not token:
            raise HTTPException(401,"Couldn't sign in. Check your details or try later.")
        old=request.cookies.get(COOKIE)
        if old:
            await update("logout",old)
        response.set_cookie(COOKIE,token,max_age=8*3600,secure=True,httponly=True,samesite="strict",path="/")
        # Provider callback needs top-level same-origin recovery; request intent changes SameSite to Lax before redirect.
        return {"ok":True}

    @router.post("/api/health/logout")
    async def logout(request: Request,response: Response):
        await action(request,set())
        await update("logout",request.cookies.get(COOKIE,""))
        response.delete_cookie(COOKIE,path="/",secure=True,httponly=True,samesite="lax")
        return {"ok":True}

    @router.get("/api/health/records")
    async def records(request: Request,subject: str|None=None,days: str="30"):
        me=await identity(request)
        if days not in {"7","30","90"}:
            raise HTTPException(422,"Choose a 7, 30 or 90 day window.")
        return {"records":await update("read",me["id"],subject or me["id"],int(days))}

    @router.post("/api/health/records")
    async def manual_record(request: Request):
        owner,body=await action(request,{"kind","timestamp","value","secondary","pulse"})
        row={key:value for key,value in body.items() if key not in {"secondary","pulse"} or value is not None}
        return await update("insert",owner,[{**row,"source":"manual"}])

    @router.post("/api/health/import")
    async def import_csv(request: Request):
        owner,body=await action(request,{"text","commit"},limit=2*MAX_CSV+1024)
        if type(body["commit"]) is not bool:
            raise HTTPException(422,"Choose whether to import the preview.")
        rows=await asyncio.to_thread(import_rows,body["text"],validate_record)
        if not body["commit"]:
            return {"count":len(rows),"kinds":sorted({r["kind"] for r in rows})}
        return await update("insert",owner,rows)

    @router.get("/api/health/export")
    async def export(request: Request):
        me=await identity(request)
        rows=await update("export",me["id"])
        buf=io.StringIO()
        out=csv.DictWriter(buf,fieldnames=(*COLUMNS,"source"),extrasaction="ignore")
        out.writeheader()
        out.writerows(rows)
        return Response(buf.getvalue(),media_type="text/csv",headers={
            "Content-Disposition":'attachment; filename="hivemind-health.csv"'})

    @router.delete("/api/health/records")
    async def delete(request: Request):
        owner,body=await action(request,{"confirm"})
        if body["confirm"] is not True:
            raise HTTPException(422,"Confirm deletion of your saved readings.")
        custody=await asyncio.to_thread(get_credentials) if get_credentials else None
        with custody.exclusive() if custody else nullcontext():
            if custody:
                await asyncio.to_thread(custody.disconnect,owner)
            deleted=await update("delete",owner)
        return {"deleted":deleted}

    @router.post("/api/health/share")
    async def share(request: Request):
        owner,body=await action(request,{"peer_id","kinds"})
        kinds=body["kinds"]
        if not isinstance(kinds,list) or len(kinds)>len(KINDS) or any(
                not isinstance(kind,str) or kind not in KINDS for kind in kinds):
            raise HTTPException(422,"Choose which metrics to share.")
        await update("set_share",owner,body["peer_id"],kinds)
        return {"ok":True}

    async def configured(name):
        if name not in providers or get_credentials is None:
            raise HTTPException(404,"That Health connection isn't configured.")
        return providers[name],await asyncio.to_thread(get_credentials)

    @router.post("/api/health/{name}/connect")
    async def connect(request: Request,response: Response,name: str):
        owner,_=await action(request,set())
        provider,custody=await configured(name)
        token=(request.cookies.get(LAN_COOKIE) or owner) if lan_enabled else request.cookies[COOKIE]
        state,challenge=await asyncio.to_thread(custody.begin,owner,name,token,provider.uses_pkce)
        url=provider.authorize_url(state,challenge)
        parts=urlsplit(url)
        if parts.scheme!="https" or (parts.netloc,parts.path)!=PROVIDERS[name] or parts.fragment:
            raise HTTPException(503,"That provider link couldn't be verified.")
        if lan_enabled:
            response.set_cookie(LAN_COOKIE,owner,max_age=365*86400,secure=(request.url.scheme=="https"),httponly=True,samesite="lax",path="/")
        else:
            response.set_cookie(COOKIE,token,secure=True,httponly=True,samesite="lax",path="/")
        return {"url":url}

    @router.get("/health-auth/{name}",include_in_schema=False)
    async def callback(request: Request,name: str):
        done=RedirectResponse("/#health",status_code=303)
        if not is_origin(request) or name not in providers:
            return done
        me=await identity(request,optional=True)
        if not me:
            return done
        token=(request.cookies.get(LAN_COOKIE) or me["id"]) if lan_enabled else request.cookies[COOKIE]
        if lan_enabled:
            done.set_cookie(LAN_COOKIE,me["id"],max_age=365*86400,secure=(request.url.scheme=="https"),httponly=True,samesite="lax",path="/")
        else:
            done.set_cookie(COOKIE,token,secure=True,httponly=True,samesite="strict",path="/")
        states=request.query_params.getlist("state")
        codes=request.query_params.getlist("code")
        if len(states)!=1 or not re.fullmatch(r"[A-Za-z0-9_-]{43}",states[0]):
            return done
        provider,custody=await configured(name)
        try:
            with custody.exclusive():
                valid,verifier=await asyncio.to_thread(custody.claim,me["id"],name,token,states[0])
                if valid and len(codes)==1 and 1<=len(codes[0])<=2048 and "error" not in request.query_params:
                    tokens=await provider.exchange(codes[0],verifier)
                    await asyncio.to_thread(custody.link,me["id"],name,tokens)
        except Exception:
            pass  # No callback codes, error fields or vendor URL echoed into browser or logs.
        return done

    @router.post("/api/health/{name}/sync")
    async def sync(request: Request,name: str):
        owner,_=await action(request,set())
        provider,custody=await configured(name)
        with custody.exclusive():
            item=await asyncio.to_thread(custody.get,owner,name)
            if not item:
                raise HTTPException(409,"Connect your provider account before syncing.")
            tokens,last=item
            now=datetime.now(timezone.utc)
            if last is not None and now.timestamp()-last<60:
                raise HTTPException(429,"Wait a minute before syncing again.")
            try:
                refreshed=await provider.refresh(tokens)
            except ProviderReconnectRequired:
                # The grant can no longer be used. Keep readings and the permanent
                # account binding; remove only this owner's unusable credential link.
                await asyncio.to_thread(custody.disconnect,owner,name)
                raise HTTPException(410,"Google Health needs to be reconnected. Saved readings were kept.") from None
            if refreshed.get("account_id")!=tokens["account_id"]:
                raise HTTPException(409,"The provider account changed. Reconnect before syncing.")
            # Persist rotated secrets before reading; do not mark a failed fetch up to date.
            await asyncio.to_thread(custody.link,owner,name,refreshed)
            since=now-timedelta(days=30) if last is None else max(now-timedelta(days=90),
                                        datetime.fromtimestamp(last,timezone.utc)-timedelta(days=7))
            rows=await provider.fetch(refreshed,since)
            if not isinstance(rows,list) or len(rows)>MAX_BATCH:
                raise HTTPException(503,"The provider returned an unsupported data batch.")
            mapped=[]
            for row in rows:
                if (not isinstance(row,dict) or row.get("source")!=name
                        or row.get("kind") not in PROVIDER_KINDS[name]
                        or not isinstance(row.get("external_id"),str)):
                    raise HTTPException(503,"The provider readings couldn't be attributed.")
                stable=hashlib.sha256((refreshed["account_id"]+"\0"+row["external_id"]).encode()).hexdigest()
                mapped.append({**row,"external_id":stable})
            counts=await update("insert",owner,mapped)
            await asyncio.to_thread(custody.link,owner,name,refreshed,synced=True)
        return counts

    @router.post("/api/health/{name}/disconnect")
    async def disconnect(request: Request,name: str):
        owner,body=await action(request,{"confirm"})
        if body["confirm"] is not True:
            raise HTTPException(422,"Confirm disconnecting this account.")
        if name not in PROVIDERS or not get_credentials:
            raise HTTPException(404,"That Health connection isn't available.")
        custody=await asyncio.to_thread(get_credentials)
        with custody.exclusive():
            await asyncio.to_thread(custody.disconnect,owner,name)
        return {"ok":True}

    return router
