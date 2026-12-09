"""Production telemetry, verified backup management, and living improvement reporting."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import time
from typing import Any

BACKUPS_DIR = Path(os.environ.get("HIVEMIND_BACKUPS_DIR", "/srv/hivemind/data/backups"))
BACKUP_SCRIPT = Path(os.environ.get("HIVEMIND_BACKUP_SCRIPT", "/usr/local/bin/hivemind-backup.sh"))
IMPROVEMENTS_PATH = Path(
    os.environ.get(
        "HIVEMIND_IMPROVEMENTS_PATH",
        "/srv/hivemind/IMPROVEMENTS.md"
        if Path("/srv/hivemind").exists()
        else str(Path(os.environ.get("DIRECTOR_DB_PATH", "/data/director.db")).with_name("IMPROVEMENTS.md")),
    )
)

API_PREFIXES: tuple[str, ...] = (
    "/api/household/shared-feed",
    "/api/household/cinemind",
    "/api/household/summary",
    "/api/household/hue",
    "/api/conversations",
    "/api/automations",
    "/api/incidents",
    "/api/releases",
    "/api/climate",
    "/api/members",
    "/api/status",
    "/api/health",
    "/api/cameras",
    "/api/heartbeat",
    "/api/memory",
    "/api/voice",
    "/api/unifi",
    "/api/chat",
    "/api/ops",
    "/app",
)

UI_EVENT_RE = re.compile(
    r"^(?:tab:(?:home|ask|automations|memory|health|system)"
    r"|system:(?:health|network|integrations|releases|preferences)"
    r"|action:(?:scene_apply|climate_set|light_mode_lights|light_mode_groups|automation_run|pipeline_run|backup_run))$"
)

MAX_SAMPLES_PER_BUCKET = 120
RETENTION_DAYS = 30
_BACKUP_LOCK = asyncio.Lock()


def _today_utc(now: datetime | None = None) -> str:
    return (now or datetime.now(timezone.utc)).strftime("%Y-%m-%d")


def normalize_api_bucket(raw_path: str) -> str | None:
    if not isinstance(raw_path, str):
        return None
    path = raw_path.split("?", 1)[0].split("#", 1)[0].strip().lower()
    if path == "/api/ops/telemetry/event":
        return None
    for prefix in API_PREFIXES:
        if path == prefix or path.startswith(prefix + "/"):
            return prefix
    if path.startswith("/api/"):
        return "/api/other"
    return None


def validate_ui_event(event: str) -> str:
    if not isinstance(event, str) or not UI_EVENT_RE.fullmatch(event.strip()):
        raise ValueError("Unsupported telemetry UI event.")
    return event.strip()


def _percentile(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = min(len(s) - 1, max(0, math.ceil(q * len(s)) - 1))
    return round(float(s[idx]), 1)


class TelemetryStore:
    """Bounded, privacy-first SQLite telemetry counters & latency samples."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = str(db_path)

    @contextmanager
    def _connect(self):
        conn = sqlite3.connect(self.db_path, timeout=15.0)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def init_tables(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS telemetry_api_daily (
                    day TEXT NOT NULL,
                    route TEXT NOT NULL,
                    hits INTEGER NOT NULL DEFAULT 0,
                    errors_4xx INTEGER NOT NULL DEFAULT 0,
                    errors_5xx INTEGER NOT NULL DEFAULT 0,
                    latency_sum_ms REAL NOT NULL DEFAULT 0,
                    latency_max_ms REAL NOT NULL DEFAULT 0,
                    samples_json TEXT NOT NULL DEFAULT '[]',
                    PRIMARY KEY (day, route)
                );

                CREATE TABLE IF NOT EXISTS telemetry_ui_daily (
                    day TEXT NOT NULL,
                    event TEXT NOT NULL,
                    count INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (day, event)
                );
                """
            )

    def _prune(self, conn: sqlite3.Connection, ref: datetime | None = None) -> None:
        cutoff = ((ref or datetime.now(timezone.utc)) - timedelta(days=RETENTION_DAYS)).strftime("%Y-%m-%d")
        conn.execute("DELETE FROM telemetry_api_daily WHERE day < ?", (cutoff,))
        conn.execute("DELETE FROM telemetry_ui_daily WHERE day < ?", (cutoff,))

    def record_api(
        self,
        route: str,
        status_code: int,
        latency_ms: float,
        *,
        day: str | None = None,
    ) -> None:
        bucket = normalize_api_bucket(route)
        if not bucket:
            return
        d = day or _today_utc()
        ms = max(0.0, min(600000.0, round(float(latency_ms), 1)))
        e4 = 1 if 400 <= status_code < 500 else 0
        e5 = 1 if status_code >= 500 else 0
        with self._connect() as conn:
            row = conn.execute(
                "SELECT hits, errors_4xx, errors_5xx, latency_sum_ms, latency_max_ms, samples_json "
                "FROM telemetry_api_daily WHERE day=? AND route=?",
                (d, bucket),
            ).fetchone()
            if row is None:
                samples = [ms]
                conn.execute(
                    "INSERT INTO telemetry_api_daily(day, route, hits, errors_4xx, errors_5xx, latency_sum_ms, latency_max_ms, samples_json) "
                    "VALUES (?, ?, 1, ?, ?, ?, ?, ?)",
                    (d, bucket, e4, e5, ms, ms, json.dumps(samples)),
                )
            else:
                try:
                    samples = json.loads(row["samples_json"] or "[]")
                    if not isinstance(samples, list):
                        samples = []
                except ValueError:
                    samples = []
                samples.append(ms)
                if len(samples) > MAX_SAMPLES_PER_BUCKET:
                    samples = samples[-MAX_SAMPLES_PER_BUCKET:]
                conn.execute(
                    "UPDATE telemetry_api_daily SET hits=?, errors_4xx=?, errors_5xx=?, latency_sum_ms=?, latency_max_ms=?, samples_json=? "
                    "WHERE day=? AND route=?",
                    (
                        int(row["hits"]) + 1,
                        int(row["errors_4xx"]) + e4,
                        int(row["errors_5xx"]) + e5,
                        round(float(row["latency_sum_ms"]) + ms, 1),
                        max(float(row["latency_max_ms"]), ms),
                        json.dumps(samples),
                        d,
                        bucket,
                    ),
                )
            self._prune(conn)

    def record_ui(self, event: str, *, day: str | None = None) -> str:
        clean = validate_ui_event(event)
        d = day or _today_utc()
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO telemetry_ui_daily(day, event, count) VALUES (?, ?, 1) "
                "ON CONFLICT(day, event) DO UPDATE SET count = count + 1",
                (d, clean),
            )
            self._prune(conn)
        return clean

    def summary_7d(self, now: datetime | None = None) -> dict[str, Any]:
        ref = now or datetime.now(timezone.utc)
        cutoff = (ref - timedelta(days=6)).strftime("%Y-%m-%d")
        with self._connect() as conn:
            api_rows = conn.execute(
                "SELECT route, hits, errors_4xx, errors_5xx, latency_sum_ms, latency_max_ms, samples_json "
                "FROM telemetry_api_daily WHERE day >= ?",
                (cutoff,),
            ).fetchall()
            ui_rows = conn.execute(
                "SELECT event, SUM(count) AS total FROM telemetry_ui_daily WHERE day >= ? GROUP BY event ORDER BY total DESC, event ASC",
                (cutoff,),
            ).fetchall()

        by_route: dict[str, dict[str, Any]] = {}
        for r in api_rows:
            rt = r["route"]
            agg = by_route.setdefault(
                rt,
                {"route": rt, "hits": 0, "errors_4xx": 0, "errors_5xx": 0, "latency_sum_ms": 0.0, "max_ms": 0.0, "samples": []},
            )
            agg["hits"] += int(r["hits"])
            agg["errors_4xx"] += int(r["errors_4xx"])
            agg["errors_5xx"] += int(r["errors_5xx"])
            agg["latency_sum_ms"] += float(r["latency_sum_ms"])
            agg["max_ms"] = max(agg["max_ms"], float(r["latency_max_ms"]))
            try:
                s_list = json.loads(r["samples_json"] or "[]")
                if isinstance(s_list, list):
                    agg["samples"].extend(float(x) for x in s_list if isinstance(x, (int, float)))
            except ValueError:
                pass

        routes_out: list[dict[str, Any]] = []
        total_hits = 0
        total_5xx = 0
        for rt, agg in by_route.items():
            hits = agg["hits"]
            total_hits += hits
            total_5xx += agg["errors_5xx"]
            routes_out.append({
                "route": rt,
                "hits": hits,
                "errors_4xx": agg["errors_4xx"],
                "errors_5xx": agg["errors_5xx"],
                "avg_ms": round(agg["latency_sum_ms"] / hits, 1) if hits else 0.0,
                "p50_ms": _percentile(agg["samples"], 0.50),
                "p95_ms": _percentile(agg["samples"], 0.95),
                "max_ms": round(agg["max_ms"], 1),
            })
        routes_out.sort(key=lambda x: (-x["hits"], x["route"]))

        ui_out = [{"event": r["event"], "count": int(r["total"])} for r in ui_rows]
        return {
            "window_days": 7,
            "total_api_hits": total_hits,
            "total_5xx": total_5xx,
            "routes": routes_out[:20],
            "ui_events": ui_out[:20],
        }


class TelemetryMiddleware:
    """Zero-overhead-blocking ASGI telemetry timing & status-class recorder."""

    def __init__(self, app, store: TelemetryStore) -> None:
        self.app = app
        self.store = store

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            return await self.app(scope, receive, send)
        bucket = normalize_api_bucket(scope.get("path") or "")
        if not bucket:
            return await self.app(scope, receive, send)
        started = time.perf_counter()
        status_code = 500

        async def capture(message):
            nonlocal status_code
            if message.get("type") == "http.response.start":
                status_code = int(message.get("status", 200))
            await send(message)

        try:
            return await self.app(scope, receive, capture)
        finally:
            elapsed_ms = (time.perf_counter() - started) * 1000.0
            try:
                asyncio.get_running_loop().create_task(
                    asyncio.to_thread(self.store.record_api, bucket, status_code, elapsed_ms)
                )
            except Exception:
                pass


def get_backup_status(backups_dir: Path | None = None, now: datetime | None = None) -> dict[str, Any]:
    bdir = backups_dir or BACKUPS_DIR
    mpath = bdir / "manifest-latest.json"
    ref = now or datetime.now(timezone.utc)
    if not mpath.exists():
        return {
            "present": False,
            "ok": False,
            "healthy": False,
            "age_hours": None,
            "created_at": "",
            "verified_dbs": [],
            "archives": [],
            "total_bytes": 0,
        }
    try:
        data = json.loads(mpath.read_text(encoding="utf-8"))
    except Exception:
        return {"present": True, "ok": False, "healthy": False, "age_hours": None, "created_at": "", "verified_dbs": [], "archives": [], "total_bytes": 0}
    created_raw = str(data.get("created_at") or "")
    age_hours: float | None = None
    try:
        dt = datetime.fromisoformat(created_raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        age_hours = round(max(0.0, (ref - dt).total_seconds() / 3600.0), 1)
    except ValueError:
        age_hours = None
    ok = bool(data.get("ok"))
    healthy = bool(ok and age_hours is not None and age_hours <= 36.0)
    return {
        "present": True,
        "ok": ok,
        "healthy": healthy,
        "stamp": data.get("stamp", ""),
        "created_at": created_raw,
        "age_hours": age_hours,
        "verified_dbs": list(data.get("verified_dbs") or []),
        "archives": list(data.get("archives") or []),
        "total_bytes": int(data.get("total_bytes") or 0),
    }


async def run_backup_now(script: Path | None = None, backups_dir: Path | None = None) -> dict[str, Any]:
    target = script or BACKUP_SCRIPT
    if not target.exists():
        raise FileNotFoundError(f"Backup script not found: {target}")
    if _BACKUP_LOCK.locked():
        raise RuntimeError("A backup is already running.")
    async with _BACKUP_LOCK:
        proc = await asyncio.create_subprocess_exec(
            str(target),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        out_b, _ = await asyncio.wait_for(proc.communicate(), timeout=180)
        if proc.returncode != 0:
            tail = out_b.decode("utf-8", errors="replace")[-300:]
            raise RuntimeError(f"Backup exited {proc.returncode}: {tail}")
    return get_backup_status(backups_dir)


def _repo_version_info(repo: Path) -> dict[str, Any]:
    if not (repo / ".git").exists():
        return {"name": repo.name, "present": False}
    def _git(*args: str) -> str:
        return subprocess.check_output(["git", "-C", str(repo), *args], text=True, stderr=subprocess.DEVNULL, timeout=3).strip()

    try:
        branch = _git("rev-parse", "--abbrev-ref", "HEAD")
        commit = _git("rev-parse", "--short", "HEAD")
        dirty = bool(_git("status", "--porcelain"))
        try:
            tag = _git("describe", "--tags", "--abbrev=0")
        except subprocess.CalledProcessError:
            tag = ""
        return {"name": repo.name, "present": True, "branch": branch, "commit": commit, "tag": tag, "dirty": dirty}
    except Exception:
        return {"name": repo.name, "present": True, "branch": "unknown", "commit": "", "tag": "", "dirty": False}


def generate_improvements_report(
    db_path: str | Path,
    *,
    telemetry_store: TelemetryStore,
    backups_dir: Path | None = None,
    output_path: Path | None = None,
    repos: list[Path] | None = None,
    extra_signals: dict[str, Any] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Synthesize live incidents, telemetry, backups, and repo state into IMPROVEMENTS.md."""
    ref = now or datetime.now(timezone.utc)
    ts_iso = ref.isoformat(timespec="seconds")
    telem = telemetry_store.summary_7d(ref)
    backups = get_backup_status(backups_dir, ref)
    blank_slate = os.environ.get("HIVEMIND_BLANK_SLATE", "").strip().lower() in {"1", "true", "yes", "on"}
    if repos is not None:
        repo_list = repos
    elif blank_slate:
        repo_list = []
    else:
        repo_list = [
            Path("/srv/hivemind/stacks/director"),
            Path("/srv/hivemind/projects/CineMind"),
            Path("/srv/hivemind/projects/HivemindAndroid"),
        ]
    repo_states = [_repo_version_info(r) for r in repo_list]

    setup_completed = not blank_slate
    open_incidents: list[dict[str, Any]] = []
    recent_runs: list[dict[str, Any]] = []
    with sqlite3.connect(str(db_path), timeout=10.0) as conn:
        conn.row_factory = sqlite3.Row
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incidents'").fetchone():
            rows = conn.execute(
                "SELECT code, severity, kind, message, count, last_seen FROM incidents WHERE status IN ('open', 'triaged') ORDER BY last_seen DESC LIMIT 20"
            ).fetchall()
            open_incidents = [dict(r) for r in rows]
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pipeline_runs'").fetchone():
            pr_rows = conn.execute(
                "SELECT id, target, status, duration_sec, started_at FROM pipeline_runs ORDER BY started_at DESC LIMIT 8"
            ).fetchall()
            recent_runs = [dict(r) for r in pr_rows]
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").fetchone():
            hp = conn.execute("SELECT value FROM settings WHERE key='home_profile'").fetchone()
            if hp:
                try:
                    setup_completed = bool(json.loads(hp["value"]).get("setup_completed", False))
                except Exception:
                    pass

    ollama_discovered = False
    try:
        import router as _router
        ollama_discovered = bool(_router._OLLAMA_DISCOVERED.get("url"))
    except Exception:
        pass
    ai_configured = ollama_discovered or any(
        bool(os.environ.get(k, "").strip())
        for k in ("OPENAI_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY", "OLLAMA_URL", "HA_TOKEN", "SUPERVISOR_TOKEN")
    )
    onboarding_cooldown = blank_slate and (not setup_completed or not ai_configured)
    host_backup_expected = bool(backups.get("present")) or not blank_slate

    recs: list[dict[str, str]] = []
    if open_incidents:
        recs.append({
            "priority": "P0",
            "area": "Reliability",
            "title": f"Resolve {len(open_incidents)} open runtime incident(s)",
            "detail": f"Top issue: {open_incidents[0]['code']} ({open_incidents[0]['message']})",
        })
    if host_backup_expected:
        if not backups.get("present") or not backups.get("ok"):
            recs.append({
                "priority": "P0",
                "area": "Backups",
                "title": "Backup verification failed or missing",
                "detail": "Run /usr/local/bin/hivemind-backup.sh and inspect SQLite PRAGMA quick_check results.",
            })
        elif not backups.get("healthy"):
            recs.append({
                "priority": "P1",
                "area": "Backups",
                "title": f"Backup is stale ({backups.get('age_hours')}h old)",
                "detail": "Check hivemind-backup.timer or trigger Run Backup Now in System → Health.",
            })

    if not onboarding_cooldown:
        if telem["total_5xx"] > 0:
            bad = [r for r in telem["routes"] if r["errors_5xx"] > 0]
            top_bad = ", ".join(f"{r['route']} ({r['errors_5xx']})" for r in bad[:3])
            recs.append({
                "priority": "P0",
                "area": "API Errors",
                "title": f"{telem['total_5xx']} HTTP 5xx error(s) in the last 7 days",
                "detail": f"Affected endpoints: {top_bad}",
            })

        slow = [r for r in telem["routes"] if r["p95_ms"] >= 800.0]
        if slow:
            top_slow = ", ".join(f"{r['route']} (p95 {r['p95_ms']}ms)" for r in slow[:3])
            recs.append({
                "priority": "P1",
                "area": "Latency",
                "title": "Investigate high-latency API endpoints (>= 800ms p95)",
                "detail": top_slow,
            })

    failed_runs = [r for r in recent_runs if r["status"] == "failed"]
    if failed_runs:
        recs.append({
            "priority": "P1",
            "area": "CI/CD",
            "title": f"Recent pipeline failure on target '{failed_runs[0]['target']}'",
            "detail": "Inspect step logs in System → Releases before deploying updates.",
        })

    dirty_repos = [r["name"] for r in repo_states if r.get("dirty")]
    if dirty_repos:
        recs.append({
            "priority": "P2",
            "area": "Version Control",
            "title": f"Uncommitted workspace changes in: {', '.join(dirty_repos)}",
            "detail": "Review and commit cleanly on main before creating the next release tag.",
        })

    extras = extra_signals or {}
    if extras.get("tailscale_ready") is False:
        recs.append({
            "priority": "P2",
            "area": "Remote Access",
            "title": "Tailscale mesh login is pending",
            "detail": "Sign in under System → Integrations to enable secure remote Android fallback & PWA HTTPS.",
        })
    if extras.get("untracked_people"):
        recs.append({
            "priority": "P2",
            "area": "Automations",
            "title": f"Phone presence entity still unknown ({', '.join(extras['untracked_people'])})",
            "detail": "Install Home Assistant Companion on your phone to unlock Arrival/Departure automations.",
        })

    if not recs:
        if onboarding_cooldown:
            if not setup_completed:
                recs.append({
                    "priority": "P2",
                    "area": "Onboarding",
                    "title": "Complete the Home Setup Wizard",
                    "detail": "Open the Home Setup Wizard to configure your region, household members, and floor plan.",
                })
            else:
                recs.append({
                    "priority": "P3",
                    "area": "Onboarding",
                    "title": "Optional: link an AI key or Home Assistant",
                    "detail": "Setup is complete. Connect an OpenAI, Gemini, or Claude API key — or Home Assistant — in System → Integrations whenever you are ready to activate live telemetry checks.",
                })
        else:
            recs.append({
                "priority": "P2",
                "area": "Steady State",
                "title": "All core systems nominal",
                "detail": "Zero open incidents, verified backups current, zero 5xx errors, and all git repos clean.",
            })

    # Render Markdown report
    lines = [
        "# Hivemind Operations & Improvement Report",
        "",
        f"> Generated automatically at `{ts_iso}`",
        "",
        "## 1. Prioritized Action Items",
        "",
    ]
    for rec in recs:
        lines.append(f"- **[{rec['priority']}] {rec['title']}** *({rec['area']})* — {rec['detail']}")

    lines.extend([
        "",
        "## 2. Backup Verification",
        "",
        f"- **Healthy:** `{backups.get('healthy')}` | **Last verified:** `{backups.get('created_at') or 'Never'}` | **Age:** `{backups.get('age_hours')}h` | **Footprint:** `{round(backups.get('total_bytes', 0) / (1024 * 1024), 2)} MB`",
        f"- **Verified SQLite DBs ({len(backups.get('verified_dbs', []))}):** "
        + (", ".join(f"`{d['name']}` ({'ok' if d.get('ok') else 'FAIL'})" for d in backups.get("verified_dbs", [])) or "none"),
        "",
        "## 3. Usage & Latency Telemetry (7 Days)",
        "",
        f"- **Total API requests:** `{telem['total_api_hits']}` | **5xx errors:** `{telem['total_5xx']}`",
    ])
    if telem["routes"]:
        lines.append("")
        lines.append("| Endpoint | Hits | p50 (ms) | p95 (ms) | 5xx |")
        lines.append("| --- | ---: | ---: | ---: | ---: |")
        for rt in telem["routes"][:10]:
            lines.append(f"| `{rt['route']}` | {rt['hits']} | {rt['p50_ms']} | {rt['p95_ms']} | {rt['errors_5xx']} |")
    if telem["ui_events"]:
        lines.append("")
        lines.append("- **Top UI Interactions:** " + ", ".join(f"`{e['event']}` ({e['count']})" for e in telem["ui_events"][:8]))

    lines.extend([
        "",
        "## 4. Repository & Version Hygiene",
        "",
        "| Repo | Branch | Commit | Latest Tag | Clean |",
        "| --- | --- | --- | --- | --- |",
    ])
    for rp in repo_states:
        if rp.get("present"):
            lines.append(
                f"| `{rp['name']}` | `{rp['branch']}` | `{rp['commit']}` | `{rp.get('tag') or '—'}` | `{'yes' if not rp.get('dirty') else 'dirty'}` |"
            )

    markdown = "\n".join(lines) + "\n"
    out_file = output_path or (
        IMPROVEMENTS_PATH
        if (os.environ.get("HIVEMIND_IMPROVEMENTS_PATH") or Path("/srv/hivemind").exists())
        else Path(db_path).with_name("IMPROVEMENTS.md")
    )
    out_file.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = out_file.with_name(".IMPROVEMENTS.md.tmp")
    tmp_out.write_text(markdown, encoding="utf-8")
    tmp_out.replace(out_file)

    return {
        "generated_at": ts_iso,
        "path": str(out_file),
        "open_incidents": len(open_incidents),
        "recommendations": recs,
        "markdown": markdown,
        "telemetry": telem,
        "backups": backups,
        "repos": repo_states,
    }
