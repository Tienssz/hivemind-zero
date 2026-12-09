"""Read-only, account-verified connectors. No persistence or local profile selection."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import hmac
import json
import re
from urllib.parse import urlencode, urlsplit

UTC = timezone.utc
WITHINGS_AUTHORIZE = "https://account.withings.com/oauth2_user/authorize2"
WITHINGS_TOKEN = "https://wbsapi.withings.net/v2/oauth2"
WITHINGS_MEASURE = "https://wbsapi.withings.net/measure"
WITHINGS_SCOPE = "user.metrics"
GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN = "https://oauth2.googleapis.com/token"
GOOGLE_IDENTITY = "https://health.googleapis.com/v4/users/me/identity"
GOOGLE_SLEEP = "https://health.googleapis.com/v4/users/me/dataTypes/sleep/dataPoints:reconcile"
GOOGLE_SCOPE = "https://www.googleapis.com/auth/googlehealth.sleep.readonly"
MAX_BODY = 512 * 1024
MAX_PAGES = 6
MAX_ITEMS_PER_PAGE = 1000
MAX_RECORDS = 1000
MAX_LOOKBACK = timedelta(days=366)
OPAQUE = re.compile(r"[A-Za-z0-9._~+/\-=]{1,2048}")
PKCE_CHALLENGE = re.compile(r"[A-Za-z0-9_-]{43}")
PKCE_VERIFIER = re.compile(r"[A-Za-z0-9._~-]{43,128}")
GOOGLE_ACCOUNT = re.compile(r"[A-Za-z0-9_-]{1,128}")
GOOGLE_POINT = re.compile(r"users/([A-Za-z0-9_-]{1,128})/dataTypes/sleep/dataPoints/([A-Za-z0-9._-]{1,120})")
RFC3339 = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)", re.ASCII)


class ProviderError(ValueError):
    """Fixed, safe operator-facing messages. Never include remote response text."""


class ProviderUnauthorized(ProviderError):
    """Bearer permission failed. Caller may reconnect or refresh, not try another account."""


class ProviderReconnectRequired(ProviderError):
    """The provider explicitly rejected a saved refresh grant."""


async def _response_json(response, limit=MAX_BODY):
    if response.headers.get("content-encoding", "identity").lower() != "identity":
        raise ProviderError("Provider returned unsupported content encoding.")
    length = response.headers.get("content-length")
    if length is not None and _unsigned(length,maximum=limit) is None:
        raise ProviderError("Provider response exceeded the size limit.")
    raw = bytearray()
    async for chunk in response.aiter_raw(chunk_size=min(8192,limit+1)):
        if len(raw) + len(chunk) > limit:
            raise ProviderError("Provider response exceeded the size limit.")
        raw.extend(chunk)
    return _dict(json.loads(raw, object_pairs_hook=_json_pairs, parse_constant=_reject_json_constant))


def _opaque(value, name):
    if not isinstance(value, str) or not OPAQUE.fullmatch(value):
        raise ProviderError(f"Invalid {name}.")
    return value


def _unsigned(value, *, maximum=10**20-1):
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,20}", value):
        value = int(value)
    return value if type(value) is int and 0 <= value <= maximum else None


def _withings_id(value):
    n = _unsigned(value)
    if not n:
        raise ProviderError("Withings account identity could not be verified.")
    return str(n)


def _google_id(value):
    if not isinstance(value, str) or not GOOGLE_ACCOUNT.fullmatch(value) or value == "me":
        raise ProviderError("Google Health account identity could not be verified.")
    return value


def _account(tokens, validate):
    if not isinstance(tokens, dict):
        raise ProviderError("Invalid stored provider credentials.")
    return validate(tokens.get("account_id"))


def _assert_same(expected, returned):
    if not hmac.compare_digest(expected, returned):
        raise ProviderError("Provider account changed. Reconnect using the original account.")


def _ttl(value):
    n = _unsigned(value, maximum=86400)
    if not n:
        raise ProviderError("Provider did not return a valid access-token lifetime.")
    return n


def _check_scope(returned, expected, *, required):
    if returned is None and not required:
        return
    if not isinstance(returned, str) or len(returned) > 1024 or set(re.split(r"[\s,]+", returned.strip())) != {expected}:
        raise ProviderError("The provider did not grant the requested read scope.")


def _verify_bearer(data):
    value = data.get("token_type")
    if not isinstance(value, str) or value.lower() != "bearer":
        raise ProviderError("Provider did not return bearer credentials.")


def _dict(value):
    if not isinstance(value, dict):
        raise ProviderError("Provider did not return a usable response.")
    return value


def _json_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def _reject_json_constant(_):
    raise ValueError


async def _http_json(method, url, *, bearer=None, form=None, params=None):
    """Query only endpoints chosen by the provider class. No retries or redirects."""
    try:
        import httpx

        async def request():
            headers = {"Accept":"application/json","Accept-Encoding":"identity"}
            if bearer is not None:
                headers["Authorization"] = "Bearer " + _opaque(bearer,"access token")
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(5.0, connect=3.0, pool=2.0),
                follow_redirects=False, trust_env=False,
            ) as client:
                async with client.stream(method,url,headers=headers,data=form,params=params) as response:
                    if response.status_code in (401,403):
                        raise ProviderUnauthorized("Provider permission expired or was denied.")
                    if response.status_code == 429:
                        raise ProviderError("Provider rate limit reached. Try again later.")
                    if response.status_code != 200:
                        # Accept only Google's structured, documented invalid_grant for a
                        # refresh. Never echo a description or clear credentials for a
                        # generic provider/proxy/transport failure.
                        if (response.status_code == 400 and method == "POST" and url == GOOGLE_TOKEN
                                and form and form.get("grant_type") == "refresh_token"):
                            error = await _response_json(response, 4096)
                            if error.get("error") == "invalid_grant":
                                raise ProviderReconnectRequired("Google Health needs fresh consent.")
                        raise ProviderError("Provider did not accept the request.")
                    return await _response_json(response)

        return await asyncio.wait_for(request(), timeout=8.0)
    except ProviderError:
        raise
    except Exception:
        raise ProviderError("Provider response could not be verified.") from None


def _withings_body(value):
    if type(value.get("status")) is not int or value["status"] != 0:
        if type(value.get("status")) is int and value["status"] == 401:
            raise ProviderUnauthorized("Withings permission expired or was denied.")
        raise ProviderError("Withings rejected the request.")
    return _dict(value.get("body"))


def _bounds(since):
    end = datetime.now(UTC).replace(microsecond=0)
    if not isinstance(since, datetime) or since.utcoffset() is None:
        raise ProviderError("History start must include a time zone.")
    start = since.astimezone(UTC).replace(microsecond=0)
    if not end - MAX_LOOKBACK <= start < end:
        raise ProviderError("Choose a history range within the past 366 days.")
    return start,end


def _items(payload, key, *, optional=False):
    data = payload.get(key, [] if optional else None)
    if not isinstance(data,list) or len(data) > MAX_ITEMS_PER_PAGE:
        raise ProviderError("Provider page exceeded its record limit or was invalid.")
    return data


def _number(measure, low, high):
    value, unit = measure.get("value"), measure.get("unit")
    if type(value) is not int or type(unit) is not int or not -8 <= unit <= 3 or abs(value) > 10**12:
        return None
    scaled = round(value * 10.0**unit,8)
    return scaled if low <= scaled <= high else None


def _record(kind, stamp, value, source, external_id, **kwargs):
    return {"kind":kind,"timestamp":stamp.isoformat(),"value":value,
            "source":source,"external_id":external_id,**kwargs}


def _withings_records(group, account):
    if not isinstance(group,dict):
        return []
    if "userid" in group:
        _assert_same(account,_withings_id(group["userid"]))
    if type(group.get("attrib")) is not int or group["attrib"] not in (0,2,8):
        return []  # Not attributed with confidence to the authorized user.
    if type(group.get("category")) is not int or group["category"] != 1:
        return []  # Never import user goals.
    record_id = _unsigned(group.get("grpid"))
    seconds = _unsigned(group.get("date"), maximum=253402300799)
    measures = group.get("measures")
    if not record_id or not seconds or not isinstance(measures,list) or len(measures)>64:
        return []
    stamp = datetime.fromtimestamp(seconds,UTC)
    by_type = {}
    duplicates = set()
    for m in measures:
        if not isinstance(m,dict) or type(m.get("type")) is not int:
            continue
        if m["type"] in by_type:
            duplicates.add(m["type"])
        by_type[m["type"]] = m

    def get(code, low, high):
        return None if code in duplicates else _number(by_type.get(code,{}),low,high)

    output = []
    weight = get(1,1,750)
    if weight is not None:
        output.append(_record("weight",stamp,weight,"withings",f"weight:{record_id}"))
    temperature = get(71,20,50)
    if temperature is not None:
        output.append(_record("temperature",stamp,temperature,"withings",f"temperature:{record_id}"))
    systolic, diastolic = get(10,20,350), get(9,10,250)
    if systolic is not None and diastolic is not None and systolic > diastolic:
        pulse = get(11,10,350)
        optional = {"pulse":pulse} if pulse is not None else {}
        output.append(_record("blood_pressure",stamp,systolic,"withings",f"blood_pressure:{record_id}",
                              secondary=diastolic,**optional))
    return output


def _instant(value):
    if not isinstance(value,str) or not RFC3339.fullmatch(value):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z","+00:00")).astimezone(UTC)
    except (ValueError,OverflowError):
        return None


def _sleep_record(item, account):
    if not isinstance(item,dict) or not isinstance(item.get("name"),str):
        return None
    match = GOOGLE_POINT.fullmatch(item["name"])
    if match is None:
        return None
    if match[1] != "me":
        _assert_same(account,match[1])
    sleep = item.get("sleep")
    if not isinstance(sleep,dict):
        return None
    interval, summary = sleep.get("interval"), sleep.get("summary")
    if not isinstance(interval,dict) or not isinstance(summary,dict):
        return None
    metadata = sleep.get("metadata")
    if isinstance(metadata,dict) and metadata.get("processed") is False:
        return None
    start, end = _instant(interval.get("startTime")), _instant(interval.get("endTime"))
    minutes = _unsigned(summary.get("minutesAsleep"), maximum=1440)
    if start is None or end is None or not minutes:
        return None
    duration = (end - start).total_seconds() / 60
    if not 0 < duration <= 1440 or minutes > duration + 1:
        return None
    return _record("sleep",end,minutes,"google",f"sleep:{match[2]}")


def _append(records, entry, start, end):
    stamp = _instant(entry["timestamp"])
    if stamp is None or not start <= stamp <= end:
        return
    key = entry["external_id"]
    previous = records.get(key)
    if previous is not None and previous != entry:
        raise ProviderError("Provider returned conflicting records for one source ID.")
    records[key] = entry
    if len(records) > MAX_RECORDS:
        raise ProviderError("Provider history exceeds the record limit. Choose a shorter date range.")


@dataclass(frozen=True)
class Withings:
    client_id: str = field(repr=False)
    client_secret: str = field(repr=False)
    redirect_uri: str
    uses_pkce = False

    def authorize_url(self, state, challenge=None):
        return WITHINGS_AUTHORIZE + "?" + urlencode({
            "response_type":"code","client_id":self.client_id,"redirect_uri":self.redirect_uri,
            "scope":WITHINGS_SCOPE,"state":_opaque(state,"OAuth state"),
        })

    async def _grant(self, params, *, expected=None):
        response = await _http_json("POST",WITHINGS_TOKEN,form={
            "action":"requesttoken","client_id":self.client_id,"client_secret":self.client_secret,**params,
        })
        data = _withings_body(response)
        account = _withings_id(data.get("userid"))
        if expected is not None:
            _assert_same(expected,account)
        _verify_bearer(data)
        _check_scope(data.get("scope"), WITHINGS_SCOPE, required=expected is None)
        return {"account_id":account,"access_token":_opaque(data.get("access_token"),"access token"),
                "refresh_token":_opaque(data.get("refresh_token"),"refresh token"),"expires_in":_ttl(data.get("expires_in"))}

    async def exchange(self, code, verifier=None):
        return await self._grant({"grant_type":"authorization_code","code":_opaque(code,"authorization code"),
                                  "redirect_uri":self.redirect_uri})

    async def refresh(self, tokens):
        expected = _account(tokens,_withings_id)
        return await self._grant({"grant_type":"refresh_token",
                                  "refresh_token":_opaque(tokens.get("refresh_token"),"refresh token")},
                                 expected=expected)

    async def fetch(self, tokens, since):
        account = _account(tokens,_withings_id)
        bearer = _opaque(tokens.get("access_token"),"access token")
        start,end = _bounds(since)
        params = {"action":"getmeas","meastypes":"1,9,10,11,71","category":"1",
                  "startdate":str(int(start.timestamp())),"enddate":str(int(end.timestamp()))}
        records,seen = {},set()
        for _ in range(MAX_PAGES):
            response = await _http_json("POST",WITHINGS_MEASURE,bearer=bearer,form=params.copy())
            body = _withings_body(response)
            if "userid" in body:
                _assert_same(account,_withings_id(body["userid"]))
            for group in _items(body,"measuregrps"):
                for entry in _withings_records(group,account):
                    _append(records,entry,start,end)
            more = body.get("more", False)
            if more is False or type(more) is int and more == 0:
                return sorted(records.values(),key=lambda entry: (entry["timestamp"],entry["external_id"]))
            if more is not True and not (type(more) is int and more == 1):
                raise ProviderError("Withings returned an invalid pagination flag.")
            offset = _unsigned(body.get("offset"),maximum=100000)
            if not offset or offset <= max(seen,default=0):
                raise ProviderError("Withings returned an invalid pagination cursor.")
            seen.add(offset)
            params["offset"] = str(offset)
        raise ProviderError("Withings history exceeds the page limit. Choose a shorter date range.")


@dataclass(frozen=True)
class Google:
    client_id: str = field(repr=False)
    client_secret: str = field(repr=False)
    redirect_uri: str
    uses_pkce = True

    def authorize_url(self, state, challenge=None):
        if not isinstance(challenge,str) or not PKCE_CHALLENGE.fullmatch(challenge):
            raise ProviderError("Google Health sign-in requires an S256 challenge.")
        return GOOGLE_AUTHORIZE + "?" + urlencode({
            "response_type":"code","client_id":self.client_id,"redirect_uri":self.redirect_uri,
            "scope":GOOGLE_SCOPE,"state":_opaque(state,"OAuth state"),"access_type":"offline",
            "prompt":"consent","code_challenge":challenge,"code_challenge_method":"S256",
        })

    async def _identity(self, bearer):
        return _google_id((await _http_json("GET",GOOGLE_IDENTITY,bearer=bearer)).get("healthUserId"))

    async def _grant(self, params, *, expected=None, previous_refresh=None):
        data = await _http_json("POST",GOOGLE_TOKEN,form={
            "client_id":self.client_id,"client_secret":self.client_secret,**params,
        })
        _verify_bearer(data)
        _check_scope(data.get("scope"), GOOGLE_SCOPE, required=expected is None)
        bearer = _opaque(data.get("access_token"),"access token")
        refresh = _opaque(data.get("refresh_token",previous_refresh),"refresh token")
        account = await self._identity(bearer)
        if expected is not None:
            _assert_same(expected,account)
        return {"account_id":account,"access_token":bearer,"refresh_token":refresh,"expires_in":_ttl(data.get("expires_in"))}

    async def exchange(self, code, verifier=None):
        if not isinstance(verifier,str) or not PKCE_VERIFIER.fullmatch(verifier):
            raise ProviderError("Google Health sign-in requires a valid verifier.")
        return await self._grant({"grant_type":"authorization_code","code":_opaque(code,"authorization code"),
                                  "code_verifier":verifier,"redirect_uri":self.redirect_uri})

    async def refresh(self, tokens):
        expected = _account(tokens,_google_id)
        refresh = _opaque(tokens.get("refresh_token"),"refresh token")
        return await self._grant({"grant_type":"refresh_token","refresh_token":refresh},
                                 expected=expected,previous_refresh=refresh)

    async def fetch(self, tokens, since):
        account = _account(tokens,_google_id)
        bearer = _opaque(tokens.get("access_token"),"access token")
        start,end = _bounds(since)
        _assert_same(account,await self._identity(bearer))
        utc_text = lambda dt: dt.isoformat().replace("+00:00","Z")
        path = "sleep.interval.end_time"
        params = {"pageSize":"100","filter":f'{path} >= "{utc_text(start)}" AND {path} < "{utc_text(end)}"'}
        records,seen = {},set()
        for _ in range(MAX_PAGES):
            page = await _http_json("GET",GOOGLE_SLEEP,bearer=bearer,params=params.copy())
            for item in _items(page,"dataPoints",optional=True):
                entry = _sleep_record(item,account)
                if entry is not None:
                    _append(records,entry,start,end)
            if page.get("nextPageToken") in (None,""):
                return sorted(records.values(),key=lambda entry: (entry["timestamp"],entry["external_id"]))
            cursor = _opaque(page["nextPageToken"],"page cursor")
            if cursor in seen:
                raise ProviderError("Google Health returned a repeated pagination cursor.")
            seen.add(cursor)
            params["pageToken"] = cursor
        raise ProviderError("Google Health history exceeds the page limit. Choose a shorter date range.")


def providers_from_env(env):
    """Return only providers with a complete and valid HTTPS OAuth configuration."""
    output = {}
    for name, cls in (("withings",Withings),("google",Google)):
        prefix = "HEALTH_" + name.upper() + "_"
        client_id, secret, callback = (env.get(prefix + key) for key in ("CLIENT_ID","CLIENT_SECRET","REDIRECT_URI"))
        try:
            _opaque(client_id,"client identifier")
            _opaque(secret,"client secret")
            if not isinstance(callback,str) or len(callback)>512 or not callback.isascii() or not all(32<ord(c)<127 for c in callback):
                continue
            url = urlsplit(callback)
            if (url.scheme != "https" or not url.hostname or url.username is not None or url.password is not None
                    or url.query or url.fragment or url.path != "/health-auth/" + name):
                continue
            # Accessing port validates a provided port number.
            _ = url.port
        except ValueError:
            continue
        output[name] = cls(client_id,secret,callback)
    return output
