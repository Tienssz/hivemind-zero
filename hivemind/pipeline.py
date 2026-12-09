"""Sovereign local CI/CD release pipeline for Director, CineMind/TV, and Hivemind Android."""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import html
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import subprocess
import threading
import time
from typing import Any, Awaitable, Callable
from uuid import uuid4

DIRECTOR_DIR = Path(os.environ.get("HIVEMIND_DIRECTOR_DIR", "/srv/hivemind/stacks/director"))
CINEMIND_DIR = Path(os.environ.get("HIVEMIND_CINEMIND_DIR", "/srv/hivemind/projects/CineMind"))
ANDROID_DIR = Path(os.environ.get("HIVEMIND_ANDROID_DIR", "/srv/hivemind/projects/HivemindAndroid"))
RELEASES_DIR = Path(os.environ.get("HIVEMIND_RELEASES_DIR", "/srv/hivemind/data/releases"))
ANDROID_RELEASES_DIR = RELEASES_DIR / "android"
DEFAULT_TV_IP = os.environ.get("SAMSUNG_TV_IP", "192.168.1.200")

TARGETS = ("director", "cinemind", "android", "all")
MAX_LOG_CHARS = 32000

_SECRET_PATTERNS = (
    re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.I),
    re.compile(r"((?:TOKEN|PASSWORD|PASS|SECRET|API_KEY|KEY_PASS|STORE_PASS)\s*[=:]\s*)[^\s\"']+", re.I),
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def redact_secrets(text: str) -> str:
    out = text or ""
    for pat in _SECRET_PATTERNS:
        out = pat.sub(r"\1[REDACTED]", out)
    if len(out) > MAX_LOG_CHARS:
        out = "... [older output trimmed]\n" + out[-MAX_LOG_CHARS:]
    return out


def _git_info(repo: Path) -> dict[str, Any]:
    if not (repo / ".git").exists():
        return {"present": False, "branch": "", "commit": "", "dirty": False, "subject": ""}
    try:
        branch = subprocess.check_output(
            ["git", "-C", str(repo), "rev-parse", "--abbrev-ref", "HEAD"],
            text=True,
            timeout=3,
        ).strip()
        commit = subprocess.check_output(
            ["git", "-C", str(repo), "rev-parse", "--short", "HEAD"],
            text=True,
            timeout=3,
        ).strip()
        subject = subprocess.check_output(
            ["git", "-C", str(repo), "log", "-1", "--format=%s"],
            text=True,
            timeout=3,
        ).strip()
        dirty = bool(
            subprocess.check_output(
                ["git", "-C", str(repo), "status", "--porcelain"],
                text=True,
                timeout=3,
            ).strip()
        )
        return {"present": True, "branch": branch, "commit": commit, "dirty": dirty, "subject": subject[:90]}
    except Exception:
        return {"present": True, "branch": "unknown", "commit": "", "dirty": False, "subject": ""}


def read_android_latest(releases_dir: Path | None = None) -> dict[str, Any] | None:
    base = (releases_dir / "android") if releases_dir else ANDROID_RELEASES_DIR
    meta_path = base / "latest.json"
    apk_path = base / "hivemind-latest.apk"
    if not meta_path.exists():
        return None
    try:
        data = json.loads(meta_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return None
        data["apk_exists"] = apk_path.exists()
        return data
    except Exception:
        return None


TV_PROBE_PORTS = (8001, 8002, 26101)
TV_PROBE_CACHE_TTL_SEC = 30.0
_TV_PROBE_CACHE: dict[str, tuple[float, bool]] = {}
_TV_PROBE_LOCK = threading.Lock()


def _probe_tv_port(ip: str, port: int, timeout: float) -> bool:
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except OSError:
        return False


def _probe_tv(ip: str, *, use_cache: bool = True, timeout: float = 0.25) -> bool:
    if not ip:
        return False
    now = time.monotonic()
    if use_cache:
        with _TV_PROBE_LOCK:
            cached = _TV_PROBE_CACHE.get(ip)
            if cached is not None and (now - cached[0]) < TV_PROBE_CACHE_TTL_SEC:
                return cached[1]

    online = False
    pool = ThreadPoolExecutor(max_workers=len(TV_PROBE_PORTS))
    try:
        futures = [pool.submit(_probe_tv_port, ip, port, timeout) for port in TV_PROBE_PORTS]
        for fut in as_completed(futures):
            try:
                if fut.result():
                    online = True
                    break
            except Exception:
                continue
    finally:
        # Don't block returning True once an open port answers; failed sockets time out in <= timeout.
        pool.shutdown(wait=not online, cancel_futures=True)

    if use_cache:
        with _TV_PROBE_LOCK:
            _TV_PROBE_CACHE[ip] = (time.monotonic(), online)
    return online


class PipelineStore:
    """SQLite persistence for local CI/CD pipeline runs and redacted logs."""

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
                CREATE TABLE IF NOT EXISTS pipeline_runs (
                    id TEXT PRIMARY KEY,
                    target TEXT NOT NULL,
                    status TEXT NOT NULL,
                    git_commit TEXT NOT NULL DEFAULT '',
                    started_at TEXT NOT NULL,
                    finished_at TEXT NOT NULL DEFAULT '',
                    duration_sec REAL NOT NULL DEFAULT 0,
                    steps_json TEXT NOT NULL DEFAULT '[]',
                    log_text TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_pipeline_runs_started ON pipeline_runs(started_at DESC);
                """
            )

    def create_run(self, target: str, git_commit: str = "", steps: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        run_id = uuid4().hex[:16]
        now = _now_iso()
        steps_list = steps or []
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO pipeline_runs(id, target, status, git_commit, started_at, steps_json, log_text) "
                "VALUES (?, ?, 'running', ?, ?, ?, '')",
                (run_id, target, git_commit, now, json.dumps(steps_list)),
            )
        return self.get_run(run_id)  # type: ignore[return-value]

    def update_run(
        self,
        run_id: str,
        *,
        status: str,
        steps: list[dict[str, Any]],
        log_text: str,
        finished_at: str = "",
        duration_sec: float = 0.0,
    ) -> dict[str, Any] | None:
        clean_log = redact_secrets(log_text)
        with self._connect() as conn:
            conn.execute(
                "UPDATE pipeline_runs SET status=?, steps_json=?, log_text=?, finished_at=?, duration_sec=? WHERE id=?",
                (status, json.dumps(steps), clean_log, finished_at, round(duration_sec, 2), run_id),
            )
        return self.get_run(run_id)

    @staticmethod
    def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        try:
            steps = json.loads(row["steps_json"] or "[]")
        except ValueError:
            steps = []
        return {
            "id": row["id"],
            "target": row["target"],
            "status": row["status"],
            "git_commit": row["git_commit"],
            "started_at": row["started_at"],
            "finished_at": row["finished_at"],
            "duration_sec": row["duration_sec"],
            "steps": steps,
            "log_text": row["log_text"],
        }

    def get_run(self, run_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM pipeline_runs WHERE id=?", (run_id,)).fetchone()
            return self._row_to_dict(row) if row else None

    def list_runs(self, limit: int = 12) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM pipeline_runs ORDER BY started_at DESC, rowid DESC LIMIT ?",
                (max(1, min(50, limit)),),
            ).fetchall()
            return [self._row_to_dict(r) for r in rows]


async def _default_shell_runner(cmd: str, cwd: Path, timeout: int = 420) -> tuple[int, str]:
    proc = await asyncio.create_subprocess_shell(
        cmd,
        cwd=str(cwd),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    try:
        out_bytes, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except TimeoutError:
        proc.kill()
        await proc.wait()
        return 124, f"Command timed out after {timeout}s: {cmd}\n"
    return int(proc.returncode or 0), out_bytes.decode("utf-8", errors="replace")


def _default_restart_director() -> None:
    subprocess.Popen(
        ["bash", "-lc", "sleep 1 && sudo systemctl restart hivemind-director"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


class PipelineManager:
    """Single-flight local CI/CD orchestrator with fail-fast test gates."""

    def __init__(
        self,
        store: PipelineStore,
        *,
        step_runner: Callable[[str, Path, int], Awaitable[tuple[int, str]]] | None = None,
        restart_fn: Callable[[], None] | None = None,
        director_dir: Path = DIRECTOR_DIR,
        cinemind_dir: Path = CINEMIND_DIR,
        android_dir: Path = ANDROID_DIR,
        releases_dir: Path = RELEASES_DIR,
    ) -> None:
        self.store = store
        self._run_cmd = step_runner or _default_shell_runner
        self._restart_director = restart_fn or _default_restart_director
        self.director_dir = director_dir
        self.cinemind_dir = cinemind_dir
        self.android_dir = android_dir
        self.releases_dir = releases_dir
        self._lock = asyncio.Lock()
        self.active_run_id: str | None = None

    def _plan_steps(self, target: str, *, bump_android: bool = False) -> list[dict[str, Any]]:
        cinemind_steps = [
            {
                "id": "cinemind_test",
                "label": "CineMind Unit Tests",
                "cmd": "npm test",
                "cwd": self.cinemind_dir,
                "timeout": 120,
            },
            {
                "id": "cinemind_deploy",
                "label": "Rebuild & Restart CineMind Container",
                "cmd": "./deploy-hivemind.sh",
                "cwd": self.cinemind_dir,
                "timeout": 300,
            },
            {
                "id": "cinemind_health",
                "label": "Verify CineMind HTTP 200",
                "cmd": "python3 -c 'import time,urllib.request; [time.sleep(1) for _ in range(1) if False];\nfor i in range(15):\n try:\n  r=urllib.request.urlopen(\"http://127.0.0.1:7314\",timeout=2)\n  assert r.status==200; print(\"CineMind HTTP 200 OK\"); break\n except Exception as e:\n  if i==14: raise\n  time.sleep(1)'",
                "cwd": self.cinemind_dir,
                "timeout": 30,
            },
        ]
        bump_flag = " --bump" if bump_android else ""
        android_steps = [
            {
                "id": "android_build",
                "label": "Compile & Sign Android APK",
                "cmd": f"./build-release.sh{bump_flag}",
                "cwd": self.android_dir,
                "timeout": 420,
            },
            {
                "id": "android_verify",
                "label": "Verify Signed APK & Metadata",
                "fn": "verify_android",
            },
        ]
        director_steps = [
            {
                "id": "director_compile",
                "label": "Python Syntax Check",
                "cmd": ".venv/bin/python -m py_compile *.py tests/*.py",
                "cwd": self.director_dir,
                "timeout": 30,
            },
            {
                "id": "director_py_tests",
                "label": "Director Python Suite",
                "cmd": ".venv/bin/python -m unittest discover -s tests -p 'test_*.py'",
                "cwd": self.director_dir,
                "timeout": 90,
            },
            {
                "id": "director_fe_build",
                "label": "Frontend Typecheck, Vite Build & JS Tests",
                "cmd": "cd frontend && npm run typecheck && npm run build && node --test test/visible-poll.test.mjs test/source-map.test.mjs",
                "cwd": self.director_dir,
                "timeout": 180,
            },
            {
                "id": "director_restart",
                "label": "Queue Director Service Restart",
                "fn": "restart_director",
            },
        ]
        if target == "cinemind":
            return cinemind_steps
        if target == "android":
            return android_steps
        if target == "director":
            return director_steps
        if target == "all":
            return cinemind_steps + android_steps + director_steps
        raise ValueError(f"Unknown pipeline target: {target}")

    def _verify_android_artifact(self) -> tuple[int, str]:
        meta = read_android_latest(self.releases_dir)
        apk = self.releases_dir / "android" / "hivemind-latest.apk"
        if not meta or not apk.exists():
            return 1, "Android release files missing.\n"
        actual_sha = sha256(apk.read_bytes()).hexdigest()
        if meta.get("sha256") != actual_sha:
            return 1, f"SHA-256 mismatch: expected {meta.get('sha256')}, got {actual_sha}\n"
        return 0, f"Verified {meta.get('version_name')} (#{meta.get('version_code')}, {apk.stat().st_size} bytes, sha256={actual_sha[:12]}...)\n"

    async def start(self, target: str, *, bump_android: bool = False) -> dict[str, Any]:
        if target not in TARGETS:
            raise ValueError(f"Unsupported pipeline target '{target}'.")
        if self._lock.locked() or self.active_run_id is not None:
            raise RuntimeError("A pipeline run is already in progress.")

        plan = self._plan_steps(target, bump_android=bump_android)
        steps_state = [{"id": s["id"], "label": s["label"], "status": "pending", "duration_sec": 0.0} for s in plan]
        repo = self.cinemind_dir if target == "cinemind" else (self.android_dir if target == "android" else self.director_dir)
        commit = _git_info(repo).get("commit", "")
        run = self.store.create_run(target, commit, steps_state)
        self.active_run_id = run["id"]
        asyncio.create_task(self._execute(run["id"], plan, steps_state))
        return run

    async def run_blocking(self, target: str, *, bump_android: bool = False) -> dict[str, Any]:
        """Run a pipeline synchronously (for tests / CLI)."""
        if target not in TARGETS:
            raise ValueError(f"Unsupported pipeline target '{target}'.")
        plan = self._plan_steps(target, bump_android=bump_android)
        steps_state = [{"id": s["id"], "label": s["label"], "status": "pending", "duration_sec": 0.0} for s in plan]
        run = self.store.create_run(target, "", steps_state)
        self.active_run_id = run["id"]
        await self._execute(run["id"], plan, steps_state)
        return self.store.get_run(run["id"]) or run

    async def _execute(self, run_id: str, plan: list[dict[str, Any]], steps_state: list[dict[str, Any]]) -> None:
        started_mono = time.monotonic()
        logs: list[str] = []
        should_restart = False
        final_status = "passed"

        async with self._lock:
            try:
                for idx, step in enumerate(plan):
                    steps_state[idx]["status"] = "running"
                    self.store.update_run(run_id, status="running", steps=steps_state, log_text="".join(logs))
                    t0 = time.monotonic()
                    logs.append(f"==> [{step['label']}]\n")

                    if step.get("fn") == "verify_android":
                        rc, out = self._verify_android_artifact()
                    elif step.get("fn") == "restart_director":
                        rc, out = 0, "Scheduled hivemind-director restart after committing run.\n"
                        should_restart = True
                    else:
                        if not Path(step["cwd"]).is_dir():
                            raise FileNotFoundError(
                                f"Workspace directory not found ({step['cwd']}) — local CI/CD runs only on a host checkout."
                            )
                        rc, out = await self._run_cmd(step["cmd"], step["cwd"], int(step.get("timeout", 300)))

                    logs.append(out if out.endswith("\n") else out + "\n")
                    dur = round(time.monotonic() - t0, 2)
                    steps_state[idx]["duration_sec"] = dur
                    if rc != 0:
                        steps_state[idx]["status"] = "failed"
                        for rem in range(idx + 1, len(steps_state)):
                            steps_state[rem]["status"] = "skipped"
                        final_status = "failed"
                        should_restart = False
                        logs.append(f"!! Step failed with exit code {rc}. Remaining steps skipped.\n")
                        break
                    steps_state[idx]["status"] = "passed"
                    self.store.update_run(run_id, status="running", steps=steps_state, log_text="".join(logs))
            except Exception as exc:
                for st in steps_state:
                    if st.get("status") == "running":
                        st["status"] = "failed"
                    elif st.get("status") == "pending":
                        st["status"] = "skipped"
                final_status = "failed"
                should_restart = False
                logs.append(f"!! Pipeline exception: {exc}\n")
            finally:
                total_dur = round(time.monotonic() - started_mono, 2)
                self.store.update_run(
                    run_id,
                    status=final_status,
                    steps=steps_state,
                    log_text="".join(logs),
                    finished_at=_now_iso(),
                    duration_sec=total_dur,
                )
                self.active_run_id = None
                if should_restart and final_status == "passed":
                    self._restart_director()

    async def get_overview(self) -> dict[str, Any]:
        director_git, cinemind_git, android_git, tv_online = await asyncio.gather(
            asyncio.to_thread(_git_info, self.director_dir),
            asyncio.to_thread(_git_info, self.cinemind_dir),
            asyncio.to_thread(_git_info, self.android_dir),
            asyncio.to_thread(_probe_tv, DEFAULT_TV_IP),
        )
        runs = self.store.list_runs(12)
        active = self.store.get_run(self.active_run_id) if self.active_run_id else None
        return {
            "active_run_id": self.active_run_id,
            "active_run": active,
            "repos": {
                "director": director_git,
                "cinemind": cinemind_git,
                "android": android_git,
            },
            "android_latest": read_android_latest(self.releases_dir),
            "tv": {"ip": DEFAULT_TV_IP, "online": tv_online, "package": "CineMindTV.CineMind"},
            "runs": runs,
        }


def render_mobile_install_page(meta: dict[str, Any] | None, base_url: str) -> str:
    """Render a clean mobile-first APK install page for LAN Android devices."""
    clean_base = html.escape(base_url.rstrip("/"))
    if not meta or not meta.get("apk_exists"):
        body = """
        <p class="muted">No Android APK build is published yet.</p>
        <p class="muted">Open Hivemind → System → Releases and click <strong>Build New APK</strong>.</p>
        """
    else:
        ver = html.escape(str(meta.get("version_name", "1.0.0")))
        code = int(meta.get("version_code", 1))
        size_mb = round(int(meta.get("size_bytes", 0)) / (1024 * 1024), 2)
        sha = html.escape(str(meta.get("sha256", ""))[:16])
        built = html.escape(str(meta.get("built_at", "")))
        body = f"""
        <div class="meta">
          <div><span>Version</span><strong>v{ver} (#{code})</strong></div>
          <div><span>Size</span><strong>{size_mb} MB</strong></div>
          <div><span>SHA-256</span><strong>{sha}…</strong></div>
          <div><span>Built</span><strong>{built}</strong></div>
        </div>
        <a class="cta" href="/app/hivemind-latest.apk">Download Hivemind v{ver} APK</a>
        <ol class="steps">
          <li>Tap <strong>Download Hivemind APK</strong> above.</li>
          <li>Open the downloaded <code>hivemind-latest.apk</code> from your browser or Downloads.</li>
          <li>When prompted once by Android, allow installs from your browser, then tap <strong>Install</strong>.</li>
        </ol>
        <p class="muted">Future updates notify automatically inside the app with 1-tap Install.</p>
        """
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Install Hivemind Android</title>
<style>
  body {{ margin:0; font-family: system-ui, -apple-system, sans-serif; background:#090A0D; color:#F4F6F9; min-height:100vh; display:grid; place-items:center; padding:20px; }}
  .card {{ width:100%; max-width:440px; background:#101217; border:1px solid rgba(255,255,255,0.08); border-radius:20px; padding:26px; box-sizing:border-box; }}
  .tag {{ font-size:11px; letter-spacing:.14em; text-transform:uppercase; color:#38BDF8; font-weight:700; }}
  h1 {{ margin:6px 0 6px; font-size:22px; }}
  .muted {{ color:#9097A6; font-size:13px; line-height:1.5; }}
  .meta {{ display:grid; grid-template-columns:1fr 1fr; gap:10px; margin:18px 0; background:#161921; border-radius:14px; padding:14px; }}
  .meta span {{ display:block; font-size:11px; color:#9097A6; }}
  .meta strong {{ font-size:13px; font-family:ui-monospace,monospace; color:#F4F6F9; }}
  .cta {{ display:block; text-align:center; background:#38BDF8; color:#090A0D; text-decoration:none; font-weight:700; padding:14px 18px; border-radius:12px; font-size:15px; margin:16px 0; }}
  .steps {{ padding-left:18px; color:#C2C7D0; font-size:13px; line-height:1.6; }}
  .back {{ display:inline-block; margin-top:12px; color:#9097A6; font-size:12.5px; text-decoration:none; }}
</style>
</head>
<body>
  <main class="card">
    <div class="tag">Sovereign Mobile App</div>
    <h1>Hivemind for Android</h1>
    <p class="muted">Server: <code>{clean_base}</code></p>
    {body}
    <a class="back" href="/">← Open Web Portal</a>
  </main>
</body>
</html>"""
