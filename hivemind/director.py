from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
import re
import sqlite3
import subprocess
import time
import uuid
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from zoneinfo import ZoneInfo
from typing import Any, AsyncIterator, Iterator

import httpx
import psutil
from fastapi import Body, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.middleware.gzip import GZipMiddleware
from pydantic import BaseModel, Field

import auth_manager
import members
import pipeline
import ops
import automation_routes
import automation_runtime
import light_sweep
from automation_engine import Store as AutomationStore
import climate
import home_builder
import household
import health_credentials
import health_providers
import health_routes
import health_store
import router
import scene_studio
import scene_studio_routes
import tools
import unifi_bridge
import voice_tts
import weather
from incidents import IncidentMiddleware, IncidentStore
from portal_safety import PortalRequestGuard, managed_markdown, portal_asset, stream_metadata
from status_snapshot import StatusSnapshot

auth_manager.load_secrets()

DB_PATH = Path(os.environ.get("DIRECTOR_DB_PATH", "/srv/hivemind/data/director/director.db"))
SCENE_STUDIO_DB_PATH = Path(os.environ.get("DIRECTOR_SCENE_STUDIO_DB_PATH", str(DB_PATH.with_name("scene-studio.db"))))
HEALTH_DB_PATH = Path(os.environ.get("DIRECTOR_HEALTH_DB_PATH", str(DB_PATH.with_name("health.db"))))
HEALTH_LAN_MODE = os.environ.get("DIRECTOR_HEALTH_LAN") == "1"
AUTOMATION_DB_PATH = Path(os.environ.get("DIRECTOR_AUTOMATION_DB_PATH", str(DB_PATH.with_name("automations.db"))))
AUTOMATION_AUTO_ENTITIES = os.environ.get("DIRECTOR_AUTOMATION_ENTITIES", "").strip().lower() == "auto"
AUTOMATION_ALLOWED = frozenset() if AUTOMATION_AUTO_ENTITIES else automation_runtime.allowed_entities(
    os.environ.get("DIRECTOR_AUTOMATION_ENTITIES", "")
)
AUTOMATION_RUNNER = os.environ.get("DIRECTOR_AUTOMATION_RUNNER") == "1" and (
    AUTOMATION_AUTO_ENTITIES or bool(AUTOMATION_ALLOWED)
)
AUTOMATION_LIVE = AUTOMATION_RUNNER
LIGHT_SWEEP_PLAN = light_sweep.plan_from_config(os.environ.get("DIRECTOR_LIGHT_SWEEP_ENTITIES", ""))
LIGHT_SWEEP_APPROVAL = (light_sweep.SweepApproval(AUTOMATION_DB_PATH, LIGHT_SWEEP_PLAN)
                        if os.environ.get("DIRECTOR_LIGHT_SWEEP") == "1" and LIGHT_SWEEP_PLAN else None)
STATIC_DIR = Path(__file__).parent / "static"
SKILLS_DIR = Path(os.environ.get("HIVEMIND_SKILLS_DIR", "/srv/hivemind/skills"))
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
VAULT_URL = os.environ.get("VAULT_URL", "http://127.0.0.1:8001")
VOICE_URL = os.environ.get("VOICE_URL", "http://127.0.0.1:8002")
GO2RTC_URL = os.environ.get("GO2RTC_URL", "http://127.0.0.1:1984").rstrip("/")
CHAT_MODEL = os.environ.get("CHAT_MODEL", "qwen2.5:3b")
VISION_MODEL = os.environ.get("VISION_MODEL", "moondream")
HOST_IP = os.environ.get("HIVEMIND_IP", "192.168.1.100")
LOCAL_TZ = ZoneInfo(os.environ.get("HIVEMIND_TZ", "Europe/Amsterdam"))
VAULT_DB_PATH = Path(os.environ.get("VAULT_DB_PATH", "/srv/hivemind/data/memory-vault/vault.db"))

RAPL_PSYS = Path("/sys/class/powercap/intel-rapl:1")
RAPL_PKG = Path("/sys/class/powercap/intel-rapl:0")

_LATEST_POWER: dict[str, Any] = {"watts": None, "source": "initializing"}
_STATUS_CACHE = StatusSnapshot(ttl=3.0)
_SSID_CACHE: dict[str, Any] = {"ts": 0.0, "ssid": ""}
MAX_IMPORT_BYTES = 50 * 1024 * 1024
MAX_VISION_BYTES = 15 * 1024 * 1024

psutil.cpu_percent(interval=None)


def _invalidate_status_cache() -> None:
    _STATUS_CACHE.invalidate()


async def _read_limited(file: UploadFile, max_bytes: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(status_code=413, detail=f"Upload exceeds {max_bytes // (1024 * 1024)} MiB limit")
        chunks.append(chunk)
    return b"".join(chunks)


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


@contextmanager
def get_conn() -> Iterator[sqlite3.Connection]:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    try:
        with conn:
            yield conn
    finally:
        conn.close()


DIRECTOR_VERSION = '2.2.0'
incident_store = IncidentStore(get_conn, DIRECTOR_VERSION)
_members_store = members.MembersStore(
    DB_PATH,
    secret_getter=lambda k: os.environ.get(k) or auth_manager._read_secrets_map().get(k, ""),
    secret_setter=auth_manager.save_secret,
    secret_deleter=auth_manager.delete_secret,
)
_pipeline_store = pipeline.PipelineStore(DB_PATH)
_pipeline_mgr = pipeline.PipelineManager(_pipeline_store)
_telemetry_store = ops.TelemetryStore(DB_PATH)
_home_config_store = home_builder.HomeConfigStore(DB_PATH)


def _generate_ops_report_sync() -> dict[str, Any]:
    return ops.generate_improvements_report(DB_PATH, telemetry_store=_telemetry_store)



def init_db() -> None:
    with get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS chat_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                recalled_json TEXT NOT NULL DEFAULT '[]',
                tier TEXT NOT NULL DEFAULT 'L1',
                engine TEXT NOT NULL DEFAULT 'qwen2.5:3b',
                route_reason TEXT NOT NULL DEFAULT '',
                latency_ms INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS heartbeat_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                severity TEXT NOT NULL DEFAULT 'ok',
                summary TEXT NOT NULL,
                details_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS power_samples (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                watts REAL NOT NULL,
                source TEXT NOT NULL,
                ts REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS action_audit (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL DEFAULT 'default',
                speaker TEXT NOT NULL DEFAULT 'Owner',
                tool TEXT NOT NULL,
                args_json TEXT NOT NULL DEFAULT '{}',
                summary TEXT NOT NULL,
                before_state_json TEXT NOT NULL DEFAULT '{}',
                after_state_json TEXT NOT NULL DEFAULT '{}',
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                decided_at TEXT,
                error TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_action_audit_status ON action_audit(status, created_at);

            INSERT OR IGNORE INTO settings(key, value) VALUES ('eur_per_kwh', '0.30');
            """
        )
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(chat_messages)").fetchall()}
        for col, ddl in [
            ("tier", "ALTER TABLE chat_messages ADD COLUMN tier TEXT NOT NULL DEFAULT 'L1'"),
            ("engine", "ALTER TABLE chat_messages ADD COLUMN engine TEXT NOT NULL DEFAULT 'qwen2.5:3b'"),
            ("route_reason", "ALTER TABLE chat_messages ADD COLUMN route_reason TEXT NOT NULL DEFAULT ''"),
            ("latency_ms", "ALTER TABLE chat_messages ADD COLUMN latency_ms INTEGER NOT NULL DEFAULT 0"),
            ("conversation_id", "ALTER TABLE chat_messages ADD COLUMN conversation_id TEXT NOT NULL DEFAULT 'default'"),
        ]:
            if col not in cols:
                conn.execute(ddl)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_chat_conv ON chat_messages(conversation_id, id);")
        has_convs = conn.execute("SELECT COUNT(*) FROM conversations").fetchone()[0]
        if has_convs == 0:
            msg_cnt = conn.execute("SELECT COUNT(*) FROM chat_messages").fetchone()[0]
            if msg_cnt > 0:
                now = now_iso()
                conn.execute(
                    "INSERT OR IGNORE INTO conversations(id, title, created_at, updated_at) VALUES ('default', 'Hivemind Chat', ?, ?)",
                    (now, now),
                )
        conn.commit()


    _members_store.init_tables()
    _pipeline_store.init_tables()
    _telemetry_store.init_tables()

def get_setting(key: str, default: str = "") -> str:
    with get_conn() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else default


def set_setting(key: str, value: str) -> None:
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )
        conn.commit()


def log_heartbeat(kind: str, severity: str, summary: str, details: dict[str, Any] | None = None) -> dict[str, Any]:
    ts = now_iso()
    det = json.dumps(details or {})
    with get_conn() as conn:
        cur = conn.execute(
            "INSERT INTO heartbeat_logs(kind, severity, summary, details_json, created_at) VALUES (?, ?, ?, ?, ?)",
            (kind, severity, summary, det, ts),
        )
        conn.commit()
        return {"id": cur.lastrowid, "kind": kind, "severity": severity, "summary": summary, "details": details or {}, "created_at": ts}


def _find_rapl_sensor() -> tuple[Path, Path, str, float] | None:
    for base, label, overhead in [(RAPL_PSYS, "intel-rapl:psys", 0.0), (RAPL_PKG, "intel-rapl:pkg+est", 10.0)]:
        eu = base / "energy_uj"
        mx = base / "max_energy_range_uj"
        if eu.exists() and os.access(eu, os.R_OK):
            return eu, mx, label, overhead
    return None


def _read_rapl_uj(eu: Path, mx: Path) -> tuple[int, int]:
    val = int(eu.read_text().strip())
    max_val = int(mx.read_text().strip()) if mx.exists() else (1 << 38)
    return val, max_val


def _record_power_sample(watts: float, source: str) -> None:
    global _LATEST_POWER
    now_t = time.time()
    _LATEST_POWER = {"watts": round(watts, 2), "source": source, "ts": now_t}
    with get_conn() as conn:
        conn.execute("INSERT INTO power_samples(watts, source, ts) VALUES (?, ?, ?)", (round(watts, 2), source, now_t))
        conn.execute("DELETE FROM power_samples WHERE ts < ?", (now_t - 48 * 3600,))
        conn.commit()


def _get_power_summary() -> dict[str, Any]:
    rate = float(get_setting("eur_per_kwh", "0.30"))
    now_t = time.time()
    with get_conn() as conn:
        r1 = conn.execute("SELECT AVG(watts) FROM power_samples WHERE ts >= ?", (now_t - 3600,)).fetchone()[0]
        r24 = conn.execute("SELECT AVG(watts) FROM power_samples WHERE ts >= ?", (now_t - 86400,)).fetchone()[0]
        latest = conn.execute("SELECT watts, source FROM power_samples ORDER BY id DESC LIMIT 1").fetchone()
    watts_now = _LATEST_POWER.get("watts") if _LATEST_POWER.get("watts") is not None else (latest["watts"] if latest else None)
    source = _LATEST_POWER.get("source") if _LATEST_POWER.get("watts") is not None else (latest["source"] if latest else "unavailable")
    avg_1h = round(r1, 2) if r1 is not None else watts_now
    avg_24h = round(r24, 2) if r24 is not None else avg_1h
    basis_w = avg_24h if avg_24h is not None else (watts_now or 0.0)
    kwh_day = round(basis_w * 24.0 / 1000.0, 3)
    eur_day = round(kwh_day * rate, 3)
    eur_month = round(eur_day * 30.0, 2)
    return {
        "watts": round(watts_now, 1) if watts_now is not None else None,
        "avg_1h_watts": round(avg_1h, 1) if avg_1h is not None else None,
        "avg_24h_watts": round(avg_24h, 1) if avg_24h is not None else None,
        "source": source,
        "eur_per_kwh": rate,
        "est_kwh_day": kwh_day,
        "est_eur_day": eur_day,
        "est_eur_month": eur_month,
    }


async def power_sampler_loop() -> None:
    sensor = await asyncio.to_thread(_find_rapl_sensor)
    if sensor is None:
        return
    eu, mx, label, overhead = sensor
    try:
        prev_uj, max_uj = await asyncio.to_thread(_read_rapl_uj, eu, mx)
        prev_t = time.monotonic()
        await asyncio.sleep(0.5)
        cur_uj, _ = await asyncio.to_thread(_read_rapl_uj, eu, mx)
        cur_t = time.monotonic()
        delta_uj = (cur_uj - prev_uj) if cur_uj >= prev_uj else (max_uj - prev_uj + cur_uj)
        watts = (delta_uj / 1_000_000.0) / max(cur_t - prev_t, 0.05) + overhead
        if 0.5 < watts < 200.0:
            await asyncio.to_thread(_record_power_sample, watts, label)
        prev_uj, prev_t = cur_uj, cur_t
    except Exception:
        return

    while True:
        try:
            await asyncio.sleep(10)
            cur_uj, max_uj = await asyncio.to_thread(_read_rapl_uj, eu, mx)
            cur_t = time.monotonic()
            delta_uj = (cur_uj - prev_uj) if cur_uj >= prev_uj else (max_uj - prev_uj + cur_uj)
            watts = (delta_uj / 1_000_000.0) / max(cur_t - prev_t, 0.1) + overhead
            if 0.5 < watts < 200.0:
                await asyncio.to_thread(_record_power_sample, watts, label)
            prev_uj, prev_t = cur_uj, cur_t
        except asyncio.CancelledError:
            break
        except Exception:
            await asyncio.sleep(10)


def _read_cpu_temp() -> float | None:
    try:
        best = None
        for p in Path("/sys/class/thermal").glob("thermal_zone*/temp"):
            tfile = p.parent / "type"
            tname = tfile.read_text().strip().lower() if tfile.exists() else ""
            val = int(p.read_text().strip()) / 1000.0
            if "x86_pkg" in tname or "cpu" in tname:
                return round(val, 1)
            if 10.0 < val < 115.0:
                best = val if best is None else max(best, val)
        return round(best, 1) if best is not None else None
    except Exception:
        return None


def _read_gpu() -> dict[str, Any]:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,temperature.gpu,memory.used,memory.total,utilization.gpu", "--format=csv,noheader,nounits"],
            text=True,
            timeout=3,
        ).strip()
        if not out:
            return {"available": False}
        parts = [p.strip() for p in out.splitlines()[0].split(",")]
        used, total = int(parts[2]), int(parts[3])
        return {
            "available": True,
            "name": parts[0],
            "temp_c": int(parts[1]),
            "vram_used_mb": used,
            "vram_total_mb": total,
            "vram_pct": round(used / max(total, 1) * 100, 1),
            "util_pct": int(parts[4]),
        }
    except Exception as exc:
        return {"available": False, "error": str(exc)}


def _read_docker() -> list[dict[str, Any]]:
    try:
        out = subprocess.check_output(["docker", "ps", "-a", "--format", "{{json .}}"], text=True, timeout=4).strip()
        items = []
        for line in out.splitlines():
            if line.strip():
                row = json.loads(line)
                items.append({"name": row.get("Names"), "image": row.get("Image"), "state": row.get("State"), "status": row.get("Status")})
        return items
    except Exception:
        return []


def _read_tailscale() -> dict[str, Any]:
    try:
        out = subprocess.check_output(["tailscale", "status", "--json"], text=True, timeout=3)
        data = json.loads(out)
        self_node = data.get("Self") or {}
        return {"state": data.get("BackendState", "Unknown"), "ips": self_node.get("TailscaleIPs") or [], "dns_name": self_node.get("DNSName", "")}
    except Exception as exc:
        return {"state": "NeedsLogin", "ips": [], "detail": str(exc)}


async def _probe_http(client: httpx.AsyncClient, name: str, url: str, link: str) -> dict[str, Any]:
    t0 = time.perf_counter()
    try:
        r = await client.get(url, follow_redirects=True)
        ms = round((time.perf_counter() - t0) * 1000, 1)
        return {"name": name, "ok": r.status_code < 400, "status_code": r.status_code, "latency_ms": ms, "url": link}
    except Exception as exc:
        return {"name": name, "ok": False, "status_code": None, "error": str(exc), "url": link}


async def _probe_https_local(name: str, url: str, link: str) -> dict[str, Any]:
    """Probe a local HTTPS service that uses a self-signed certificate."""
    t0 = time.perf_counter()
    try:
        async with httpx.AsyncClient(timeout=3.0, verify=False) as client:
            r = await client.get(url, follow_redirects=True)
            ms = round((time.perf_counter() - t0) * 1000, 1)
            return {"name": name, "ok": r.status_code < 400, "status_code": r.status_code, "latency_ms": ms, "url": link}
    except Exception as exc:
        return {"name": name, "ok": False, "status_code": None, "error": str(exc), "url": link}


async def _fetch_json(client: httpx.AsyncClient, url: str, key: str, default: Any) -> Any:
    try:
        r = await client.get(url)
        if r.status_code == 200:
            data = r.json()
            return data.get(key, default) if key else data
    except Exception:
        pass
    return default


async def _probe_ollama_tags(client: httpx.AsyncClient) -> tuple[dict[str, Any], list[str], str]:
    blank_slate = home_builder._blank_slate_env()
    active_url, ok, status_code, ms, models, err = await router.discover_ollama_url(client, blank_slate=blank_slate)
    link = f"{active_url}/api/tags" if blank_slate else f"http://{HOST_IP}:11434/api/tags"
    probe: dict[str, Any] = {
        "name": "Ollama",
        "ok": ok,
        "status_code": status_code,
        "latency_ms": ms,
        "url": link,
    }
    if err and not ok:
        probe["error"] = err
    return probe, models, active_url


def _get_primary_ssid_sync() -> str:
    now_m = time.monotonic()
    if _SSID_CACHE["ssid"] and (now_m - _SSID_CACHE["ts"]) < 60.0:
        return _SSID_CACHE["ssid"]
    try:
        res = unifi_bridge._request("GET", "/api/s/default/rest/wlanconf")
        wlans = res.get("data") or []
        enabled = [str(w.get("name")) for w in wlans if isinstance(w, dict) and w.get("enabled", True) and w.get("name")]
        pick = enabled[0] if enabled else ""
        if pick:
            _SSID_CACHE["ssid"] = pick
            _SSID_CACHE["ts"] = now_m
            return pick
    except Exception:
        pass
    return _SSID_CACHE["ssid"] or os.environ.get("PRIMARY_SSID", "")


def _system_snapshot(cpu_pct: float):
    vm = psutil.virtual_memory()
    disk = psutil.disk_usage("/")
    return {
        "hostname": os.uname().nodename,
        "uptime_seconds": int(time.time() - psutil.boot_time()),
        "cpu": {"percent": round(cpu_pct, 1), "cores": psutil.cpu_count(logical=True),
                "load": [round(value, 2) for value in os.getloadavg()], "temp_c": _read_cpu_temp()},
        "ram": {"used_gb": round(vm.used / (1024**3), 2), "total_gb": round(vm.total / (1024**3), 2), "percent": round(vm.percent, 1)},
        "disk": {"used_gb": round(disk.used / (1024**3), 1), "free_gb": round(disk.free / (1024**3), 1),
                 "total_gb": round(disk.total / (1024**3), 1), "percent": round(disk.percent, 1)},
        "power": _get_power_summary(),
        "soul_bytes": len(router.load_soul().encode("utf-8")),
    }


async def collect_status(force: bool = False) -> dict[str, Any]:
    return await _STATUS_CACHE.get(_collect_status, force=force)


async def _collect_status() -> dict[str, Any]:
    cpu_pct = psutil.cpu_percent(interval=None)  # Keep thread-local samples on the same thread.
    blank_slate = home_builder._blank_slate_env()
    cinemind_url = os.environ.get("CINEMIND_URL", f"http://{'127.0.0.1' if blank_slate else HOST_IP}:7314").rstrip("/")
    ha_probe_url = household._ha_url()
    ha_link = ha_probe_url if blank_slate else f"http://{HOST_IP}:8123"
    async with httpx.AsyncClient(timeout=0.9) as client:
        results = await asyncio.gather(
            _probe_http(client, "Memory Vault", f"{VAULT_URL}/health", f"http://{HOST_IP}:8001/health"),
            _probe_http(client, "Voice Engine", f"{VOICE_URL}/health", f"http://{HOST_IP}:8002/health"),
            _probe_ollama_tags(client),
            _probe_http(client, "CineMind", f"{cinemind_url}/healthz", f"http://{HOST_IP}:7314"),
            _probe_http(client, "Home Assistant", ha_probe_url, ha_link),
            _probe_http(client, "Dockge", "http://127.0.0.1:5001", f"http://{HOST_IP}:5001"),
            _probe_http(client, "go2rtc", f"{GO2RTC_URL}/api", f"http://{HOST_IP}:1984"),
            _probe_https_local("UniFi Network", "https://127.0.0.1:8443/status", f"https://{HOST_IP}:8443"),
            _fetch_json(client, f"{router.get_ollama_url()}/api/ps", "models", []),
            _fetch_json(client, f"{VAULT_URL}/api/stats", "", {}),
            asyncio.to_thread(_read_gpu),
            asyncio.to_thread(_read_docker),
            asyncio.to_thread(_read_tailscale),
            asyncio.to_thread(router.get_layer2_status),
            asyncio.to_thread(_get_primary_ssid_sync),
            asyncio.to_thread(_system_snapshot, cpu_pct),
        )

    vault_probe = results[0]
    voice_probe = results[1]
    ollama_probe, ollama_models, active_ollama_url = results[2]
    cinemind_probe = results[3]
    ha_probe = results[4]
    dockge_probe = results[5]
    go2rtc_probe = results[6]
    unifi_probe = results[7]

    if blank_slate:
        if not vault_probe.get("ok"):
            vault_probe = {"name": "Memory Vault", "ok": True, "status_code": 200, "latency_ms": 0.5, "url": "", "detail": "Embedded SQLite"}
        if not voice_probe.get("ok"):
            vs = voice_tts.get_voice_settings()
            if vs.get("active_provider") == "elevenlabs" and vs.get("elevenlabs_configured"):
                voice_probe = {"name": "Voice Engine", "ok": True, "status_code": 200, "latency_ms": 0.5, "url": "", "detail": "ElevenLabs Studio"}
            elif vs.get("piper_embedded_ready"):
                voice_probe = {"name": "Voice Engine", "ok": True, "status_code": 200, "latency_ms": 0.5, "url": "", "detail": f"Local Piper ({vs.get('piper_voice')})"}
            elif vs.get("elevenlabs_configured"):
                voice_probe = {"name": "Voice Engine", "ok": True, "status_code": 200, "latency_ms": 0.5, "url": "", "detail": "ElevenLabs Studio"}
        probes = [vault_probe]
        if voice_probe.get("ok"):
            probes.append(voice_probe)
        if ollama_probe.get("ok") or os.environ.get("OLLAMA_URL", "").strip():
            probes.append(ollama_probe)
        if ha_probe.get("ok") or os.environ.get("HA_TOKEN", "").strip() or os.environ.get("HA_URL", "").strip() or os.environ.get("SUPERVISOR_TOKEN", "").strip():
            probes.append(ha_probe)
        for p_item, env_key in (
            (cinemind_probe, "CINEMIND_URL"),
            (dockge_probe, "DOCKGE_URL"),
            (go2rtc_probe, "GO2RTC_URL"),
            (unifi_probe, "UNIFI_HOST"),
        ):
            if p_item.get("ok") or os.environ.get(env_key, "").strip():
                probes.append(p_item)
    else:
        probes = [vault_probe, voice_probe, ollama_probe, cinemind_probe, ha_probe, dockge_probe, go2rtc_probe, unifi_probe]
    ollama_ps = results[8]
    vault_stats = results[9] or _local_vault.stats()
    gpu_info = results[10]
    docker_info = results[11]
    ts_info = results[12]
    l2_status = results[13]
    primary_ssid = results[14]

    return {
        **results[15],
        "host_ip": "" if (blank_slate and not os.environ.get("HIVEMIND_IP", "").strip()) else HOST_IP,
        "primary_ssid": primary_ssid,
        "mac": "00:00:00:00:00:01",
        "timestamp": now_iso(),
        "gpu": gpu_info,
        "layers": {
            "layer1_local": {"chat": CHAT_MODEL, "vision": VISION_MODEL, "embed": "nomic-embed-text", "installed": ollama_models},
            "layer2_status": l2_status,
            "layer3_cloud": {"modes": ["Assisted Handoff Brief", "Official Subscription Apps", "MCP Client Ready"]},
        },
        "services": probes,
        "docker": docker_info,
        "ollama": {"loaded": ollama_ps, "models": ollama_models, "url": active_ollama_url, "ok": bool(ollama_probe.get("ok"))},
        "vault": vault_stats,
        "tailscale": ts_info,
    }


async def run_heartbeat_pulse(kind: str = "pulse", custom_note: str | None = None) -> dict[str, Any]:
    st = await collect_status()
    down = [s["name"] for s in st["services"] if not s["ok"]]
    alerts: list[str] = []
    if down and not home_builder._blank_slate_env():
        alerts.append(f"Down services: {', '.join(down)}")
    if st["disk"]["percent"] > 85:
        alerts.append(f"Disk high: {st['disk']['percent']}%")
    if st["gpu"].get("available") and st["gpu"].get("temp_c", 0) > 80:
        alerts.append(f"GPU warm: {st['gpu']['temp_c']}C")

    severity = "warn" if alerts else "ok"
    mem_count = st.get("vault", {}).get("active", 0)
    up_count = sum(1 for s in st["services"] if s["ok"])
    pw = st.get("power", {})
    w_str = f"{pw.get('watts')}W (~€{pw.get('est_eur_month')}/mo)" if pw.get("watts") else "power sampling"

    ai_line = None
    if kind in {"welcome", "morning", "evening", "pulse"}:
        soul_head = router.load_soul()[:800]
        prompt = (
            f"{soul_head}\n\n"
            f"Write a warm, crisp 1-2 sentence {kind} heartbeat greeting for Owner. "
            f"Live facts: CPU {st['cpu']['percent']}%, RAM {st['ram']['used_gb']}/{st['ram']['total_gb']} GB, "
            f"Power {w_str}, Disk {st['disk']['free_gb']} GB free, GPU {st['gpu'].get('name','Local GPU')} {st['gpu'].get('temp_c','?')}C, "
            f"Services online: {up_count}/{len(st['services'])}, Memory Vault: {mem_count} active memories. "
            + (f"Alerts: {'; '.join(alerts)}. " if alerts else "All systems nominal. ")
            + (custom_note or "")
        )
        try:
            async with httpx.AsyncClient(timeout=25.0) as client:
                r = await client.post(
                    f"{router.get_ollama_url()}/api/chat",
                    json={"model": CHAT_MODEL, "stream": False, "think": False, "messages": [{"role": "user", "content": prompt}]},
                )
                if r.status_code == 200:
                    ai_line = router.clean_llm_reply(r.json().get("message", {}).get("content", ""))
        except Exception:
            pass

    summary = ai_line or (
        f"[{kind}] {up_count}/{len(st['services'])} services online | {w_str} | "
        f"RAM {st['ram']['used_gb']}/{st['ram']['total_gb']} GB | Vault {mem_count} memories"
        + (f" | ALERTS: {'; '.join(alerts)}" if alerts else "")
    )
    if kind in {"morning", "evening", "alert"}:
        try:
            await household.send_telegram_message(f"[{kind.upper()}] {summary}")
        except Exception:
            pass
    return log_heartbeat(kind=kind, severity=severity, summary=summary, details={"alerts": alerts, "services_up": up_count, "services_total": len(st["services"])})


def _list_skills() -> list[dict[str, Any]]:
    items = []
    for match in sorted(SKILLS_DIR.glob("*.md")):
        p = managed_markdown(SKILLS_DIR, match.name)
        if p is None:
            continue
        txt = p.read_text(encoding="utf-8", errors="ignore")
        first = next((ln.lstrip("# ").strip() for ln in txt.splitlines() if ln.strip()), p.stem)
        items.append({"name": p.name, "slug": p.stem, "title": first, "bytes": len(txt.encode("utf-8"))})
    return items


_NOISE_SLASH_PREFIXES = ("/movies", "/status", "/health", "/dream", "/ha", "/backup", "/remember")
_TRIVIAL_ACK_RE = re.compile(r"^(hi|hey|hello|yo|ok|okay|thanks|thx|cool|nice|test)[!.? ]*$", re.I)
_LOW_SIGNAL_TITLE_RE = re.compile(r"\b(greeting|inquiry|continue watching|status)\b", re.I)
_META_NODES = {
    "user", "assistant", "memory", "system", "chat", "ai", "bot",
    "none", "null", "unknown", "hivemind_user", "project", "hardware",
    "software", "general", "household", "recipe", "preference",
    "device", "service", "thing", "person",
}
_EPHEMERAL_TERMS = (
    "minutes left", "%", "°c", "watts", "continue watching",
    "status_", "asked_about", "inquired", "greeting", "uptime",
)
_EXCLUSIVE_RELS = {
    "has_ip", "has_gpu", "runs_os", "prefers_model", "lives_in",
    "uses_wifi_ssid", "favorite_movie", "works_as",
}


def _is_noise_message(role: str, content: str) -> bool:
    txt = (content or "").strip()
    if not txt:
        return True
    low = txt.lower()
    if role == "user" and any(low == p or low.startswith(p + " ") for p in _NOISE_SLASH_PREFIXES):
        return True
    if len(txt) < 15 or _TRIVIAL_ACK_RE.match(txt):
        return True
    return False


def _filter_sleep_messages(rows: list[Any]) -> list[dict[str, Any]]:
    filtered: list[dict[str, Any]] = []
    skip_next_assistant = False
    for r in rows:
        role = str(r["role"] or "")
        content = str(r["content"] or "").strip()
        low = content.lower()
        if role == "user" and any(low == p or low.startswith(p + " ") for p in _NOISE_SLASH_PREFIXES):
            skip_next_assistant = True
            continue
        if role == "assistant" and skip_next_assistant:
            skip_next_assistant = False
            continue
        skip_next_assistant = False
        if _is_noise_message(role, content):
            continue
        filtered.append({"id": r["id"], "role": role, "content": content, "created_at": r["created_at"]})
    return filtered


def _validate_graph_fact(f: Any) -> dict[str, Any] | None:
    if not isinstance(f, dict):
        return None
    src = str(f.get("src") or "").strip()[:120]
    dst = str(f.get("dst") or "").strip()[:180]
    raw_rel = str(f.get("rel") or "").strip().lower()
    rel = re.sub(r"[\s-]+", "_", raw_rel)
    rel = re.sub(r"[^a-z0-9_]", "", rel).strip("_")
    if not src or not dst or not re.fullmatch(r"[a-z][a-z0-9_]{1,35}", rel):
        return None
    sl, dl = src.lower(), dst.lower()
    if sl in _META_NODES or dl in _META_NODES or sl == dl:
        return None
    if dl.startswith(sl + "_") or rel == dl or (len(rel) > 6 and rel in dl):
        return None
    combined = f"{sl} {rel} {dl}"
    if any(term in combined for term in _EPHEMERAL_TERMS):
        return None
    return {
        "src": src,
        "rel": rel,
        "dst": dst,
        "src_kind": str(f.get("src_kind") or "thing").strip()[:40] or "thing",
        "dst_kind": str(f.get("dst_kind") or "thing").strip()[:40] or "thing",
        "exclusive": rel in _EXCLUSIVE_RELS,
    }


async def _post_validated_facts(client: httpx.AsyncClient, raw_facts: Any, source: str, limit: int = 4) -> tuple[int, int]:
    added = 0
    rejected = 0
    for f in (raw_facts or [])[:limit]:
        cleaned = _validate_graph_fact(f)
        if not cleaned:
            rejected += 1
            continue
        cleaned["source"] = source
        fr = await client.post(f"{VAULT_URL}/api/graph/fact", json=cleaned)
        if fr.status_code < 400 and not fr.json().get("unchanged"):
            added += 1
    return added, rejected


async def run_sleep_consolidation() -> dict[str, Any]:
    last_msg_id = int(get_setting("sleep_last_msg_id", "0") or "0")
    last_mem_id = int(get_setting("sleep_last_mem_id", "0") or "0")

    with get_conn() as conn:
        raw_rows = conn.execute(
            "SELECT id, role, content, created_at FROM chat_messages WHERE id > ? ORDER BY id ASC LIMIT 60",
            (last_msg_id,),
        ).fetchall()

    scanned_msgs = len(raw_rows)
    filtered_msgs = _filter_sleep_messages(raw_rows)
    max_seen_msg_id = max((r["id"] for r in raw_rows), default=last_msg_id)

    memory_saved = False
    facts_added = 0
    facts_rejected = 0
    duplicates_merged = 0
    skill_created = None

    async with httpx.AsyncClient(timeout=40.0) as client:
        # Stage 2: Strict durable distillation on newly scanned meaningful messages
        if filtered_msgs:
            transcript = "\n".join(f"{m['role']}: {m['content'][:400]}" for m in filtered_msgs[-30:])
            prompt = (
                "Consolidate ONLY durable, long-term household knowledge from this chat delta.\n"
                "STRICTLY IGNORE greetings, casual chatter, live status/CPU/watt/temperature readouts, "
                "slash-command outputs, and movie/TV playback percentages or minutes remaining.\n"
                "Save ONLY enduring facts about people, preferences, hardware/network setup, projects, and decisions.\n"
                "Return strict JSON with keys:\n"
                '- "title": short memory title (empty string if nothing durable appeared)\n'
                '- "summary": concise durable episodic memory (empty string if nothing durable appeared)\n'
                '- "facts": list of up to 4 {"src":..., "rel":..., "dst":..., "src_kind":..., "dst_kind":...} '
                "with snake_case verbs (e.g. prefers, owns, uses, lives_with, runs, built) and NO generic 'user'/'memory' subjects (can be [])\n"
                '- "skill": optional {"slug":"short-kebab-name","title":"Skill Title","steps":["step 1","step 2"]} '
                "ONLY if a genuinely reusable multi-step procedure appeared, else null\n\n"
                + transcript
            )
            try:
                r = await client.post(
                    f"{router.get_ollama_url()}/api/chat",
                    json={"model": CHAT_MODEL, "stream": False, "think": False, "format": "json", "messages": [{"role": "user", "content": prompt}]},
                )
                if r.status_code == 200:
                    data = json.loads(router.clean_llm_reply(r.json().get("message", {}).get("content", "{}")))
                    title = str(data.get("title") or "").strip()
                    summary = str(data.get("summary") or "").strip()
                    if len(summary) >= 30 and not _LOW_SIGNAL_TITLE_RE.search(title):
                        mr = await client.post(
                            f"{VAULT_URL}/api/memories",
                            json={
                                "title": title or "Nightly Consolidation",
                                "content": summary,
                                "category": "consolidation",
                                "tags": ["sleep-cycle", "system1"],
                                "source": "director_sleep",
                                "importance": 3,
                                "dedupe": True,
                            },
                        )
                        if mr.status_code < 400 and not mr.json().get("deduplicated"):
                            memory_saved = True
                    a1, rej1 = await _post_validated_facts(client, data.get("facts"), "sleep_cycle", limit=4)
                    facts_added += a1
                    facts_rejected += rej1
                    sk = data.get("skill")
                    if isinstance(sk, dict) and sk.get("slug") and sk.get("steps"):
                        slug = "".join(c for c in str(sk["slug"]).lower() if c.isalnum() or c in "-_").strip("-_")
                        if slug:
                            SKILLS_DIR.mkdir(parents=True, exist_ok=True)
                            target = SKILLS_DIR / f"{slug}.md"
                            if not target.exists():
                                body = "\n".join(f"- {s}" for s in sk["steps"][:8])
                                target.write_text(f"# Skill: {sk.get('title') or slug}\n\n{body}\n", encoding="utf-8")
                                skill_created = target.name
            except Exception as exc:
                hb = log_heartbeat("sleep", "warn", f"Sleep chat distillation partial: {exc}")
                if max_seen_msg_id > last_msg_id:
                    set_setting("sleep_last_msg_id", str(max_seen_msg_id))
                return {
                    "heartbeat": hb,
                    "scanned": scanned_msgs,
                    "memory_saved": memory_saved,
                    "facts_added": facts_added,
                    "facts_rejected": facts_rejected,
                    "duplicates_merged": duplicates_merged,
                    "skills_count": len(_list_skills()),
                }

        if max_seen_msg_id > last_msg_id:
            set_setting("sleep_last_msg_id", str(max_seen_msg_id))

        # Stage 3: High-importance Vault -> Graph bridge (bounded batch of 5 new memories)
        try:
            vr = await client.get(
                f"{VAULT_URL}/api/memories",
                params={"status": "active", "after_id": last_mem_id, "order": "id_asc", "limit": 50},
            )
            if vr.status_code == 200:
                candidates = [
                    m for m in (vr.json().get("items") or [])
                    if int(m.get("id", 0)) > last_mem_id
                    and int(m.get("importance", 0)) >= 4
                    and str(m.get("category") or "") != "consolidation"
                ]
                candidates.sort(key=lambda m: int(m["id"]))
                batch = candidates[:5]
                if batch:
                    mem_lines = "\n".join(f"- [{m.get('category')}] {m.get('title')}: {str(m.get('content',''))[:280]}" for m in batch)
                    v_prompt = (
                        "Extract ONLY clear, enduring household knowledge graph triples from these high-importance memories.\n"
                        "Ignore transient status numbers, generic 'user'/'memory' subjects, and playback stats.\n"
                        'Return strict JSON: {"facts": [{"src":..., "rel":..., "dst":..., "src_kind":..., "dst_kind":...}]} (max 5, snake_case rel).\n\n'
                        + mem_lines
                    )
                    gr = await client.post(
                        f"{router.get_ollama_url()}/api/chat",
                        json={"model": CHAT_MODEL, "stream": False, "think": False, "format": "json", "messages": [{"role": "user", "content": v_prompt}]},
                    )
                    if gr.status_code == 200:
                        gdata = json.loads(router.clean_llm_reply(gr.json().get("message", {}).get("content", "{}")))
                        a2, rej2 = await _post_validated_facts(client, gdata.get("facts"), "sleep_vault", limit=5)
                        facts_added += a2
                        facts_rejected += rej2
                    set_setting("sleep_last_mem_id", str(max(int(m["id"]) for m in batch)))
        except Exception:
            pass

        # Stage 4: Semantic duplicate consolidation
        try:
            cr = await client.post(f"{VAULT_URL}/api/consolidate", params={"threshold": 0.90})
            if cr.status_code == 200:
                duplicates_merged = int(cr.json().get("merged", 0))
        except Exception:
            pass

    try:
        await asyncio.to_thread(_generate_ops_report_sync)
    except Exception:
        pass
    skills = _list_skills()
    msg = (
        f"Sleep cycle complete: scanned={scanned_msgs} ({len(filtered_msgs)} kept), "
        f"memory={'saved' if memory_saved else 'none'}, facts=+{facts_added} (rej={facts_rejected}), "
        f"merged={duplicates_merged}, skills={len(skills)}"
        + (f" (+{skill_created})" if skill_created else "")
    )
    hb = log_heartbeat(
        "sleep",
        "ok",
        msg,
        details={
            "scanned": scanned_msgs,
            "kept": len(filtered_msgs),
            "memory_saved": memory_saved,
            "facts_added": facts_added,
            "facts_rejected": facts_rejected,
            "duplicates_merged": duplicates_merged,
            "skill_created": skill_created,
            "skills_count": len(skills),
        },
    )
    return {
        "heartbeat": hb,
        "scanned": scanned_msgs,
        "memory_saved": memory_saved,
        "facts_added": facts_added,
        "facts_rejected": facts_rejected,
        "duplicates_merged": duplicates_merged,
        "skill_created": skill_created,
        "skills_count": len(skills),
    }


async def heartbeat_scheduler() -> None:
    last_date_tag: dict[str, str] = {}
    await asyncio.sleep(3)
    with get_conn() as conn:
        cnt = conn.execute("SELECT COUNT(*) FROM heartbeat_logs").fetchone()[0]
    if cnt == 0:
        await run_heartbeat_pulse("welcome", "Hivemind Singular Mind just woke up.")

    while True:
        try:
            await asyncio.sleep(60 * 15)
            now = datetime.now(LOCAL_TZ)
            day = now.strftime("%Y-%m-%d")
            hhmm = now.strftime("%H:%M")
            if "08:30" <= hhmm <= "08:50" and last_date_tag.get("morning") != day:
                last_date_tag["morning"] = day
                await run_heartbeat_pulse("morning")
            elif "21:00" <= hhmm <= "21:20" and last_date_tag.get("evening") != day:
                last_date_tag["evening"] = day
                await run_heartbeat_pulse("evening")
            elif "03:00" <= hhmm <= "03:20" and last_date_tag.get("sleep") != day:
                last_date_tag["sleep"] = day
                await run_sleep_consolidation()
            else:
                st = await collect_status()
                down = [s["name"] for s in st["services"] if not s["ok"]]
                if down or st["disk"]["percent"] > 85 or (st["gpu"].get("available") and st["gpu"].get("temp_c", 0) > 80):
                    await run_heartbeat_pulse("alert")
        except asyncio.CancelledError:
            break
        except Exception:
            await asyncio.sleep(60)


@lru_cache(maxsize=1)
def _get_scene_studio_store():
    if SCENE_STUDIO_DB_PATH.resolve() in {
        DB_PATH.resolve(), VAULT_DB_PATH.resolve(), household.CINEMIND_DB.resolve(), AUTOMATION_DB_PATH.resolve(),
    }:
        raise scene_studio.StudioError("The scene store requires a dedicated database.", 503)
    return scene_studio.Store(SCENE_STUDIO_DB_PATH)


@lru_cache(maxsize=1)
def _get_health_store():
    if HEALTH_DB_PATH.resolve() in {
        DB_PATH.resolve(), VAULT_DB_PATH.resolve(), household.CINEMIND_DB.resolve(),
        AUTOMATION_DB_PATH.resolve(), SCENE_STUDIO_DB_PATH.resolve(),
    }:
        raise RuntimeError("Health requires a dedicated database.")
    HEALTH_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    return health_store.Store(HEALTH_DB_PATH)


@lru_cache(maxsize=1)
def _get_health_credentials():
    key = os.environ.get("DIRECTOR_HEALTH_CRED_KEY", "").strip()
    key_path = HEALTH_DB_PATH.with_name("health-credentials.key")
    if not key:
        if key_path.exists():
            key = key_path.read_text(encoding="ascii").strip()
        else:
            from cryptography.fernet import Fernet
            key = Fernet.generate_key().decode("ascii")
            fd = os.open(key_path, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "w", encoding="ascii") as fh:
                fh.write(key)
    return health_credentials.CredentialStore(HEALTH_DB_PATH.with_name("health-credentials.db"), key)


def _health_providers():
    providers = {}
    wid = os.environ.get("WITHINGS_CLIENT_ID", "").strip()
    wsec = os.environ.get("WITHINGS_CLIENT_SECRET", "").strip()
    wuri = os.environ.get("WITHINGS_REDIRECT_URI", "").strip()
    if wid and wsec and wuri:
        providers["withings"] = health_providers.Withings(wid, wsec, wuri)
    return providers


@lru_cache(maxsize=1)
def _get_automation_store():
    if AUTOMATION_DB_PATH.resolve() in {DB_PATH.resolve(), VAULT_DB_PATH.resolve(), household.CINEMIND_DB.resolve()}:
        raise RuntimeError("Automations requires a separate database.")
    AUTOMATION_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    return AutomationStore(AUTOMATION_DB_PATH)


async def _automation_allowed():
    if AUTOMATION_AUTO_ENTITIES:
        allowed = await household.get_automation_allowed_entities()
        return frozenset(allowed) | {"sun.sun", "sensor.hivemind_outside_temp"}
    return AUTOMATION_ALLOWED


async def _automation_entities():
    if AUTOMATION_AUTO_ENTITIES:
        items = list(await household.get_automation_entities())
        seen_ids = {str(item.get("entity_id") or "") for item in items}
        need_sun = "sun.sun" not in seen_ids
        need_temp = "sensor.hivemind_outside_temp" not in seen_ids
        if need_sun or need_temp:
            profile = _home_config_store.get_config().get("profile") or {}
            snap = await weather.fetch_weather(profile)
            sun_state = str(snap.get("sun_state") or "above_horizon")
            today = snap.get("today") or {}
            if need_sun:
                sr = today.get("sunrise")
                ss = today.get("sunset")
                sub = (
                    f"{'Above horizon' if sun_state == 'above_horizon' else 'Below horizon'}"
                    + (f" · Sunrise {sr}" if sun_state != "above_horizon" and sr else "")
                    + (f" · Sunset {ss}" if sun_state == "above_horizon" and ss else "")
                    + " (Built-in Weather)"
                )
                items.append({
                    "entity_id": "sun.sun",
                    "name": "Sun (Built-in Weather)",
                    "domain": "sun",
                    "group": "Sun",
                    "source": "hivemind_weather",
                    "subtitle": sub,
                    "state": sun_state,
                })
            if need_temp and snap.get("temperature_c") is not None:
                t_c = float(snap["temperature_c"])
                items.append({
                    "entity_id": "sensor.hivemind_outside_temp",
                    "name": f"Outside Temperature ({snap.get('location_name') or 'Weather'})",
                    "domain": "sensor",
                    "group": "Sensors",
                    "source": "hivemind_weather",
                    "unit": "°C",
                    "subtitle": f"{t_c:.1f}°C · {snap.get('condition') or 'Weather'}",
                    "state": str(t_c),
                })
        return items
    return automation_runtime.entity_catalog(AUTOMATION_ALLOWED)


async def _automation_presence_with_weather(entities: set[str]) -> dict[str, str]:
    states = await household.automation_presence(entities)
    if "sun.sun" in entities and "sun.sun" not in states or "sensor.hivemind_outside_temp" in entities and "sensor.hivemind_outside_temp" not in states:
        profile = _home_config_store.get_config().get("profile") or {}
        w_states = await weather.get_automation_weather_states(profile)
        for key in ("sun.sun", "sensor.hivemind_outside_temp"):
            if key in entities and key not in states and key in w_states:
                states[key] = w_states[key]
    return states


async def _apply_automation_action(action):
    if action["kind"] == "light":
        return await household.set_hue_light(action["entity"], action["state"] == "on", action.get("brightness"))
    if action["kind"] == "scene":
        return await household.activate_hue_scene(action["entity"])
    if action["kind"] == "climate":
        return await household.set_climate({"entity_id": action["entity"], "temperature": action["temperature"]})
    raise ValueError("Unsupported automation action.")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await asyncio.to_thread(init_db)
    await asyncio.to_thread(incident_store.init)
    await asyncio.to_thread(router.get_layer2_status)
    async with household.http_pool(), router.http_pool():
        tasks = [asyncio.create_task(heartbeat_scheduler()), asyncio.create_task(power_sampler_loop()),
                 asyncio.create_task(household.telegram_poll_loop(_run_unified_reply))]
        if AUTOMATION_RUNNER:
            try:
                automation_store = await asyncio.to_thread(_get_automation_store)
            except (OSError, sqlite3.Error, ValueError, RuntimeError):
                logging.getLogger(__name__).error("Automation runner disabled because its dedicated database is unavailable.")
            else:
                runner = automation_runtime.Runner(
                    automation_store, _automation_allowed, _automation_presence_with_weather, _apply_automation_action)
                tasks.append(asyncio.create_task(automation_runtime.serve(
                    runner, AUTOMATION_DB_PATH.with_suffix(".runner.lock"))))
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await _STATUS_CACHE.close()


class SelectiveGZipMiddleware:
    """Compress eligible HTTP payloads >= 500 bytes while keeping SSE streaming unbuffered."""

    _SKIP_PREFIXES = ("/api/chat/stream", "/api/voice/")
    _SKIP_EXACT = {"/app/hivemind-latest.apk"}

    def __init__(self, app: Any, minimum_size: int = 500, compresslevel: int = 6) -> None:
        self.app = app
        self._gzip = GZipMiddleware(app, minimum_size=minimum_size, compresslevel=compresslevel)

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        path = str(scope.get("path") or "")
        if path in self._SKIP_EXACT or path.startswith(self._SKIP_PREFIXES):
            await self.app(scope, receive, send)
            return
        await self._gzip(scope, receive, send)


app = FastAPI(title="Hivemind Director", version=DIRECTOR_VERSION, lifespan=lifespan)
app.add_middleware(IncidentMiddleware, store=incident_store)
app.add_middleware(ops.TelemetryMiddleware, store=_telemetry_store)
app.add_middleware(PortalRequestGuard)
app.add_middleware(health_routes.HealthPrivacy)
app.add_middleware(SelectiveGZipMiddleware, minimum_size=500, compresslevel=6)
# The shared Director worker owns only the disabled placeholder. Route Health's prefix to
# the differently privileged private service when the owner explicitly enables it.
app.include_router(health_routes.health_router(
    _get_health_store if HEALTH_LAN_MODE else None,
    get_credentials=_get_health_credentials if HEALTH_LAN_MODE else None,
    providers=_health_providers() if HEALTH_LAN_MODE else None,
    lan_mode=HEALTH_LAN_MODE,
    ha_sync=household.get_ha_health_readings if HEALTH_LAN_MODE else None,
))


@app.get("/api/health/entry")
async def api_health_entry(response: Response):
    """Expose only the configured private destination, not a Health session."""
    response.headers["Cache-Control"] = "no-store"
    url = health_routes.trusted_origin(os.getenv("DIRECTOR_HEALTH_LAUNCH_URL", ""))
    return {"url": url or None}

app.include_router(scene_studio_routes.router_for(
    _get_scene_studio_store, household.get_scene_studio_catalog, household.apply_scene_studio_light,
    apply_enabled=os.environ.get("DIRECTOR_SCENE_STUDIO_APPLY") == "1",
))
app.include_router(automation_routes.router_for(
    _get_automation_store, allowed=AUTOMATION_ALLOWED, runner_enabled=AUTOMATION_RUNNER,
    live_available=AUTOMATION_LIVE, entity_provider=_automation_entities,
    allowed_provider=_automation_allowed, apply_action=_apply_automation_action,
    sweep_plan=LIGHT_SWEEP_PLAN, sweep_approval=LIGHT_SWEEP_APPROVAL,
    sweep_preflight=household.automation_sweep_preflight, sweep_pulse=household.automation_sweep_pulse,
))
DIST_ASSETS_DIR = STATIC_DIR / "dist" / "assets"


class ChatRequest(BaseModel):
    message: str = Field(..., min_length=1)
    auto_route: bool = True
    speaker: str = "Owner"
    conversation_id: str | None = None


class SoulUpdateRequest(BaseModel):
    content: str = Field(..., min_length=10)


class EscalateRequest(BaseModel):
    goal: str = Field(..., min_length=1)
    target: str = "Gemini / ChatGPT / Codex / Antigravity"


class TakeawayRequest(BaseModel):
    title: str = "System 2 Takeaway"
    text: str = Field(..., min_length=5)


class PowerRateRequest(BaseModel):
    eur_per_kwh: float = Field(..., gt=0.0, lt=5.0)


@app.api_route("/assets/{name}", methods=["GET", "HEAD"], include_in_schema=False)
def frontend_asset(name: str):
    asset = portal_asset(DIST_ASSETS_DIR, name, build=True)
    if asset is None:
        raise HTTPException(status_code=404, detail="Frontend asset not found.")
    return FileResponse(asset, headers={"Cache-Control": "public, max-age=31536000, immutable",
                                        "X-Content-Type-Options": "nosniff"})


@app.api_route("/static/{name}", methods=["GET", "HEAD"], include_in_schema=False)
def portal_metadata(name: str):
    asset = portal_asset(STATIC_DIR, name)
    if asset is None:
        raise HTTPException(status_code=404, detail="Portal asset not found.")
    return FileResponse(asset, headers={"Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff"})


@app.get("/")
def index():
    dist = STATIC_DIR / "dist"
    entry = dist / "index.html"
    if not dist.is_symlink() and not entry.is_symlink() and entry.is_file():
        return FileResponse(entry, headers={"Cache-Control": "no-cache"})
    return FileResponse(STATIC_DIR / "index.html", status_code=503, headers={
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "X-Content-Type-Options": "nosniff",
    })


@app.get("/health")
def health() -> dict[str, Any]:
    return {"status": "ok", "service": "director"}


@app.get("/api/status")
async def api_status(fresh: bool = False) -> dict[str, Any]:
    return await collect_status(force=fresh)


@app.post("/api/settings/power-rate")
def api_set_power_rate(payload: PowerRateRequest) -> dict[str, Any]:
    set_setting("eur_per_kwh", f"{payload.eur_per_kwh:.4f}")
    _invalidate_status_cache()
    return _get_power_summary()


@app.get("/api/soul")
def api_get_soul() -> dict[str, Any]:
    content = router.load_soul()
    return {
        "content": content,
        "path": str(router.SOUL_PATH),
        "bytes": len(content.encode("utf-8")),
        "history": router.list_soul_history(),
    }


@app.put("/api/soul")
def api_put_soul(payload: SoulUpdateRequest) -> dict[str, Any]:
    res = router.save_soul(payload.content)
    _invalidate_status_cache()
    return res


@app.get("/api/soul/history")
def api_soul_history() -> dict[str, Any]:
    return {"items": router.list_soul_history()}


@app.get("/api/soul/history/{filename}")
def api_soul_history_file(filename: str) -> dict[str, Any]:
    target = managed_markdown(router.SOUL_HISTORY_DIR, filename, snapshots=True)
    if target is None:
        raise HTTPException(status_code=404, detail="Snapshot not found")
    return {"name": target.name, "content": target.read_text(encoding="utf-8")}


@app.get("/api/heartbeat")
def api_heartbeat(limit: int = 25) -> dict[str, Any]:
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM heartbeat_logs ORDER BY id DESC LIMIT ?", (max(1, min(100, limit)),)).fetchall()
    items = []
    for r in rows:
        d = dict(r)
        try:
            d["details"] = json.loads(d.pop("details_json") or "{}")
        except Exception:
            d["details"] = {}
        items.append(d)
    return {"items": items}


@app.post("/api/heartbeat/run")
async def api_heartbeat_run(kind: str = "pulse") -> dict[str, Any]:
    return await run_heartbeat_pulse(kind=kind)


def _auto_title(text: str) -> str:
    clean = " ".join((text or "").strip().split())
    if not clean:
        return "New Chat"
    return (clean[:48] + "...") if len(clean) > 48 else clean


def _ensure_conversation(conv_id: str | None, first_msg: str = "") -> str:
    cid = (conv_id or "").strip()
    now = now_iso()
    title = _auto_title(first_msg)
    with get_conn() as conn:
        if cid:
            row = conn.execute("SELECT id, title FROM conversations WHERE id = ?", (cid,)).fetchone()
            if row:
                new_title = title if (row["title"] == "New Chat" and first_msg.strip()) else row["title"]
                conn.execute("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?", (new_title, now, cid))
                conn.commit()
                return cid
        if not cid:
            cid = uuid.uuid4().hex[:12]
        conn.execute(
            "INSERT INTO conversations(id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
            (cid, title, now, now),
        )
        conn.commit()
        return cid


def _latest_conversation_id() -> str:
    with get_conn() as conn:
        row = conn.execute("SELECT id FROM conversations ORDER BY updated_at DESC LIMIT 1").fetchone()
        if row:
            return row["id"]
    return _ensure_conversation(None, "Hivemind Chat")


@app.get("/api/conversations")
def api_conversations() -> dict[str, Any]:
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT c.id, c.title, c.created_at, c.updated_at, COUNT(m.id) AS msg_count
            FROM conversations c
            LEFT JOIN chat_messages m ON m.conversation_id = c.id
            GROUP BY c.id
            ORDER BY c.updated_at DESC
            LIMIT 50
            """
        ).fetchall()
    return {"items": [dict(r) for r in rows]}


@app.post("/api/conversations")
def api_create_conversation() -> dict[str, Any]:
    cid = uuid.uuid4().hex[:12]
    now = now_iso()
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO conversations(id, title, created_at, updated_at) VALUES (?, 'New Chat', ?, ?)",
            (cid, now, now),
        )
        conn.commit()
    return {"id": cid, "title": "New Chat", "created_at": now, "updated_at": now, "msg_count": 0}


@app.delete("/api/conversations/{conv_id}")
def api_delete_conversation(conv_id: str) -> dict[str, Any]:
    with get_conn() as conn:
        conn.execute("DELETE FROM chat_messages WHERE conversation_id = ?", (conv_id,))
        cur = conn.execute("DELETE FROM conversations WHERE id = ?", (conv_id,))
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Conversation not found")
    return {"ok": True, "deleted": conv_id}


@app.get("/api/chat")
def api_chat_history(conversation_id: str | None = None, limit: int = 80) -> dict[str, Any]:
    cid = (conversation_id or "").strip() or _latest_conversation_id()
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?",
            (cid, max(1, min(150, limit))),
        ).fetchall()
    items = []
    for r in reversed(rows):
        d = dict(r)
        try:
            d["recalled"] = json.loads(d.pop("recalled_json") or "[]")
        except Exception:
            d["recalled"] = []
        items.append(d)
    return {"conversation_id": cid, "items": items}


def _sse(event: str, data: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


def _read_chat_context(cid: str) -> list[dict[str, Any]]:
    with get_conn() as conn:
        if cid:
            recent_rows = conn.execute(
                "SELECT role, content FROM chat_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 8",
                (cid,),
            ).fetchall()
        else:
            recent_rows = []
    return [{"role": r["role"], "content": r["content"]} for r in reversed(recent_rows)]


async def _prepare_chat_context(
    user_msg: str,
    auto_route: bool,
    conversation_id: str | None = None,
    speaker: str = "Owner",
    raw_msg: str | None = None,
) -> dict[str, Any]:
    cid = (conversation_id or "").strip()
    history = await asyncio.to_thread(_read_chat_context, cid)
    decision = await router.classify_route(user_msg, history, auto_route=auto_route)
    clean_msg = decision["clean_msg"]

    recalled: list[dict[str, Any]] = []
    graph_facts: list[dict[str, Any]] = []
    hh_ctx = f"- Active Speaker: {speaker}"
    if decision["route"] != "remember":
        async with httpx.AsyncClient(timeout=12.0) as client:
            try:
                vr, gr, hh_res = await asyncio.gather(
                    client.get(f"{VAULT_URL}/api/search", params={"q": clean_msg, "limit": 6}),
                    client.get(f"{VAULT_URL}/api/graph", params={"limit": 15}),
                    _build_household_context(raw_msg or user_msg, speaker),
                    return_exceptions=True,
                )
                if not isinstance(vr, Exception) and vr.status_code == 200:
                    recalled = vr.json().get("items", [])
                if not isinstance(gr, Exception) and gr.status_code == 200:
                    graph_facts = gr.json().get("relations", [])
                if not isinstance(hh_res, Exception) and isinstance(hh_res, str):
                    hh_ctx = hh_res
            except Exception:
                pass
    return {
        "history": history,
        "decision": decision,
        "recalled": recalled,
        "graph_facts": graph_facts,
        "hh_ctx": hh_ctx,
    }


def _save_turn(
    user_msg: str,
    reply: str,
    recalled_brief: list[dict[str, Any]],
    tier: str,
    engine: str,
    reason: str,
    latency_ms: int,
    conversation_id: str = "default",
) -> str:
    ts = now_iso()
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO chat_messages(role, content, recalled_json, tier, engine, route_reason, latency_ms, created_at, conversation_id) VALUES ('user', ?, '[]', 'user', 'human', '', 0, ?, ?)",
            (user_msg, ts, conversation_id),
        )
        conn.execute(
            "INSERT INTO chat_messages(role, content, recalled_json, tier, engine, route_reason, latency_ms, created_at, conversation_id) VALUES ('assistant', ?, ?, ?, ?, ?, ?, ?, ?)",
            (reply, json.dumps(recalled_brief), tier, engine, reason, latency_ms, ts, conversation_id),
        )
        conn.commit()
    return ts


async def _build_household_context(user_msg: str, speaker: str) -> str:
    low = user_msg.lower()
    sections: list[str] = [f"- Active Speaker: {speaker}"]
    want_movies = low.startswith("/movies") or any(
        w in low for w in ("movie", "film", "watch", "cinemind", "together", "show", "tv", "series", "continue watching", "watchlist")
    )
    want_home = low.startswith("/home") or low.startswith("/status") or any(
        w in low for w in (
            "light", "lights", "lamp", "scene", "home assistant", "temperature", "thermostat",
            "living room", "turn on", "turn off", "backyard", "garden", "front", "garden",
            "frontyard", "hue", "sensor", "motion", "doorbell", "camera", "outside", "hallway",
            "bedroom", "office", "guest_room", "roof_terrace", "pink", "airco", "turned on", "turned off",
            "on right now", "status", "/status",
        )
    )
    want_net = low.startswith("/status") or any(
        w in low for w in ("wifi", "wi-fi", "unifi", "access point", "u7", "network", "homebase", "devices", "/status")
    )
    if want_movies:
        cm_ctx = await asyncio.to_thread(household.format_cinemind_context, speaker)
        sections.append(f"### Live CineMind Household State\n{cm_ctx}")
    if want_home and household._ha_token():
        ha_ctx = await household.format_ha_context()
        sections.append(f"### Live Home Assistant Entities (Authoritative Live State — always prefer over Vault memories)\n{ha_ctx}")
    if want_net:
        try:
            ov = await asyncio.to_thread(unifi_bridge.get_overview)
            if ov.get("connected"):
                summary = ov.get("summary") or {}
                ssids = [str(w.get("name")) for w in (ov.get("wlans") or []) if isinstance(w, dict) and w.get("name")]
                net_lines = [
                    f"- SSIDs: {', '.join(ssids) or '(none)'}",
                    f"- APs online: {summary.get('aps_online', 0)}/{summary.get('aps_total', 0)} | Connected clients: {summary.get('clients_total', 0)} | Site LED enabled: {summary.get('site_led_enabled')}",
                ]
                for ap in ov.get("aps") or []:
                    st = "online" if ap.get("state") == 1 else "offline"
                    net_lines.append(
                        f"- {ap.get('name')}: {st}, {ap.get('num_sta', 0)} clients, LED={ap.get('led_override')}"
                    )
                sections.append("### Live UniFi Network State\n" + "\n".join(net_lines))
        except Exception as exc:
            sections.append(f"### Live UniFi Network State\n- Unavailable: {str(exc).splitlines()[0][:100]}")
    return "\n".join(sections)


def _strip_household_prefix(msg: str) -> str:
    s = msg.strip()
    for pref in ("/movies ", "/home ", "/status "):
        if s.lower().startswith(pref):
            return s[len(pref):].strip() or "Summarize current status."
    if s.lower() == "/status":
        return "Summarize current household, system, and network status."
    if s.lower() in {"/movies", "/home"}:
        return "Summarize current status."
    return s


async def _save_remember(clean_msg: str, source: str, tag: str) -> dict[str, Any]:
    async with httpx.AsyncClient(timeout=15.0) as c:
        r = await c.post(
            f"{VAULT_URL}/api/memories",
            json={
                "title": clean_msg[:72],
                "content": clean_msg,
                "category": "preference",
                "tags": [tag],
                "source": source,
                "importance": 4,
                "dedupe": True,
            },
        )
        if r.status_code >= 400:
            raise HTTPException(status_code=r.status_code, detail=r.text)
        return r.json()


async def _maybe_propose_action(raw_msg: str, speaker: str, cid: str) -> dict[str, Any] | None:
    try:
        with get_conn() as conn:
            return await tools.propose_action_from_message(raw_msg, speaker, conn=conn, conversation_id=cid)
    except Exception:
        return None


async def _climate_chat_turn(raw_msg: str, speaker: str, cid: str, t0: float) -> dict[str, Any]:
    proposal = await _maybe_propose_action(raw_msg, speaker, cid)
    if proposal:
        reply = proposal["summary"] + ". Confirm or cancel below. Nothing has changed yet."
    else:
        reply = ("No climate change was made. Open Home → Climate to check the device, or name one device "
                 "and a supported setting, for example “Set the airco to 21°C” or “Switch the airco to cool”.")
    ms = int((time.perf_counter() - t0) * 1000)
    ts = await asyncio.to_thread(_save_turn, raw_msg, reply, [], "L1", "climate", "Climate control", ms, cid)
    result = {"conversation_id": cid, "reply": reply, "tier": "L1", "engine": "climate",
              "reason": "Climate control", "recalled": [], "latency_ms": ms, "created_at": ts}
    if proposal:
        result["action_proposal"] = proposal
    return result


def _build_chat_prompt(
    ctx: dict[str, Any],
    proposal: dict[str, Any] | None = None,
) -> str:
    base = (
        router.build_unified_system_prompt(router.load_soul(), ctx["recalled"], ctx.get("graph_facts"))
        + "\n\n## Household Context\n"
        + ctx["hh_ctx"]
    )
    if proposal:
        base += (
            f"\n\n## Pending Action Confirmation\n"
            f"- Prepared action ({proposal['id']}): {proposal['summary']}\n"
            "- IMPORTANT: Repeat ONLY that exact summary cleanly in 1 short sentence and tell the user to click Confirm or Cancel on the card below. Do NOT invent different room states, ON/OFF claims, or percentages."
        )
    return base


async def _run_unified_reply(user_msg: str, speaker: str = "Owner") -> str:
    raw = user_msg.strip()
    cid = await asyncio.to_thread(_ensure_conversation, "telegram", f"Telegram ({speaker})")
    if raw.lower().startswith("/dream"):
        res = await run_sleep_consolidation()
        return res["heartbeat"]["summary"]
    if tools.is_climate_request(raw):
        return "Open Director → Ask to request a climate change and confirm it there. Nothing changed."
    cleaned_input = _strip_household_prefix(raw)
    ctx = await _prepare_chat_context(cleaned_input, True, cid, speaker=speaker, raw_msg=raw)
    decision = ctx["decision"]
    clean_msg = decision["clean_msg"]
    recalled = ctx["recalled"]
    history = ctx["history"]
    recalled_brief = [{"id": m["id"], "title": m["title"], "category": m["category"]} for m in recalled]

    if decision["route"] == "remember":
        if not clean_msg:
            return "Include a fact after /remember."
        saved = await _save_remember(clean_msg, "telegram", "telegram-remember")
        reply = f"Saved to Memory Vault as #{saved.get('id')}: {clean_msg}"
        await asyncio.to_thread(_save_turn, f"[{speaker}] {raw}", reply, recalled_brief, "L1", "memory-vault", decision["reason"], 0, cid)
        return reply

    proposal = await _maybe_propose_action(raw, speaker, cid)
    sys_prompt = await asyncio.to_thread(_build_chat_prompt, ctx, proposal)
    messages = [{"role": "system", "content": sys_prompt}, *history[-6:], {"role": "user", "content": clean_msg}]
    t0 = time.perf_counter()
    chunks = [tok async for tok in router.stream_local_ollama(messages)]
    reply = "".join(chunks).strip()
    if proposal:
        reply += f"\n\nPending confirmation ({proposal['id']}): {proposal['summary']} — confirm in Director UI."
    ms = int((time.perf_counter() - t0) * 1000)
    await asyncio.to_thread(_save_turn, f"[{speaker}] {raw}", reply, recalled_brief, "L1", CHAT_MODEL, decision["reason"], ms, cid)
    return reply


async def _stream_antigravity_with_timeout(
    aiter: AsyncIterator[str],
    first_token_timeout: float = 35.0,
    total_timeout: float = 90.0,
) -> AsyncIterator[str]:
    deadline = time.monotonic() + total_timeout
    first = True
    try:
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError("antigravity-sdk exceeded total stream timeout")
            step_timeout = min(first_token_timeout if first else 30.0, rem)
            try:
                tok = await asyncio.wait_for(aiter.__anext__(), timeout=step_timeout)
            except StopAsyncIteration:
                break
            except asyncio.TimeoutError as exc:
                phase = "first token" if first else "next token"
                raise TimeoutError(f"antigravity-sdk timed out waiting for {phase}") from exc
            first = False
            yield tok
    finally:
        aclose = getattr(aiter, "aclose", None)
        if callable(aclose):
            try:
                await aclose()
            except Exception:
                pass


@app.post("/api/chat/stream")
async def api_chat_stream(payload: ChatRequest):
    raw_msg = payload.message.strip()
    speaker = (payload.speaker or "Owner").strip() or "Owner"
    cid = await asyncio.to_thread(_ensure_conversation, payload.conversation_id, raw_msg)

    async def event_gen() -> AsyncIterator[str]:
        t0 = time.perf_counter()
        if raw_msg.lower().startswith("/dream"):
            yield _sse("route", {"tier": "L1", "engine": "sleep-cycle", "reason": "Explicit /dream sleep consolidation"})
            res = await run_sleep_consolidation()
            reply = res["heartbeat"]["summary"]
            ms = int((time.perf_counter() - t0) * 1000)
            ts = await asyncio.to_thread(_save_turn, raw_msg, reply, [], "L1", "sleep-cycle", "Explicit /dream", ms, cid)
            yield _sse("delta", {"text": reply})
            yield _sse("done", {"conversation_id": cid, "reply": reply, "tier": "L1", "engine": "sleep-cycle", "reason": "Explicit /dream", "recalled": [], "latency_ms": ms, "created_at": ts})
            return

        if tools.is_climate_request(raw_msg):
            turn = await _climate_chat_turn(raw_msg, speaker, cid, t0)
            if turn.get("action_proposal"):
                yield _sse("action_proposal", turn["action_proposal"])
            yield _sse("delta", {"text": turn["reply"]})
            yield _sse("done", turn)
            return

        yield _sse("status", {"phase": "recalling", "text": "Recalling Soul & Sovereign Vault..."})
        search_input = _strip_household_prefix(raw_msg)
        ctx = await _prepare_chat_context(search_input, payload.auto_route, cid, speaker=speaker, raw_msg=raw_msg)
        decision = ctx["decision"]
        clean_msg = decision["clean_msg"]
        recalled = ctx["recalled"]
        history = ctx["history"]
        recalled_brief = [{"id": m["id"], "title": m["title"], "category": m["category"]} for m in recalled]

        yield _sse("recalled", {"items": recalled_brief})

        # Handle /remember directly
        if decision["route"] == "remember":
            yield _sse("route", {"tier": "L1", "engine": "memory-vault", "reason": decision["reason"]})
            if not clean_msg:
                reply = "Give me a fact after `/remember`, e.g. `/remember Alex prefers warm evening lighting`."
            else:
                saved = await _save_remember(clean_msg, "chat_command", "chat-remember")
                reply = f"Saved to Sovereign Memory Vault as **#{saved.get('id')}**: _{clean_msg}_"
            ms = int((time.perf_counter() - t0) * 1000)
            ts = await asyncio.to_thread(_save_turn, raw_msg, reply, recalled_brief, "L1", "memory-vault", decision["reason"], ms, cid)
            yield _sse("delta", {"text": reply})
            yield _sse("done", {"conversation_id": cid, "reply": reply, "tier": "L1", "engine": "memory-vault", "reason": decision["reason"], "recalled": recalled_brief, "latency_ms": ms, "created_at": ts})
            return

        proposal = await _maybe_propose_action(raw_msg, speaker, cid)
        if proposal:
            yield _sse("action_proposal", proposal)

        sys_prompt = await asyncio.to_thread(_build_chat_prompt, ctx, proposal)
        route = decision["route"]
        reason = decision["reason"]
        tier = "L1"
        engine = CHAT_MODEL
        fallback_note = ""

        l2 = await asyncio.to_thread(router.get_layer2_status)
        if route in {"codex", "gemini", "claude", "antigravity"} and not (l2.get(route) or {}).get("ready"):
            login_hint = (l2.get(route) or {}).get("login_cmd", "System -> Integrations")
            fallback_note = f"\n\n_(Note: `{route}` isn't signed in yet — using `{CHAT_MODEL}`. Configure anytime in {login_hint}.)_"
            reason = f"{reason} (fallback to L1: {route} not signed in)"
            route = "local"

        if route == "codex":
            tier, engine = "L2", (l2["codex"].get("version") or "openai")
        elif route == "gemini":
            tier, engine = "L2", (l2["gemini"].get("version") or "gemini")
        elif route == "claude":
            tier, engine = "L2", ((l2.get("claude") or {}).get("version") or "claude")
        elif route == "antigravity":
            tier, engine = "L2", f"antigravity-sdk {l2['antigravity'].get('version') or ''}".strip()

        yield _sse("route", {"tier": tier, "engine": engine, "reason": reason})

        chunks: list[str] = []
        try:
            if route == "codex":
                yield _sse("status", {"phase": "thinking", "text": f"Asking {engine}..."})
                txt = await router.run_codex_cli(sys_prompt, history, clean_msg)
                chunks.append(txt)
                yield _sse("delta", {"text": txt})
            elif route == "gemini":
                yield _sse("status", {"phase": "thinking", "text": f"Asking {engine}..."})
                txt = await router.run_gemini_cli(sys_prompt, history, clean_msg)
                chunks.append(txt)
                yield _sse("delta", {"text": txt})
            elif route == "claude":
                yield _sse("status", {"phase": "thinking", "text": f"Asking {engine}..."})
                txt = await router.run_anthropic_api(sys_prompt, history, clean_msg)
                chunks.append(txt)
                yield _sse("delta", {"text": txt})
            elif route == "antigravity":
                yield _sse("status", {"phase": "thinking", "text": f"Streaming via {engine}..."})
                async for tok in _stream_antigravity_with_timeout(
                    router.stream_antigravity_sdk(sys_prompt, history, clean_msg),
                    first_token_timeout=35.0,
                    total_timeout=90.0,
                ):
                    chunks.append(tok)
                    yield _sse("delta", {"text": tok})
            else:
                messages = [{"role": "system", "content": sys_prompt}, *history[-6:], {"role": "user", "content": clean_msg}]
                async for tok in router.stream_local_ollama(messages):
                    chunks.append(tok)
                    yield _sse("delta", {"text": tok})
            if route != "local" and not "".join(chunks).strip():
                raise RuntimeError(f"{engine} returned no output (likely rate-limited)")
        except Exception as exc:
            err_short = str(exc).splitlines()[0][:140]
            if route != "local":
                chunks.clear()
                tier, engine = "L1", CHAT_MODEL
                reason = f"L2 error fallback ({err_short})"
                yield _sse("route", {"tier": tier, "engine": engine, "reason": reason})
                messages = [{"role": "system", "content": sys_prompt}, *history[-6:], {"role": "user", "content": clean_msg}]
                try:
                    async for tok in router.stream_local_ollama(messages):
                        chunks.append(tok)
                        yield _sse("delta", {"text": tok})
                    fallback_note = f"\n\n_(Layer 2 hit an error so Layer 1 `{CHAT_MODEL}` took over: {err_short})_"
                except Exception as l1_exc:
                    err_txt = f"Layer 2 error ({err_short}) and Layer 1 fallback error: {l1_exc}"
                    chunks.append(err_txt)
                    yield _sse("delta", {"text": err_txt})
            else:
                cloud_pick = router.pick_cloud_fallback(l2)
                if cloud_pick:
                    chunks.clear()
                    tier = "L2"
                    engine = (l2.get(cloud_pick) or {}).get("version") or cloud_pick
                    reason = "Cloud API (local Ollama offline)"
                    yield _sse("route", {"tier": tier, "engine": engine, "reason": reason})
                    try:
                        if cloud_pick == "codex":
                            txt = await router.run_codex_cli(sys_prompt, history, clean_msg)
                        elif cloud_pick == "gemini":
                            txt = await router.run_gemini_cli(sys_prompt, history, clean_msg)
                        elif cloud_pick == "claude":
                            txt = await router.run_anthropic_api(sys_prompt, history, clean_msg)
                        else:
                            parts = [tok async for tok in _stream_antigravity_with_timeout(
                                router.stream_antigravity_sdk(sys_prompt, history, clean_msg),
                                first_token_timeout=35.0,
                                total_timeout=90.0,
                            )]
                            txt = "".join(parts)
                        chunks.append(txt)
                        yield _sse("delta", {"text": txt})
                    except Exception as c_exc:
                        err_txt = f"Cloud fallback ({cloud_pick}) error: {c_exc}"
                        chunks.append(err_txt)
                        yield _sse("delta", {"text": err_txt})
                else:
                    fallback_note = ""
                    tier, engine = "L1", "setup-hint"
                    missing_model = ("HTTP 404" in err_short) or ("not found" in err_short.lower())
                    reason = "Ollama connected — local model not pulled yet" if missing_model else "No local Ollama or cloud API key configured"
                    yield _sse("route", {"tier": tier, "engine": engine, "reason": reason})
                    hint = (
                        f"Ollama is connected, but the local model (`{CHAT_MODEL}`) hasn't been downloaded yet. "
                        f"Click **Pull {CHAT_MODEL}** in the top banner (or **System → Integrations → Local Ollama AI**) to download it."
                        if missing_model
                        else (
                            "No AI engine is connected yet.\n\n"
                            "- **Easiest (Cloud API):** Open **System → Integrations**, click **API Key** on OpenAI, Gemini, or Claude, and paste your key.\n"
                            "- **100% Local (Ollama):** Restart with `docker compose --profile local-ai up -d` (and pull `qwen2.5:3b`)."
                        )
                    )
                    chunks.append(hint)
                    yield _sse("delta", {"text": hint})

        if fallback_note:
            chunks.append(fallback_note)
            yield _sse("delta", {"text": fallback_note})

        full_reply = "".join(chunks).strip()
        ms = int((time.perf_counter() - t0) * 1000)
        ts = await asyncio.to_thread(_save_turn, raw_msg, full_reply, recalled_brief, tier, engine, reason, ms, cid)
        done_payload: dict[str, Any] = {
            "conversation_id": cid,
            "reply": full_reply,
            "tier": tier,
            "engine": engine,
            "reason": reason,
            "recalled": recalled_brief,
            "latency_ms": ms,
            "created_at": ts,
        }
        if proposal:
            done_payload["action_proposal"] = proposal
        yield _sse("done", done_payload)

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@app.post("/api/chat")
async def api_chat(payload: ChatRequest) -> dict[str, Any]:
    t0 = time.perf_counter()
    raw_msg = payload.message.strip()
    speaker = (payload.speaker or "Owner").strip() or "Owner"
    cid = await asyncio.to_thread(_ensure_conversation, payload.conversation_id, raw_msg)
    if raw_msg.lower().startswith("/dream"):
        res = await run_sleep_consolidation()
        reply = res["heartbeat"]["summary"]
        ms = int((time.perf_counter() - t0) * 1000)
        ts = await asyncio.to_thread(_save_turn, raw_msg, reply, [], "L1", "sleep-cycle", "Explicit /dream", ms, cid)
        return {"conversation_id": cid, "reply": reply, "tier": "L1", "engine": "sleep-cycle", "reason": "Explicit /dream", "recalled": [], "latency_ms": ms, "created_at": ts}

    if tools.is_climate_request(raw_msg):
        return await _climate_chat_turn(raw_msg, speaker, cid, t0)

    ctx = await _prepare_chat_context(_strip_household_prefix(raw_msg), payload.auto_route, cid, speaker=speaker, raw_msg=raw_msg)
    decision = ctx["decision"]
    clean_msg = decision["clean_msg"]
    recalled = ctx["recalled"]
    history = ctx["history"]
    recalled_brief = [{"id": m["id"], "title": m["title"], "category": m["category"]} for m in recalled]

    if decision["route"] == "remember":
        saved = await _save_remember(clean_msg, "chat_command", "chat-remember")
        reply = f"Saved to Sovereign Memory Vault as #{saved.get('id')}: {clean_msg}"
        ms = int((time.perf_counter() - t0) * 1000)
        ts = await asyncio.to_thread(_save_turn, raw_msg, reply, recalled_brief, "L1", "memory-vault", decision["reason"], ms, cid)
        return {"conversation_id": cid, "reply": reply, "tier": "L1", "engine": "memory-vault", "reason": decision["reason"], "recalled": recalled_brief, "latency_ms": ms, "created_at": ts}

    proposal = await _maybe_propose_action(raw_msg, speaker, cid)
    sys_prompt = await asyncio.to_thread(_build_chat_prompt, ctx, proposal)
    messages = [{"role": "system", "content": sys_prompt}, *history[-6:], {"role": "user", "content": clean_msg}]
    tier, engine, reason = "L1", CHAT_MODEL, decision["reason"]
    route = decision["route"]
    l2 = await asyncio.to_thread(router.get_layer2_status)
    try:
        if route == "codex" and (l2.get("codex") or {}).get("ready"):
            tier, engine = "L2", (l2["codex"].get("version") or "openai")
            reply = await router.run_codex_cli(sys_prompt, history, clean_msg)
        elif route == "gemini" and (l2.get("gemini") or {}).get("ready"):
            tier, engine = "L2", (l2["gemini"].get("version") or "gemini")
            reply = await router.run_gemini_cli(sys_prompt, history, clean_msg)
        elif route == "claude" and (l2.get("claude") or {}).get("ready"):
            tier, engine = "L2", ((l2.get("claude") or {}).get("version") or "claude")
            reply = await router.run_anthropic_api(sys_prompt, history, clean_msg)
        else:
            chunks = [tok async for tok in router.stream_local_ollama(messages)]
            reply = "".join(chunks).strip()
    except Exception as exc:
        err_short = str(exc).splitlines()[0][:140]
        cloud_pick = router.pick_cloud_fallback(l2)
        if cloud_pick == "codex":
            tier, engine, reason = "L2", (l2["codex"].get("version") or "openai"), "Cloud API (local Ollama offline)"
            reply = await router.run_codex_cli(sys_prompt, history, clean_msg)
        elif cloud_pick == "gemini":
            tier, engine, reason = "L2", (l2["gemini"].get("version") or "gemini"), "Cloud API (local Ollama offline)"
            reply = await router.run_gemini_cli(sys_prompt, history, clean_msg)
        elif cloud_pick == "claude":
            tier, engine, reason = "L2", ((l2.get("claude") or {}).get("version") or "claude"), "Cloud API (local Ollama offline)"
            reply = await router.run_anthropic_api(sys_prompt, history, clean_msg)
        elif ("HTTP 404" in err_short) or ("not found" in err_short.lower()):
            tier, engine, reason = "L1", "setup-hint", "Ollama connected — local model not pulled yet"
            reply = (
                f"Ollama is connected, but the local model (`{CHAT_MODEL}`) hasn't been downloaded yet. "
                f"Click Pull {CHAT_MODEL} in the top banner (or System -> Integrations -> Local Ollama AI) to download it."
            )
        else:
            tier, engine, reason = "L1", "setup-hint", "No local Ollama or cloud API key configured"
            reply = (
                "No AI engine is connected yet. Paste an OpenAI, Gemini, or Anthropic API key under "
                "System -> Integrations, or start Ollama via `docker compose --profile local-ai up -d`."
            )
    ms = int((time.perf_counter() - t0) * 1000)
    ts = await asyncio.to_thread(_save_turn, raw_msg, reply, recalled_brief, tier, engine, reason, ms, cid)
    resp: dict[str, Any] = {
        "conversation_id": cid,
        "reply": reply,
        "tier": tier,
        "engine": engine,
        "reason": reason,
        "recalled": recalled_brief,
        "latency_ms": ms,
        "created_at": ts,
    }
    if proposal:
        resp["action_proposal"] = proposal
    return resp


@app.get("/api/chat/actions")
def api_chat_actions(conversation_id: str | None = None, status: str | None = None, limit: int = 30) -> dict[str, Any]:
    with get_conn() as conn:
        items = tools.list_actions(conn, conversation_id=conversation_id, status=status, limit=limit)
    return {"items": items, "count": len(items)}


@app.post("/api/chat/actions/{action_id}/confirm")
async def api_chat_action_confirm(action_id: str) -> dict[str, Any]:
    with get_conn() as conn:
        try:
            return await tools.execute_action(conn, action_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/chat/actions/{action_id}/cancel")
def api_chat_action_cancel(action_id: str) -> dict[str, Any]:
    with get_conn() as conn:
        try:
            return tools.cancel_action(conn, action_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))


@app.post("/api/vision")
async def api_vision(
    file: UploadFile = File(...),
    prompt: str = Form("Describe what is in this image concisely and clearly."),
    conversation_id: str | None = Form(None),
) -> dict[str, Any]:
    raw = await _read_limited(file, MAX_VISION_BYTES)
    if not raw:
        raise HTTPException(status_code=400, detail="Empty image upload")
    b64 = base64.b64encode(raw).decode("ascii")
    t0 = time.perf_counter()
    async with httpx.AsyncClient(timeout=60.0) as client:
        r = await client.post(
            f"{router.get_ollama_url()}/api/chat",
            json={"model": VISION_MODEL, "stream": False, "messages": [{"role": "user", "content": prompt.strip(), "images": [b64]}]},
        )
        if r.status_code != 200:
            raise HTTPException(status_code=502, detail=f"Ollama vision error: {r.text}")
        reply = router.clean_llm_reply(r.json().get("message", {}).get("content", ""))

    ms = int((time.perf_counter() - t0) * 1000)
    user_note = f"[Photo: {file.filename or 'image'}] {prompt.strip()}"
    cid = _ensure_conversation(conversation_id, user_note)
    ts = _save_turn(user_note, reply, [{"title": f"Local Vision ({VISION_MODEL})"}], "L1", VISION_MODEL, "Local image inspection", ms, cid)
    return {"conversation_id": cid, "reply": reply, "model": VISION_MODEL, "created_at": ts}


@app.post("/api/escalate")
async def api_escalate(payload: EscalateRequest) -> dict[str, Any]:
    recalled: list[dict[str, Any]] = []
    async with httpx.AsyncClient(timeout=15.0) as client:
        try:
            vr = await client.get(f"{VAULT_URL}/api/search", params={"q": payload.goal, "limit": 6})
            if vr.status_code == 200:
                recalled = vr.json().get("items", [])
        except Exception:
            pass
    st = await collect_status()
    mem_lines = "\n".join(f"- [{m['category']}] {m['title']}: {m['content']}" for m in recalled) or "- (none)"
    brief = (
        f"### System 2 Context Brief (Prepared by Hivemind Director for {payload.target})\n\n"
        f"**Host:** {st['hostname']} ({HOST_IP}) | **CPU:** {st['cpu']['percent']}% | "
        f"**RAM:** {st['ram']['used_gb']}/{st['ram']['total_gb']} GB | "
        f"**Power:** {st['power'].get('watts','?')}W | "
        f"**GPU:** {st['gpu'].get('name', 'Local GPU')} ({st['gpu'].get('temp_c', '?')}C)\n\n"
        f"**Relevant Sovereign Vault Context:**\n{mem_lines}\n\n"
        f"**Task / Question:**\n{payload.goal.strip()}\n"
    )
    return {"brief": brief, "recalled_count": len(recalled)}


@app.post("/api/ingest-takeaway")
async def api_ingest_takeaway(payload: TakeawayRequest) -> dict[str, Any]:
    prompt = (
        "Distill this System 2 response into 1 to 3 concise, durable memory facts worth saving long-term. "
        'Return JSON: {"memories":[{"title":"short title","content":"concise durable fact","category":"project|hardware|household|preference|general","importance":4}]}.\n\n'
        f"Topic: {payload.title}\n\n{payload.text[:6000]}"
    )
    saved = []
    async with httpx.AsyncClient(timeout=40.0) as client:
        r = await client.post(
            f"{router.get_ollama_url()}/api/chat",
            json={"model": CHAT_MODEL, "stream": False, "think": False, "format": "json", "messages": [{"role": "user", "content": prompt}]},
        )
        items = []
        if r.status_code == 200:
            try:
                items = json.loads(router.clean_llm_reply(r.json().get("message", {}).get("content", "{}"))).get("memories") or []
            except Exception:
                items = []
        if not items:
            items = [{"title": payload.title, "content": payload.text[:1000], "category": "general", "importance": 3}]
        for m in items[:3]:
            res = await client.post(
                f"{VAULT_URL}/api/memories",
                json={"title": m.get("title") or payload.title, "content": m["content"], "category": m.get("category") or "general", "tags": ["system2-takeaway"], "source": "system2_handoff", "importance": int(m.get("importance") or 4), "dedupe": True},
            )
            if res.status_code == 200:
                saved.append(res.json())
    return {"saved": saved, "count": len(saved)}


class LocalVaultStore:
    """Embedded SQLite memory & knowledge-graph fallback when standalone vault sidecar isn't running."""

    def __init__(self, conn_factory) -> None:
        self._conn_factory = conn_factory

    def _ensure(self, conn: sqlite3.Connection) -> None:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS local_memories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT 'general',
                tags_json TEXT NOT NULL DEFAULT '[]',
                importance INTEGER NOT NULL DEFAULT 3,
                source TEXT NOT NULL DEFAULT 'portal',
                status TEXT NOT NULL DEFAULT 'active',
                superseded_by INTEGER,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS local_relations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                src TEXT NOT NULL,
                rel TEXT NOT NULL,
                dst TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT 'manual',
                created_at TEXT NOT NULL
            );
            """
        )

    @staticmethod
    def _row_to_mem(row: sqlite3.Row) -> dict[str, Any]:
        tags = []
        try:
            tags = json.loads(row["tags_json"] or "[]")
        except Exception:
            tags = []
        return {
            "id": row["id"],
            "title": row["title"],
            "content": row["content"],
            "category": row["category"],
            "tags": tags,
            "importance": row["importance"],
            "source": row["source"],
            "status": row["status"],
            "superseded_by": row["superseded_by"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def stats(self) -> dict[str, Any]:
        try:
            with self._conn_factory() as conn:
                self._ensure(conn)
                active = conn.execute("SELECT COUNT(*) FROM local_memories WHERE status = 'active'").fetchone()[0]
                archived = conn.execute("SELECT COUNT(*) FROM local_memories WHERE status != 'active'").fetchone()[0]
                cats = conn.execute("SELECT category, COUNT(*) as c FROM local_memories WHERE status='active' GROUP BY category").fetchall()
                rel_cnt = conn.execute("SELECT COUNT(*) FROM local_relations").fetchone()[0]
                return {
                    "active": active,
                    "archived": archived,
                    "total": active + archived,
                    "relations": rel_cnt,
                    "categories": {r["category"]: r["c"] for r in cats},
                    "backend": "local_sqlite",
                }
        except Exception:
            return {"active": 0, "archived": 0, "total": 0, "relations": 0, "categories": {}, "backend": "local_sqlite"}

    def list_memories(self, *, category: str | None = None, status: str = "active", limit: int = 100) -> dict[str, Any]:
        lim = max(1, min(500, int(limit or 100)))
        with self._conn_factory() as conn:
            self._ensure(conn)
            sql = "SELECT * FROM local_memories WHERE status = ?"
            params: list[Any] = [status or "active"]
            if category and category != "all":
                sql += " AND category = ?"
                params.append(category)
            sql += " ORDER BY id DESC LIMIT ?"
            params.append(lim)
            rows = conn.execute(sql, params).fetchall()
            return {"items": [self._row_to_mem(r) for r in rows], "backend": "local_sqlite"}

    def search_memories(self, *, q: str = "", category: str | None = None, limit: int = 12) -> dict[str, Any]:
        lim = max(1, min(100, int(limit or 12)))
        like = f"%{q.strip()}%"
        with self._conn_factory() as conn:
            self._ensure(conn)
            sql = "SELECT * FROM local_memories WHERE status = 'active' AND (title LIKE ? OR content LIKE ?)"
            params: list[Any] = [like, like]
            if category and category != "all":
                sql += " AND category = ?"
                params.append(category)
            sql += " ORDER BY importance DESC, id DESC LIMIT ?"
            params.append(lim)
            rows = conn.execute(sql, params).fetchall()
            return {"items": [self._row_to_mem(r) for r in rows], "backend": "local_sqlite"}

    def add_memory(self, payload: dict[str, Any]) -> dict[str, Any]:
        title = str(payload.get("title") or "").strip()[:140]
        content = str(payload.get("content") or "").strip()[:8000]
        if not title or not content:
            raise HTTPException(status_code=400, detail="title and content are required")
        cat = str(payload.get("category") or "general").strip()[:48] or "general"
        imp = max(1, min(5, int(payload.get("importance") or 3)))
        src = str(payload.get("source") or "portal").strip()[:48] or "portal"
        tags = payload.get("tags") if isinstance(payload.get("tags"), list) else []
        ts = now_iso()
        with self._conn_factory() as conn:
            self._ensure(conn)
            cur = conn.execute(
                "INSERT INTO local_memories(title, content, category, tags_json, importance, source, status, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)",
                (title, content, cat, json.dumps(tags), imp, src, ts, ts),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM local_memories WHERE id = ?", (cur.lastrowid,)).fetchone()
            return self._row_to_mem(row)

    def delete_memory(self, memory_id: int) -> dict[str, Any]:
        with self._conn_factory() as conn:
            self._ensure(conn)
            cur = conn.execute("UPDATE local_memories SET status = 'archived', updated_at = ? WHERE id = ?", (now_iso(), memory_id))
            conn.commit()
            if cur.rowcount == 0:
                raise HTTPException(status_code=404, detail="Memory not found")
            return {"ok": True, "id": memory_id, "status": "archived"}

    def supersede_memory(self, memory_id: int, payload: dict[str, Any]) -> dict[str, Any]:
        new_mem = self.add_memory(payload)
        with self._conn_factory() as conn:
            self._ensure(conn)
            conn.execute(
                "UPDATE local_memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?",
                (new_mem["id"], now_iso(), memory_id),
            )
            conn.commit()
        return new_mem

    def list_relations(self, *, q: str = "", limit: int = 50) -> dict[str, Any]:
        lim = max(1, min(200, int(limit or 50)))
        with self._conn_factory() as conn:
            self._ensure(conn)
            if q.strip():
                like = f"%{q.strip()}%"
                rows = conn.execute(
                    "SELECT id, src, rel, dst, source, created_at FROM local_relations WHERE src LIKE ? OR rel LIKE ? OR dst LIKE ? ORDER BY id DESC LIMIT ?",
                    (like, like, like, lim),
                ).fetchall()
            else:
                rows = conn.execute("SELECT id, src, rel, dst, source, created_at FROM local_relations ORDER BY id DESC LIMIT ?", (lim,)).fetchall()
            return {"relations": [dict(r) for r in rows], "backend": "local_sqlite"}

    def add_fact(self, payload: dict[str, Any]) -> dict[str, Any]:
        src = str(payload.get("src") or "").strip()[:120]
        rel = str(payload.get("rel") or "").strip()[:80]
        dst = str(payload.get("dst") or "").strip()[:120]
        if not src or not rel or not dst:
            raise HTTPException(status_code=400, detail="src, rel, and dst are required")
        source = str(payload.get("source") or "manual").strip()[:48]
        ts = now_iso()
        with self._conn_factory() as conn:
            self._ensure(conn)
            cur = conn.execute(
                "INSERT INTO local_relations(src, rel, dst, source, created_at) VALUES (?, ?, ?, ?, ?)",
                (src, rel, dst, source, ts),
            )
            conn.commit()
            return {"id": cur.lastrowid, "src": src, "rel": rel, "dst": dst, "source": source, "created_at": ts}

    def delete_relation(self, rel_id: int) -> dict[str, Any]:
        with self._conn_factory() as conn:
            self._ensure(conn)
            cur = conn.execute("DELETE FROM local_relations WHERE id = ?", (rel_id,))
            conn.commit()
            if cur.rowcount == 0:
                raise HTTPException(status_code=404, detail="Graph relation not found")
            return {"deleted": rel_id, "orphans_pruned": 0}


_local_vault = LocalVaultStore(get_conn)


async def _vault_proxy(method: str, path: str, timeout: float = 15.0, fallback=None, **kwargs) -> Any:
    probe_timeout = min(timeout, 1.5) if method == "GET" else min(timeout, 2.0)
    try:
        async with httpx.AsyncClient(timeout=probe_timeout) as c:
            r = await c.request(method, f"{VAULT_URL}{path}", **kwargs)
        if r.status_code >= 400:
            raise HTTPException(status_code=r.status_code, detail=r.text)
        return r.json()
    except HTTPException:
        raise
    except httpx.HTTPError as exc:
        if fallback is not None:
            return await asyncio.to_thread(fallback)
        raise HTTPException(status_code=502, detail=f"Memory Vault unavailable: {exc}")


@app.get("/api/vault/stats")
async def proxy_vault_stats():
    return await _vault_proxy("GET", "/api/stats", timeout=10.0, fallback=_local_vault.stats)


@app.get("/api/vault/memories")
async def proxy_vault_memories(category: str | None = None, status: str = "active", limit: int = 100):
    return await _vault_proxy(
        "GET",
        "/api/memories",
        timeout=10.0,
        fallback=lambda: _local_vault.list_memories(category=category, status=status, limit=limit),
        params={"category": category, "status": status, "limit": limit},
    )


@app.get("/api/vault/search")
async def proxy_vault_search(q: str = "", category: str | None = None, limit: int = 12):
    return await _vault_proxy(
        "GET",
        "/api/search",
        timeout=15.0,
        fallback=lambda: _local_vault.search_memories(q=q, category=category, limit=limit),
        params={"q": q, "category": category, "limit": limit},
    )


@app.post("/api/vault/memories")
async def proxy_vault_add(payload: dict[str, Any]):
    return await _vault_proxy(
        "POST",
        "/api/memories",
        timeout=20.0,
        fallback=lambda: _local_vault.add_memory(payload),
        json=payload,
    )


@app.post("/api/vault/memories/{memory_id}/supersede")
async def proxy_vault_supersede(memory_id: int, payload: dict[str, Any]):
    return await _vault_proxy(
        "POST",
        f"/api/memories/{memory_id}/supersede",
        timeout=20.0,
        fallback=lambda: _local_vault.supersede_memory(memory_id, payload),
        json=payload,
    )


@app.delete("/api/vault/memories/{memory_id}")
async def proxy_vault_delete(memory_id: int):
    return await _vault_proxy(
        "DELETE",
        f"/api/memories/{memory_id}",
        timeout=10.0,
        fallback=lambda: _local_vault.delete_memory(memory_id),
    )


@app.post("/api/vault/import/text")
async def proxy_vault_import_text(payload: dict[str, Any]):
    return await _vault_proxy("POST", "/api/import/text", timeout=60.0, json=payload)


@app.post("/api/vault/import/chatgpt-zip")
async def proxy_vault_import_zip(file: UploadFile = File(...)):
    raw = await _read_limited(file, MAX_IMPORT_BYTES)
    if not raw:
        raise HTTPException(status_code=400, detail="Empty upload")
    return await _vault_proxy(
        "POST",
        "/api/import/chatgpt-zip",
        timeout=60.0,
        files={"file": (file.filename or "export.zip", raw, file.content_type or "application/octet-stream")},
    )


@app.post("/api/vault/import/file")
async def proxy_vault_import_file(file: UploadFile = File(...)):
    raw = await _read_limited(file, MAX_IMPORT_BYTES)
    if not raw:
        raise HTTPException(status_code=400, detail="Empty upload")
    return await _vault_proxy(
        "POST",
        "/api/import/file",
        timeout=60.0,
        files={"file": (file.filename or "note.txt", raw, file.content_type or "application/octet-stream")},
    )


@app.post("/api/vault/import/scan-inbox")
async def proxy_vault_scan():
    return await _vault_proxy("POST", "/api/import/scan-inbox", timeout=20.0)


@app.get("/api/vault/imports")
async def proxy_vault_imports():
    return await _vault_proxy("GET", "/api/imports", timeout=10.0, fallback=lambda: {"items": [], "backend": "local_sqlite"})


class AuthProviderReq(BaseModel):
    provider: str


class AuthCodeReq(BaseModel):
    provider: str
    code: str


class AuthApiKeyReq(BaseModel):
    provider: str
    api_key: str


@app.post("/api/auth/start")
async def api_auth_start(req: AuthProviderReq):
    try:
        return await asyncio.to_thread(auth_manager.start_auth, req.provider)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.get("/api/auth/state/{provider}")
async def api_auth_state(provider: str):
    state = await asyncio.to_thread(auth_manager.get_state, provider)
    p = provider.strip().lower()
    if p in {"codex", "gemini", "antigravity"}:
        l2 = (await asyncio.to_thread(router.get_layer2_status)).get(p, {})
        state["ready"] = bool(l2.get("ready"))
        state["account"] = l2.get("account")
        state["auth_method"] = l2.get("auth_method")
    elif p == "tailscale":
        ts = await asyncio.to_thread(_read_tailscale)
        state["ready"] = ts.get("state") == "Running"
        state["ips"] = ts.get("ips") or []
    return state


@app.post("/api/auth/submit")
async def api_auth_submit(req: AuthCodeReq):
    try:
        res = await asyncio.to_thread(auth_manager.submit_code, req.provider, req.code)
        _invalidate_status_cache()
        return res
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/auth/apikey")
async def api_auth_apikey(req: AuthApiKeyReq):
    try:
        res = await asyncio.to_thread(auth_manager.save_api_key, req.provider, req.api_key)
        _invalidate_status_cache()
        return res
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/auth/cancel")
async def api_auth_cancel(req: AuthProviderReq):
    return await asyncio.to_thread(auth_manager.cancel_auth, req.provider)


@app.post("/api/auth/logout")
async def api_auth_logout(req: AuthProviderReq):
    try:
        res = await asyncio.to_thread(auth_manager.logout_provider, req.provider)
        _invalidate_status_cache()
        return res
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# --- Phase 7: Sleep Cycle, Skills & Knowledge Graph ---


@app.post("/api/sleep/run")
async def api_sleep_run():
    return await run_sleep_consolidation()


@app.get("/api/skills")
def api_skills() -> dict[str, Any]:
    return {"items": _list_skills()}


@app.get("/api/skills/{name}")
def api_skill_file(name: str) -> dict[str, Any]:
    target = managed_markdown(SKILLS_DIR, name)
    if target is None:
        raise HTTPException(status_code=404, detail="Skill not found")
    return {"name": target.name, "content": target.read_text(encoding="utf-8")}


@app.get("/api/vault/graph")
async def proxy_vault_graph(q: str = "", history: bool = False, limit: int = 50):
    return await _vault_proxy(
        "GET",
        "/api/graph",
        timeout=10.0,
        fallback=lambda: _local_vault.list_relations(q=q, limit=limit),
        params={"q": q, "history": history, "limit": limit},
    )


@app.post("/api/vault/graph/fact")
async def proxy_vault_graph_fact(payload: dict[str, Any]):
    return await _vault_proxy(
        "POST",
        "/api/graph/fact",
        timeout=10.0,
        fallback=lambda: _local_vault.add_fact(payload),
        json=payload,
    )


@app.delete("/api/vault/graph/{rel_id}")
def delete_vault_graph_relation(rel_id: int) -> dict[str, Any]:
    if not VAULT_DB_PATH.exists():
        return _local_vault.delete_relation(rel_id)
    conn = sqlite3.connect(str(VAULT_DB_PATH), timeout=10.0)
    try:
        conn.execute("PRAGMA busy_timeout=5000;")
        cur = conn.execute("DELETE FROM relations WHERE id = ?", (rel_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Graph relation not found")
        orphans = conn.execute(
            """
            DELETE FROM entities
            WHERE id NOT IN (
                SELECT src_id FROM relations
                UNION
                SELECT dst_id FROM relations
            )
            """
        ).rowcount
        conn.commit()
        return {"deleted": rel_id, "orphans_pruned": orphans}
    finally:
        conn.close()


@app.post("/api/vault/consolidate")
async def proxy_vault_consolidate(threshold: float = 0.92):
    return await _vault_proxy("POST", "/api/consolidate", timeout=20.0, fallback=lambda: {"ok": True, "merged": 0, "backend": "local_sqlite"}, params={"threshold": threshold})


# --- Phase 8: Local Voice Engine Proxy ---


class SpeakReq(BaseModel):
    text: str = Field(..., min_length=1, max_length=4000)
    provider: str | None = None


@app.post("/api/voice/transcribe")
async def proxy_voice_transcribe(file: UploadFile = File(...)):
    raw = await _read_limited(file, MAX_VISION_BYTES)
    if not raw:
        raise HTTPException(status_code=400, detail="Empty audio upload")
    async with httpx.AsyncClient(timeout=45.0) as c:
        r = await c.post(
            f"{VOICE_URL}/transcribe",
            files={"file": (file.filename or "audio.webm", raw, file.content_type or "audio/webm")},
        )
        if r.status_code >= 400:
            raise HTTPException(status_code=r.status_code, detail=r.text)
        return r.json()


@app.get("/api/voice/settings")
async def api_voice_settings():
    return voice_tts.get_voice_settings()


@app.post("/api/voice/speak")
async def proxy_voice_speak(req: SpeakReq):
    try:
        audio_bytes, media_type = await voice_tts.synthesize_speech(
            req.text,
            voice_url=VOICE_URL,
            provider_override=req.provider,
            allow_fallback=(req.provider is None),
        )
        return Response(content=audio_bytes, media_type=media_type)
    except voice_tts.VoiceTTSError as exc:
        raise HTTPException(status_code=exc.status, detail=exc.detail) from None


# --- Phase 9: Household Bridges (CineMind, Home Assistant, Telegram) ---


class HaActionReq(BaseModel):
    domain: str
    service: str
    entity_id: str


class HaTokenReq(BaseModel):
    token: str = Field(..., min_length=10)
    url: str = ""


class TelegramConfigReq(BaseModel):
    bot_token: str = Field(..., min_length=15)
    allowed_user_ids: str = Field(..., min_length=1)


class ClearIntegrationReq(BaseModel):
    integration: str


@app.get("/api/climate")
async def api_climate(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return await household.get_climate()


@app.post("/api/climate/set")
async def api_climate_set(request: Request):
    # This route requires the first-party marker even from the same origin.
    if request.headers.get("x-hivemind") != "1":
        raise HTTPException(status_code=403, detail="Climate request origin rejected.")
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise HTTPException(status_code=415, detail="Expected climate JSON.")
    try:
        return await household.set_climate(await climate.parse_body(request.stream()))
    except climate.ClimateError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc)) from None


@app.get("/api/household/summary")
async def api_household_summary(profile: str | None = None):
    cm, ha = await asyncio.gather(
        asyncio.to_thread(household.get_cinemind_summary, profile),
        household.get_ha_status(),
    )
    tg = household.get_telegram_status()
    return {"cinemind": cm, "home_assistant": ha, "telegram": tg}


@app.get("/api/household/cinemind")
async def api_household_cinemind(profile: str | None = None):
    return await asyncio.to_thread(household.get_cinemind_summary, profile)


@app.get("/api/household/ha/states")
async def api_household_ha_states(domain: str | None = None, limit: int = 30):
    try:
        items = await household.get_ha_states(domain=domain, limit=limit)
        return {"items": items, "count": len(items)}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/household/ha/action")
async def api_household_ha_action(req: HaActionReq):
    try:
        return await household.call_ha_service(req.domain, req.service, req.entity_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/integrations/ha")
async def api_integrations_ha(req: HaTokenReq):
    clean_url = (req.url or "").strip().rstrip("/")
    if clean_url and not (clean_url.startswith("http://") or clean_url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Home Assistant URL must start with http:// or https://")
    try:
        secrets_to_save: dict[str, str] = {"HA_TOKEN": req.token.strip()}
        if clean_url:
            secrets_to_save["HA_URL"] = clean_url
        auth_manager.save_secrets(secrets_to_save)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    _invalidate_status_cache()
    return await household.get_ha_status()


class OllamaConfigReq(BaseModel):
    url: str = Field(..., min_length=7)


class OllamaPullReq(BaseModel):
    model: str = ""


@app.post("/api/integrations/ollama")
async def api_integrations_ollama(req: OllamaConfigReq):
    clean_url = req.url.strip().rstrip("/")
    if not (clean_url.startswith("http://") or clean_url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Ollama URL must start with http:// or https://")
    try:
        auth_manager.save_secret("OLLAMA_URL", clean_url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    router.reset_ollama_cache()
    _invalidate_status_cache()
    async with httpx.AsyncClient(timeout=3.0) as client:
        active_url, ok, _sc, _ms, models, err = await router.discover_ollama_url(client, blank_slate=False)
    return {
        "ok": ok,
        "url": active_url,
        "models": models,
        "chat_model": CHAT_MODEL,
        "error": err or None,
    }


_OLLAMA_PULL_PROGRESS: dict[str, Any] = {
    "active": False,
    "model": "",
    "completed": 0,
    "total": 0,
    "percent": 0,
    "status": "idle",
}


@app.get("/api/integrations/ollama/pull/status")
async def api_integrations_ollama_pull_status():
    return dict(_OLLAMA_PULL_PROGRESS)


@app.post("/api/integrations/ollama/pull")
async def api_integrations_ollama_pull(req: OllamaPullReq):
    model = (req.model or CHAT_MODEL).strip() or CHAT_MODEL
    if not re.fullmatch(r"[A-Za-z0-9._:/-]{2,80}", model):
        raise HTTPException(status_code=400, detail="Invalid Ollama model name")
    base = router.get_ollama_url()
    _OLLAMA_PULL_PROGRESS.update({
        "active": True,
        "model": model,
        "completed": 0,
        "total": 0,
        "percent": 0,
        "status": "starting",
    })
    last_status = "success"
    try:
        timeout = httpx.Timeout(connect=10.0, read=600.0, write=30.0, pool=10.0)
        async with httpx.AsyncClient(timeout=timeout) as client:
            async with client.stream("POST", f"{base}/api/pull", json={"name": model, "stream": True}) as r:
                if r.status_code >= 400:
                    body = await r.aread()
                    raise HTTPException(
                        status_code=502,
                        detail=f"Ollama pull failed ({r.status_code}): {body.decode('utf-8', errors='replace')[:200]}",
                    )
                async for line in r.aiter_lines():
                    raw_line = (line or "").strip()
                    if not raw_line:
                        continue
                    try:
                        chunk = json.loads(raw_line)
                    except Exception:
                        continue
                    if chunk.get("error"):
                        raise HTTPException(status_code=502, detail=f"Ollama pull failed: {chunk['error']}")
                    st = str(chunk.get("status") or "downloading")
                    last_status = st
                    comp = int(chunk.get("completed") or 0)
                    tot = int(chunk.get("total") or 0)
                    if tot > 0:
                        pct = min(99, int((comp * 100) / tot))
                    elif st == "success":
                        pct = 100
                    else:
                        pct = int(_OLLAMA_PULL_PROGRESS.get("percent") or 0)
                    _OLLAMA_PULL_PROGRESS.update({
                        "completed": comp,
                        "total": tot,
                        "percent": pct,
                        "status": st,
                    })
    except HTTPException:
        _OLLAMA_PULL_PROGRESS.update({"active": False, "status": "error"})
        raise
    except httpx.HTTPError as exc:
        _OLLAMA_PULL_PROGRESS.update({"active": False, "status": "error"})
        raise HTTPException(status_code=502, detail=f"Ollama unreachable at {base}: {exc}") from None
    finally:
        _OLLAMA_PULL_PROGRESS["active"] = False
    _OLLAMA_PULL_PROGRESS.update({"percent": 100, "status": last_status})
    _invalidate_status_cache()
    return {"ok": True, "model": model, "url": base, "status": last_status}


class VoiceConfigReq(BaseModel):
    provider: str = "piper"
    api_key: str = ""
    voice_id: str = ""
    model_id: str = ""
    piper_voice: str = ""


class PullPiperReq(BaseModel):
    voice: str = voice_tts.DEFAULT_PIPER_VOICE


@app.post("/api/integrations/voice")
async def api_integrations_voice(req: VoiceConfigReq):
    try:
        res = voice_tts.save_voice_settings(
            req.provider,
            api_key=req.api_key or None,
            voice_id=req.voice_id or None,
            model_id=req.model_id or None,
            piper_voice=req.piper_voice or None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    _invalidate_status_cache()
    return res


@app.get("/api/integrations/voice/pull-piper/status")
async def api_integrations_voice_pull_piper_status():
    return voice_tts.get_piper_pull_progress()


@app.get("/api/weather")
async def api_weather(fresh: bool = False):
    profile = _home_config_store.get_config().get("profile") or {}
    return await weather.fetch_weather(profile, force=fresh)


@app.get("/api/weather/geocode")
async def api_weather_geocode(q: str = ""):
    return {"results": await weather.geocode_city(q)}


@app.post("/api/integrations/voice/pull-piper")
async def api_integrations_voice_pull_piper(req: PullPiperReq | None = Body(default=None)):
    voice = req.voice if req and req.voice else voice_tts.DEFAULT_PIPER_VOICE
    try:
        res = await voice_tts.pull_piper_voice(voice)
    except voice_tts.VoiceTTSError as exc:
        raise HTTPException(status_code=exc.status, detail=exc.detail) from None
    _invalidate_status_cache()
    return res


@app.post("/api/integrations/telegram")
async def api_integrations_telegram(req: TelegramConfigReq):
    ids = [p.strip() for p in req.allowed_user_ids.split(",") if p.strip().lstrip("-").isdigit()]
    if not ids:
        raise HTTPException(status_code=400, detail="Provide at least one numeric Telegram user ID")
    try:
        auth_manager.save_secrets({"TELEGRAM_BOT_TOKEN":req.bot_token.strip(),
                                   "TELEGRAM_ALLOWED_USER_IDS":",".join(ids)})
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    household._TG_BOT_USERNAME = None
    _invalidate_status_cache()
    return household.get_telegram_status()


@app.post("/api/integrations/clear")
async def api_integrations_clear(req: ClearIntegrationReq):
    kind = req.integration.strip().lower()
    if kind == "ha":
        auth_manager.delete_secret("HA_TOKEN")
    elif kind == "telegram":
        auth_manager.delete_secret("TELEGRAM_BOT_TOKEN")
        auth_manager.delete_secret("TELEGRAM_ALLOWED_USER_IDS")
        household._TG_BOT_USERNAME = None
    elif kind == "voice":
        voice_tts.clear_elevenlabs()
    elif kind == "ollama":
        auth_manager.delete_secret("OLLAMA_URL")
        router.reset_ollama_cache()
    else:
        raise HTTPException(status_code=400, detail="Unknown integration")
    _invalidate_status_cache()
    return {"ok": True, "integration": kind}


class MemberCreateReq(BaseModel):
    name: str
    role: str = "Member"
    accent: str = "#38BDF8"
    ha_person: str = ""
    cinemind_profile: str = ""


class MemberUpdateReq(BaseModel):
    name: str | None = None
    role: str | None = None
    accent: str | None = None
    ha_person: str | None = None
    cinemind_profile: str | None = None


class MemberIntegrationReq(BaseModel):
    enabled: bool = True
    shared: bool = False
    config: dict[str, Any] = Field(default_factory=dict)
    secret: str | None = None
    clear_secret: bool = False


@app.get("/api/members")
async def api_members_list():
    _members_store.init_tables()
    return {"members": _members_store.list_members(), "providers": members.PROVIDER_CATALOG}


@app.post("/api/members")
async def api_members_create(req: MemberCreateReq):
    _members_store.init_tables()
    try:
        return _members_store.create_member(
            name=req.name,
            role=req.role,
            accent=req.accent,
            ha_person=req.ha_person,
            cinemind_profile=req.cinemind_profile,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


@app.patch("/api/members/{member_id}")
@app.put("/api/members/{member_id}")
async def api_members_update(member_id: str, req: MemberUpdateReq):
    _members_store.init_tables()
    try:
        return _members_store.update_member(member_id, req.model_dump(exclude_none=True))
    except KeyError:
        raise HTTPException(status_code=404, detail="Member not found.") from None
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


@app.delete("/api/members/{member_id}")
async def api_members_delete(member_id: str):
    _members_store.init_tables()
    try:
        return _members_store.delete_member(member_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Member not found.") from None


@app.put("/api/members/{member_id}/integrations/{provider}")
async def api_member_integration_upsert(member_id: str, provider: str, req: MemberIntegrationReq):
    _members_store.init_tables()
    try:
        return _members_store.upsert_integration(
            member_id,
            provider,
            enabled=req.enabled,
            shared=req.shared,
            config=req.config,
            secret=req.secret,
            clear_secret=req.clear_secret,
        )
    except KeyError:
        raise HTTPException(status_code=404, detail="Member not found.") from None
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


@app.delete("/api/members/{member_id}/integrations/{provider}")
async def api_member_integration_delete(member_id: str, provider: str):
    _members_store.init_tables()
    try:
        return _members_store.delete_integration(member_id, provider)
    except KeyError:
        raise HTTPException(status_code=404, detail="Member not found.") from None
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


@app.post("/api/members/{member_id}/integrations/{provider}/test")
async def api_member_integration_test(member_id: str, provider: str):
    _members_store.init_tables()
    ha_states = []
    if household._ha_token():
        try:
            ha_states = await household._fetch_all_ha_states(timeout=4.0)
        except Exception:
            ha_states = []
    try:
        return await members.test_member_integration(_members_store, member_id, provider, ha_states=ha_states)
    except KeyError:
        raise HTTPException(status_code=404, detail="Member not found.") from None
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Test failed: {str(exc)[:140]}") from None


@app.get("/api/household/shared-feed")
async def api_household_shared_feed():
    _members_store.init_tables()
    ha_states = []
    if household._ha_token():
        try:
            ha_states = await household._fetch_all_ha_states(timeout=4.0)
        except Exception:
            ha_states = []
    return await members.build_shared_feed(_members_store, ha_states=ha_states)



class ReleaseRunReq(BaseModel):
    target: str = "director"
    bump_android: bool = False


@app.get("/api/releases/overview")
async def api_releases_overview():
    _pipeline_store.init_tables()
    return await _pipeline_mgr.get_overview()


@app.post("/api/releases/run")
async def api_releases_run(req: ReleaseRunReq):
    _pipeline_store.init_tables()
    try:
        return await _pipeline_mgr.start(req.target.strip().lower(), bump_android=req.bump_android)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None


@app.get("/api/releases/runs/{run_id}")
async def api_releases_run_detail(run_id: str):
    _pipeline_store.init_tables()
    run = _pipeline_store.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Pipeline run not found.")
    return run


@app.get("/api/releases/android/latest")
async def api_releases_android_latest():
    meta = pipeline.read_android_latest()
    if not meta:
        raise HTTPException(status_code=404, detail="No Android release published yet.")
    return meta


@app.get("/app", response_class=Response)
async def app_install_page(request: Request):
    meta = pipeline.read_android_latest()
    base = str(request.base_url).rstrip("/")
    html_body = pipeline.render_mobile_install_page(meta, base)
    return Response(content=html_body, media_type="text/html; charset=utf-8", headers={"Cache-Control": "no-cache"})


@app.api_route("/app/hivemind-latest.apk", methods=["GET", "HEAD"])
async def app_latest_apk():
    apk = pipeline.ANDROID_RELEASES_DIR / "hivemind-latest.apk"
    if not apk.exists():
        raise HTTPException(status_code=404, detail="APK not built yet. Build it under System → Releases.")
    return FileResponse(
        apk,
        media_type="application/vnd.android.package-archive",
        filename="hivemind-latest.apk",
        headers={"Cache-Control": "no-cache"},
    )



class TelemetryEventReq(BaseModel):
    event: str


@app.get("/api/ops/overview")
async def api_ops_overview():
    _telemetry_store.init_tables()
    return await asyncio.to_thread(_generate_ops_report_sync)


@app.post("/api/ops/telemetry/event")
async def api_ops_telemetry_event(req: TelemetryEventReq):
    _telemetry_store.init_tables()
    try:
        ev = _telemetry_store.record_ui(req.event)
        return {"ok": True, "event": ev}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


@app.post("/api/ops/backup/run")
async def api_ops_backup_run():
    try:
        status_info = await ops.run_backup_now()
        return status_info
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from None


@app.post("/api/ops/report/generate")
async def api_ops_report_generate():
    _telemetry_store.init_tables()
    return await asyncio.to_thread(_generate_ops_report_sync)


class HomeConfigUpdateReq(BaseModel):
    profile: dict[str, Any] | None = None
    architecture: dict[str, Any] | None = None


class HomePresetReq(BaseModel):
    preset_id: str


@app.get("/api/home/config")
async def api_home_config(request: Request):
    payload = _home_config_store.get_config()
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    etag = f'W/"{hashlib.sha1(raw).hexdigest()[:16]}"'
    inm = [t.strip() for t in request.headers.get("if-none-match", "").split(",") if t.strip()]
    if etag in inm or "*" in inm:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "no-cache"})
    return JSONResponse(content=payload, headers={"ETag": etag, "Cache-Control": "no-cache"})


@app.put("/api/home/config")
async def api_home_config_update(req: HomeConfigUpdateReq):
    try:
        return _home_config_store.save_config(profile=req.profile, architecture=req.architecture)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


@app.post("/api/home/config/preset")
async def api_home_config_preset(req: HomePresetReq):
    try:
        return _home_config_store.apply_preset(req.preset_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


@app.get("/api/releases/blank-slate")
async def api_releases_blank_slate():
    return await asyncio.to_thread(home_builder.get_blank_slate_status, _home_config_store)


@app.post("/api/releases/blank-slate/export")
async def api_releases_blank_slate_export():
    try:
        return await asyncio.to_thread(home_builder.export_blank_slate, store=_home_config_store)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from None


# --- UniFi House Wi-Fi Visualizer & Radio Controls ---

_DEFAULT_LIGHT_POSITIONS: dict[str, dict[str, Any]] = {
    "light.living_room_living_room": {"floor": "bg", "x": 38.0, "y": 38.0},
    "light.hallway_hallway": {"floor": "bg", "x": 40.0, "y": 82.0},
    "light.backyard_backyard": {"floor": "bg", "x": 52.0, "y": -8.0},
    "light.front_yard_main": {"floor": "bg", "x": 52.0, "y": 108.0},
    "light.bedroom_2_bedroom_2": {"floor": "2e", "x": 62.0, "y": 72.0},
    "light.guest_room_guest_room": {"floor": "1e", "x": 25.0, "y": 74.0},
    "light.roof_terrace_roof_terrace": {"floor": "2e", "x": 15.0, "y": 50.0},
    "light.office_office": {"floor": "2e", "x": 66.0, "y": 28.0},
}

_DEFAULT_FLOORPLAN: dict[str, Any] = {
    "ap_positions": {
        "00:00:00:00:00:02": {"floor": "2e", "x": 72.0, "y": 72.0},
        "00:00:00:00:00:03": {"floor": "bg", "x": 65.0, "y": 24.0},
    },
    "light_positions": _DEFAULT_LIGHT_POSITIONS,
    "probes": [],
}


def _load_floorplan() -> dict[str, Any]:
    merged_lights = {k: dict(v) for k, v in _DEFAULT_LIGHT_POSITIONS.items()}
    raw = get_setting("unifi_floorplan", "")
    if raw:
        try:
            data = json.loads(raw)
            if isinstance(data, dict):
                saved_lights = data.get("light_positions") or {}
                for k, v in saved_lights.items():
                    if isinstance(v, dict):
                        merged_lights[k] = dict(v)
                return {
                    "ap_positions": data.get("ap_positions") or dict(_DEFAULT_FLOORPLAN["ap_positions"]),
                    "light_positions": merged_lights,
                    "probes": list(data.get("probes") or []),
                }
        except Exception:
            pass
    return {
        "ap_positions": {k: dict(v) for k, v in _DEFAULT_FLOORPLAN["ap_positions"].items()},
        "light_positions": merged_lights,
        "probes": [],
    }


def _save_floorplan(fp: dict[str, Any]) -> dict[str, Any]:
    set_setting("unifi_floorplan", json.dumps(fp))
    return fp


class UnifiLocateReq(BaseModel):
    mac: str
    enable: bool = True


class UnifiLedReq(BaseModel):
    ap_id: str
    enabled: bool = False


class UnifiMacReq(BaseModel):
    mac: str


class UnifiRadioReq(BaseModel):
    ap_id: str
    radio: str
    ht: str | None = None
    channel: str | None = None
    tx_power_mode: str | None = None


class UnifiWlanReq(BaseModel):
    wlan_id: str
    wpa3_transition: bool | None = None
    bss_transition: bool | None = None


class UnifiFloorplanReq(BaseModel):
    ap_positions: dict[str, dict[str, Any]] | None = None
    light_positions: dict[str, dict[str, Any]] | None = None
    add_probe: dict[str, Any] | None = None
    clear_probes: bool = False


class HueLightReq(BaseModel):
    entity_id: str | None = None
    entity_ids: list[str] | None = None
    turn_on: bool = True
    brightness_pct: int | None = None
    rgb_color: list[int] | None = None
    color_temp_kelvin: int | None = None
    transition: float | None = None


class HueSceneReq(BaseModel):
    entity_id: str


class MovieNightReq(BaseModel):
    scene_entity_id: str | None = None
    dry_run: bool = False


def _inspect_eufy_ws_running() -> bool:
    try:
        out = subprocess.check_output(
            ["docker", "inspect", "-f", "{{.State.Running}}", "eufy-security-ws"],
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=3,
        ).strip()
        return out.lower() == "true"
    except Exception:
        return False


@app.get("/api/cameras")
async def api_cameras() -> dict[str, Any]:
    async def _get_go2rtc(path: str) -> tuple[bool, Any]:
        try:
            async with httpx.AsyncClient(timeout=3.0) as c:
                r = await c.get(f"{GO2RTC_URL}{path}")
                if r.status_code == 200:
                    return True, r.json()
        except Exception:
            pass
        return False, None

    async def _get_ha_cams() -> list[dict[str, Any]]:
        try:
            return await household.get_ha_states(domain="camera", limit=50)
        except Exception:
            return []

    (api_ok, api_info), (streams_ok, streams_data), ha_cams, eufy_running = await asyncio.gather(
        _get_go2rtc("/api"),
        _get_go2rtc("/api/streams"),
        _get_ha_cams(),
        asyncio.to_thread(_inspect_eufy_ws_running),
    )

    streams = stream_metadata(streams_data)
    camera_rows = [
        {"name": name, "source": "go2rtc", **summary}
        for name, summary in streams.items()
    ]
    ha_summary = [
        {"name": c.get("name") or c.get("entity_id"), "entity_id": c.get("entity_id"),
         "state": c.get("state")} for c in ha_cams if isinstance(c, dict)
    ]
    camera_rows.extend({**camera, "source": "home_assistant"} for camera in ha_summary)
    return {
        "go2rtc": {
            "online": bool(api_ok),
            "url": f"http://{HOST_IP}:1984",
            "version": (api_info or {}).get("version") if isinstance(api_info, dict) else None,
            "streams": streams,
        },
        "ha_cameras": ha_summary,
        "eufy_security_ws_running": eufy_running,
        "cameras": camera_rows,
    }


@app.get("/api/household/hue")
async def api_household_hue() -> dict[str, Any]:
    return await household.get_hue_summary()


@app.post("/api/household/hue/light")
async def api_household_hue_light(req: HueLightReq) -> dict[str, Any]:
    targets = req.entity_ids if req.entity_ids else ([req.entity_id] if req.entity_id else [])
    if not targets:
        raise HTTPException(status_code=400, detail="entity_id or entity_ids is required")
    target_arg: str | list[str] = targets[0] if len(targets) == 1 else targets
    try:
        return await household.set_hue_light(
            target_arg,
            req.turn_on,
            req.brightness_pct,
            rgb_color=req.rgb_color,
            color_temp_kelvin=req.color_temp_kelvin,
            transition=req.transition,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/household/hue/scene")
async def api_household_hue_scene(req: HueSceneReq) -> dict[str, Any]:
    try:
        return await household.activate_hue_scene(req.entity_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/household/movie-night")
async def api_household_movie_night(req: MovieNightReq) -> dict[str, Any]:
    hue, cm = await asyncio.gather(
        household.get_hue_summary(),
        asyncio.to_thread(household.get_cinemind_summary, "together"),
    )
    chosen_scene = (req.scene_entity_id or "").strip() or None
    if chosen_scene and not chosen_scene.startswith("scene."):
        raise HTTPException(status_code=400, detail="scene_entity_id must start with 'scene.'")

    if not chosen_scene and hue.get("available"):
        rooms = hue.get("rooms") or []
        living = next((r for r in rooms if "living" in (r.get("name") or "").lower()), rooms[0] if rooms else None)
        if living:
            scenes = living.get("scenes") or []
            for kw in ("fireplace", "relax", "dimmed", "nightlight", "savanna"):
                hit = next((sc for sc in scenes if kw in (sc.get("name") or "").lower()), None)
                if hit:
                    chosen_scene = hit["entity_id"]
                    break
            if not chosen_scene and scenes:
                chosen_scene = scenes[0]["entity_id"]

    picks = cm.get("three_picks") or cm.get("mutual_picks", [])[:3]
    cw = cm.get("continue_watching", [])[:3]

    cm_url = f"http://{HOST_IP}:7314/?p=together"
    if req.dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "scene_entity_id": chosen_scene,
            "scene_activated": chosen_scene,
            "picks": picks,
            "three_picks": picks,
            "continue_watching": cw,
            "cinemind_url": cm_url,
        }

    scene_result = None
    if chosen_scene:
        try:
            scene_result = await household.activate_hue_scene(chosen_scene)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=str(exc))
    log_heartbeat("action", "ok", f"Movie Night activated (scene={chosen_scene or 'none'})", {"scene_entity_id": chosen_scene})
    return {
        "ok": True,
        "dry_run": False,
        "scene_entity_id": chosen_scene,
        "scene_activated": chosen_scene,
        "scene_result": scene_result,
        "picks": picks,
        "three_picks": picks,
        "continue_watching": cw,
        "cinemind_url": cm_url,
    }


@app.get("/api/unifi/overview")
async def api_unifi_overview() -> dict[str, Any]:
    overview, neighbors, hue, floorplan = await asyncio.gather(
        asyncio.to_thread(unifi_bridge.get_overview),
        asyncio.to_thread(unifi_bridge.get_lan_neighbors),
        household.get_hue_summary(),
        asyncio.to_thread(_load_floorplan),
    )
    overview["lan_neighbors"] = neighbors
    overview["hue"] = hue
    overview["floorplan"] = floorplan
    return overview


@app.post("/api/unifi/ap/locate")
async def api_unifi_ap_locate(req: UnifiLocateReq) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(unifi_bridge.locate_ap, req.mac, req.enable)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/unifi/ap/led")
async def api_unifi_ap_led(req: UnifiLedReq) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(unifi_bridge.set_ap_led, req.ap_id, req.enabled)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/unifi/ap/restart")
async def api_unifi_ap_restart(req: UnifiMacReq) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(unifi_bridge.restart_ap, req.mac)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/unifi/ap/radio")
async def api_unifi_ap_radio(req: UnifiRadioReq) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(
            unifi_bridge.tune_ap_radio, req.ap_id, req.radio, req.ht, req.channel, req.tx_power_mode
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/unifi/client/kick")
async def api_unifi_client_kick(req: UnifiMacReq) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(unifi_bridge.kick_client, req.mac)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/unifi/wlan/options")
async def api_unifi_wlan_options(req: UnifiWlanReq) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(
            unifi_bridge.update_wlan_options, req.wlan_id, req.wpa3_transition, req.bss_transition
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/unifi/floorplan")
def api_unifi_floorplan(req: UnifiFloorplanReq) -> dict[str, Any]:
    fp = _load_floorplan()
    if req.ap_positions:
        for mac, pos in req.ap_positions.items():
            if not isinstance(pos, dict):
                continue
            fl = str(pos.get("floor", "bg") or "bg").strip().lower()
            if not re.match(r"^[a-z0-9_-]{1,24}$", fl):
                fl = "bg"
            x = max(4.0, min(96.0, float(pos.get("x", 50.0))))
            y = max(4.0, min(96.0, float(pos.get("y", 50.0))))
            fp["ap_positions"][mac.lower()] = {"floor": fl, "x": round(x, 1), "y": round(y, 1)}
    if req.light_positions:
        lp = fp.setdefault("light_positions", {k: dict(v) for k, v in _DEFAULT_LIGHT_POSITIONS.items()})
        for eid, pos in req.light_positions.items():
            if not isinstance(pos, dict):
                continue
            fl = str(pos.get("floor", "bg") or "bg").strip().lower()
            if not re.match(r"^[a-z0-9_-]{1,24}$", fl):
                fl = "bg"
            x = max(4.0, min(96.0, float(pos.get("x", 50.0))))
            y_min, y_max = (-52.0, 134.0) if fl == "bg" else (4.0, 96.0)
            y = max(y_min, min(y_max, float(pos.get("y", 50.0))))
            lp[str(eid)] = {"floor": fl, "x": round(x, 1), "y": round(y, 1)}
    if req.clear_probes:
        fp["probes"] = []
    if req.add_probe and isinstance(req.add_probe, dict):
        pr = dict(req.add_probe)
        fl = str(pr.get("floor", "bg") or "bg").strip().lower()
        if not re.match(r"^[a-z0-9_-]{1,24}$", fl):
            fl = "bg"
        sig = pr.get("signal")
        ap_name = pr.get("ap_name", "")
        radio = pr.get("radio", "")
        client_name = pr.get("client_name", "")
        if sig is None:
            ov = unifi_bridge.get_overview()
            clients = ov.get("clients") or []
            target_mac = str(pr.get("client_mac") or "").lower()
            chosen = next((c for c in clients if c.get("mac") == target_mac), None) if target_mac else None
            if not chosen and clients:
                chosen = clients[0]
            if chosen:
                sig = chosen.get("signal")
                ap_name = chosen.get("ap_name", "")
                radio = chosen.get("radio", "")
                client_name = chosen.get("name", "")
        fp["probes"].append({
            "id": str(uuid.uuid4())[:8],
            "floor": fl,
            "x": round(max(4.0, min(96.0, float(pr.get("x", 50.0)))), 1),
            "y": round(max(4.0, min(96.0, float(pr.get("y", 50.0)))), 1),
            "label": str(pr.get("label") or client_name or "Room")[:40],
            "signal": sig,
            "ap_name": ap_name,
            "radio": radio,
            "client_name": client_name,
            "ts": now_iso(),
        })
        fp["probes"] = fp["probes"][-40:]
    return _save_floorplan(fp)

