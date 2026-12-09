from __future__ import annotations

import json
import os
import pty
import re
import select
import shutil
import signal
import subprocess
import threading
import tempfile
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from portal_safety import single_line_secret

SECRETS_FILE = Path(
    os.environ.get("DIRECTOR_SECRETS_FILE")
    or str(Path(os.environ.get("DIRECTOR_DB_PATH", "/srv/hivemind/data/director/director.db")).with_name("secrets.env"))
)
SESSION_TTL_SECONDS = 600

_ANSI_CSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_ANSI_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")

_HOME = Path(os.environ.get("HIVEMIND_HOME") or os.path.expanduser("~"))
_NPM_BIN = str(_HOME / ".npm-global" / "bin")
_LOCAL_BIN = str(_HOME / ".local" / "bin")

_LOCK = threading.Lock()
_SECRETS_LOCK = threading.Lock()
_SESSIONS: dict[str, "AuthSession"] = {}


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _strip_ansi(text: str) -> str:
    text = _ANSI_OSC_RE.sub("", text)
    text = _ANSI_CSI_RE.sub("", text)
    return text.replace("\r", "")


def _base_env(include_api_keys: bool = True) -> dict[str, str]:
    env = dict(os.environ)
    env["HOME"] = str(_HOME)
    env["PATH"] = f"{_NPM_BIN}:{_LOCAL_BIN}:{env.get('PATH', '/usr/local/bin:/usr/bin:/bin')}"
    if not include_api_keys:
        env.pop("GEMINI_API_KEY", None)
        env.pop("GOOGLE_API_KEY", None)
    return env


def _read_secrets_map() -> dict[str, str]:
    if not SECRETS_FILE.exists():
        return {}
    out: dict[str, str] = {}
    for raw in SECRETS_FILE.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip()
        if (len(v) >= 2) and ((v[0] == v[-1] == '"') or (v[0] == v[-1] == "'")):
            v = v[1:-1]
        if k:
            out[k] = v
    return out


def _write_secrets_map(data: dict[str, str]) -> None:
    SECRETS_FILE.parent.mkdir(parents=True, exist_ok=True)
    lines = [f"{k}={v}" for k, v in sorted(data.items())]
    fd, name = tempfile.mkstemp(prefix=".director-secrets-", dir=SECRETS_FILE.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + ("\n" if lines else ""))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(name, SECRETS_FILE)
    finally:
        Path(name).unlink(missing_ok=True)


def load_secrets() -> None:
    for k, v in _read_secrets_map().items():
        os.environ[k] = v


def save_secret(key: str, value: str) -> None:
    save_secrets({key:value})


def save_secrets(values: dict[str,str]) -> None:
    for key,value in values.items():
        if not re.fullmatch(r"[A-Z][A-Z0-9_]*",key):
            raise ValueError("Invalid credential name.")
        single_line_secret(value)
    with _SECRETS_LOCK:
        data = _read_secrets_map()
        data.update(values)
        _write_secrets_map(data)
        os.environ.update(values)


def delete_secret(key: str) -> None:
    with _SECRETS_LOCK:
        data = _read_secrets_map()
        if key in data:
            data.pop(key, None)
            _write_secrets_map(data)
        os.environ.pop(key, None)


@dataclass
class AuthSession:
    provider: str
    status: str = "starting"
    auth_url: str | None = None
    user_code: str | None = None
    instructions: str = ""
    error: str | None = None
    updated_at: str = field(default_factory=_now_iso)
    created_mono: float = field(default_factory=time.monotonic)
    proc: subprocess.Popen[Any] | None = None
    master_fd: int | None = None
    output_tail: list[str] = field(default_factory=list)
    code_submitted: bool = False
    ready_event: threading.Event = field(default_factory=threading.Event)
    done_event: threading.Event = field(default_factory=threading.Event)

    def append_output(self, chunk: str) -> None:
        for line in _strip_ansi(chunk).splitlines():
            s = line.strip()
            if s:
                self.output_tail.append(s)
                if len(self.output_tail) > 40:
                    self.output_tail = self.output_tail[-40:]

    def to_dict(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "status": self.status,
            "auth_url": self.auth_url,
            "user_code": self.user_code,
            "instructions": self.instructions,
            "error": self.error,
            "updated_at": self.updated_at,
        }


def _close_session_handles(sess: AuthSession) -> None:
    if sess.proc is not None:
        try:
            if sess.proc.poll() is None:
                try:
                    os.killpg(os.getpgid(sess.proc.pid), signal.SIGTERM)
                except Exception:
                    sess.proc.terminate()
                try:
                    sess.proc.wait(timeout=2)
                except Exception:
                    try:
                        os.killpg(os.getpgid(sess.proc.pid), signal.SIGKILL)
                    except Exception:
                        sess.proc.kill()
        except Exception:
            pass
    if sess.master_fd is not None:
        try:
            os.close(sess.master_fd)
        except OSError:
            pass
        sess.master_fd = None


def _cleanup_session_locked(provider: str) -> None:
    old = _SESSIONS.pop(provider, None)
    if old is not None:
        _close_session_handles(old)


def _expire_if_stale_locked(provider: str) -> None:
    sess = _SESSIONS.get(provider)
    if sess and (time.monotonic() - sess.created_mono > SESSION_TTL_SECONDS):
        if sess.status not in {"success", "error", "cancelled"}:
            sess.status = "error"
            sess.error = "Sign-in session timed out after 10 minutes."
            sess.updated_at = _now_iso()
            sess.ready_event.set()
            sess.done_event.set()
        _close_session_handles(sess)


def _ensure_gemini_oauth_selected() -> None:
    settings_path = _HOME / ".gemini" / "settings.json"
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    data: dict[str, Any] = {}
    if settings_path.exists():
        try:
            parsed = json.loads(settings_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                data = parsed
        except Exception:
            data = {}
    sec = data.setdefault("security", {})
    if not isinstance(sec, dict):
        sec = {}
        data["security"] = sec
    auth = sec.setdefault("auth", {})
    if not isinstance(auth, dict):
        auth = {}
        sec["auth"] = auth
    auth["selectedType"] = "oauth-personal"
    tmp = settings_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, settings_path)


def _file_mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _start_codex(sess: AuthSession) -> None:
    env = _base_env(include_api_keys=True)
    codex_exe = shutil.which("codex", path=env["PATH"]) or f"{_NPM_BIN}/codex"
    auth_file = _HOME / ".codex" / "auth.json"
    prev_mtime = _file_mtime(auth_file)
    proc = subprocess.Popen(
        [codex_exe, "login", "--device-auth"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        text=True,
        bufsize=1,
        env=env,
        start_new_session=True,
    )
    sess.proc = proc
    sess.instructions = "Open the OpenAI link below, enter the one-time code, and approve access."

    def _watch() -> None:
        buf = ""
        try:
            assert proc.stdout is not None
            for raw in proc.stdout:
                clean = _strip_ansi(raw)
                buf += clean + "\n"
                sess.append_output(clean)
                with _LOCK:
                    if sess.auth_url is None:
                        urls = re.findall(r"https://[^\s\)\]]+", buf)
                        preferred = [u for u in urls if "auth.openai.com" in u]
                        if preferred:
                            sess.auth_url = preferred[0]
                        elif urls:
                            sess.auth_url = urls[0]
                    if sess.user_code is None:
                        m_code = re.search(r"\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b", buf)
                        if m_code:
                            sess.user_code = m_code.group(1)
                    if sess.auth_url and sess.user_code and sess.status == "starting":
                        sess.status = "waiting_browser"
                        sess.updated_at = _now_iso()
                        sess.ready_event.set()
            rc = proc.wait(timeout=5)
            with _LOCK:
                if sess.status == "cancelled":
                    return
                if rc == 0 or (auth_file.exists() and _file_mtime(auth_file) > prev_mtime):
                    sess.status = "success"
                    sess.error = None
                else:
                    sess.status = "error"
                    sess.error = " | ".join(sess.output_tail[-4:]) or f"codex login exited with code {rc}"
                sess.updated_at = _now_iso()
                sess.ready_event.set()
                sess.done_event.set()
        except Exception as exc:
            with _LOCK:
                if sess.status != "cancelled":
                    sess.status = "error"
                    sess.error = str(exc)
                    sess.updated_at = _now_iso()
                    sess.ready_event.set()
                    sess.done_event.set()

    threading.Thread(target=_watch, daemon=True).start()


def _start_gemini(sess: AuthSession) -> None:
    _ensure_gemini_oauth_selected()
    marker = _HOME / ".gemini" / ".cli_logged_out"
    if marker.exists():
        marker.unlink()
    env = _base_env(include_api_keys=False)
    env["NO_BROWSER"] = "true"
    env["TERM"] = "xterm-256color"
    gemini_exe = shutil.which("gemini", path=env["PATH"]) or f"{_NPM_BIN}/gemini"
    creds_file = _HOME / ".gemini" / "oauth_creds.json"
    prev_exists = creds_file.exists()
    prev_mtime = _file_mtime(creds_file)

    master_fd, slave_fd = pty.openpty()
    proc = subprocess.Popen(
        [gemini_exe],
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        cwd=str(_HOME if _HOME.exists() else Path.cwd()),
        env=env,
        close_fds=True,
        start_new_session=True,
    )
    os.close(slave_fd)
    sess.proc = proc
    sess.master_fd = master_fd
    sess.instructions = "Click Open Google Sign-In, approve access, then copy the authorization code Google displays and paste it below."

    def _watch() -> None:
        raw_acc = ""
        try:
            while True:
                if sess.status == "cancelled":
                    break
                cur_mtime = _file_mtime(creds_file)
                if sess.code_submitted and creds_file.exists() and (not prev_exists or cur_mtime > prev_mtime):
                    time.sleep(1.2)
                    with _LOCK:
                        if sess.status != "cancelled":
                            sess.status = "success"
                            sess.error = None
                            sess.updated_at = _now_iso()
                            sess.ready_event.set()
                            sess.done_event.set()
                    _close_session_handles(sess)
                    return

                if time.monotonic() - sess.created_mono > SESSION_TTL_SECONDS:
                    with _LOCK:
                        sess.status = "error"
                        sess.error = "Gemini sign-in timed out after 10 minutes."
                        sess.updated_at = _now_iso()
                        sess.ready_event.set()
                        sess.done_event.set()
                    _close_session_handles(sess)
                    return

                r, _, _ = select.select([master_fd], [], [], 0.25)
                if r:
                    try:
                        chunk = os.read(master_fd, 8192)
                    except OSError:
                        chunk = b""
                    if not chunk:
                        break
                    text = _strip_ansi(chunk.decode("utf-8", errors="replace"))
                    raw_acc += text
                    sess.append_output(text)
                    with _LOCK:
                        if sess.auth_url is None:
                            m_url = re.search(
                                r"https://accounts\.google\.com/o/oauth2/v2/auth[^\s\r\n]+",
                                raw_acc,
                            )
                            if m_url:
                                sess.auth_url = m_url.group(0).rstrip(".,;)")
                        if sess.auth_url and sess.status == "starting":
                            if "Enter the authorization code" in raw_acc or time.monotonic() - sess.created_mono > 2.5:
                                sess.status = "waiting_code"
                                sess.updated_at = _now_iso()
                                sess.ready_event.set()
                        if sess.code_submitted and "Authentication succeeded" in raw_acc:
                            pass  # wait for oauth_creds.json check right below
                        if sess.code_submitted and "Failed to authenticate with user code" in raw_acc:
                            sess.status = "error"
                            sess.error = "Invalid or expired authorization code. Try Sign In again."
                            sess.updated_at = _now_iso()
                            sess.done_event.set()
                            _close_session_handles(sess)
                            return

                if sess.code_submitted and "Authentication succeeded" in raw_acc:
                    time.sleep(1.2)
                    with _LOCK:
                        if sess.status != "cancelled":
                            sess.status = "success"
                            sess.error = None
                            sess.updated_at = _now_iso()
                            sess.ready_event.set()
                            sess.done_event.set()
                    _close_session_handles(sess)
                    return

                if proc.poll() is not None:
                    break

            cur_mtime = _file_mtime(creds_file)
            with _LOCK:
                if sess.status == "cancelled":
                    return
                if creds_file.exists() and (not prev_exists or cur_mtime > prev_mtime):
                    sess.status = "success"
                    sess.error = None
                elif sess.status not in {"success", "error"}:
                    sess.status = "error"
                    sess.error = " | ".join(sess.output_tail[-4:]) or "Gemini CLI exited before completing authentication."
                sess.updated_at = _now_iso()
                sess.ready_event.set()
                sess.done_event.set()
        except Exception as exc:
            with _LOCK:
                if sess.status != "cancelled":
                    sess.status = "error"
                    sess.error = str(exc)
                    sess.updated_at = _now_iso()
                    sess.ready_event.set()
                    sess.done_event.set()
        finally:
            _close_session_handles(sess)

    threading.Thread(target=_watch, daemon=True).start()


def _tailscale_running() -> bool:
    try:
        out = subprocess.check_output(["tailscale", "status", "--json"], text=True, timeout=3)
        return json.loads(out).get("BackendState") == "Running"
    except Exception:
        return False


def _start_tailscale(sess: AuthSession) -> None:
    proc = subprocess.Popen(
        ["sudo", "-n", "tailscale", "up"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        text=True,
        bufsize=1,
        start_new_session=True,
    )
    sess.proc = proc
    sess.instructions = "Open the Tailscale login link below and approve connecting this server (hivemind)."

    def _watch() -> None:
        buf = ""
        try:
            assert proc.stdout is not None
            for raw in proc.stdout:
                clean = _strip_ansi(raw)
                buf += clean + "\n"
                sess.append_output(clean)
                with _LOCK:
                    if sess.auth_url is None:
                        m_url = re.search(r"https://login\.tailscale\.com/[^\s]+", buf)
                        if m_url:
                            sess.auth_url = m_url.group(0)
                            if sess.status == "starting":
                                sess.status = "waiting_browser"
                                sess.updated_at = _now_iso()
                                sess.ready_event.set()
            rc = proc.wait(timeout=5)
            with _LOCK:
                if sess.status == "cancelled":
                    return
                if rc == 0 or _tailscale_running():
                    sess.status = "success"
                    sess.error = None
                else:
                    sess.status = "error"
                    sess.error = " | ".join(sess.output_tail[-4:]) or f"tailscale up exited with code {rc}"
                sess.updated_at = _now_iso()
                sess.ready_event.set()
                sess.done_event.set()
        except Exception as exc:
            with _LOCK:
                if sess.status != "cancelled":
                    sess.status = "error"
                    sess.error = str(exc)
                    sess.updated_at = _now_iso()
                    sess.ready_event.set()
                    sess.done_event.set()

    threading.Thread(target=_watch, daemon=True).start()


def start_auth(provider: str) -> dict[str, Any]:
    p = provider.strip().lower()
    if p not in {"codex", "gemini", "tailscale"}:
        raise ValueError(f"Unsupported interactive provider: {provider}")

    with _LOCK:
        _cleanup_session_locked(p)
        sess = AuthSession(provider=p)
        _SESSIONS[p] = sess
        if p == "codex":
            _start_codex(sess)
        elif p == "gemini":
            _start_gemini(sess)
        elif p == "tailscale":
            _start_tailscale(sess)

    wait_sec = 12.0 if p == "gemini" else 10.0
    sess.ready_event.wait(timeout=wait_sec)
    with _LOCK:
        if sess.status == "starting" and not sess.auth_url:
            sess.status = "error"
            sess.error = " | ".join(sess.output_tail[-4:]) or f"Timed out waiting for {p} sign-in URL."
            sess.updated_at = _now_iso()
            _close_session_handles(sess)
        return sess.to_dict()


def submit_code(provider: str, code: str) -> dict[str, Any]:
    p = provider.strip().lower()
    clean_code = code.strip()
    if not clean_code:
        raise ValueError("Authorization code cannot be empty")
    if p != "gemini":
        raise ValueError(f"Code submission not used for {provider}")

    with _LOCK:
        _expire_if_stale_locked(p)
        sess = _SESSIONS.get(p)
        if not sess or sess.master_fd is None or sess.status not in {"waiting_code", "verifying"}:
            raise RuntimeError("No active Gemini sign-in session. Click Sign In again.")
        fd = sess.master_fd
        sess.code_submitted = True
        sess.status = "verifying"
        sess.error = None
        sess.updated_at = _now_iso()
        sess.done_event.clear()

    os.write(fd, (clean_code + "\r").encode("utf-8"))
    sess.done_event.wait(timeout=12.0)
    with _LOCK:
        return sess.to_dict()


def save_api_key(provider: str, api_key: str) -> dict[str, Any]:
    p = provider.strip().lower()
    key = api_key.strip()
    if not key:
        raise ValueError("API key cannot be empty")

    if p in {"antigravity", "gemini"}:
        save_secret("GEMINI_API_KEY", key)
        return {"ok": True, "provider": p, "status": "success"}

    if p in {"claude", "anthropic"}:
        save_secret("ANTHROPIC_API_KEY", key)
        return {"ok": True, "provider": "claude", "status": "success"}

    if p in {"codex", "openai"}:
        save_secret("OPENAI_API_KEY", key)
        env = _base_env(include_api_keys=True)
        codex_exe = shutil.which("codex", path=env["PATH"])
        if codex_exe:
            try:
                subprocess.run(
                    [codex_exe, "login", "--with-api-key"],
                    input=key + "\n",
                    text=True,
                    capture_output=True,
                    timeout=15,
                    env=env,
                )
            except Exception:
                pass
        return {"ok": True, "provider": "codex", "status": "success"}

    raise ValueError(f"API key login not supported for {provider}")


def get_state(provider: str) -> dict[str, Any]:
    p = provider.strip().lower()
    with _LOCK:
        _expire_if_stale_locked(p)
        sess = _SESSIONS.get(p)
        if not sess:
            return {
                "provider": p,
                "status": "idle",
                "auth_url": None,
                "user_code": None,
                "instructions": "",
                "error": None,
                "updated_at": _now_iso(),
            }
        return sess.to_dict()


def cancel_auth(provider: str) -> dict[str, Any]:
    p = provider.strip().lower()
    with _LOCK:
        sess = _SESSIONS.get(p)
        if not sess:
            return {"ok": True, "provider": p, "status": "idle"}
        sess.status = "cancelled"
        sess.updated_at = _now_iso()
        sess.ready_event.set()
        sess.done_event.set()
        _close_session_handles(sess)
        _SESSIONS.pop(p, None)
        return {"ok": True, "provider": p, "status": "cancelled"}


def logout_provider(provider: str) -> dict[str, Any]:
    p = provider.strip().lower()
    cancel_auth(p)
    env = _base_env(include_api_keys=True)

    if p in {"codex", "openai"}:
        codex_exe = shutil.which("codex", path=env["PATH"]) or f"{_NPM_BIN}/codex"
        try:
            subprocess.run([codex_exe, "logout"], capture_output=True, text=True, timeout=10, env=env)
        except Exception:
            pass
        auth_file = _HOME / ".codex" / "auth.json"
        if auth_file.exists():
            auth_file.unlink()
        delete_secret("OPENAI_API_KEY")
        return {"ok": True, "provider": "codex", "ready": False}

    if p in {"claude", "anthropic"}:
        delete_secret("ANTHROPIC_API_KEY")
        return {"ok": True, "provider": "claude", "ready": False}

    if p == "gemini":
        gem_dir = _HOME / ".gemini"
        gem_dir.mkdir(parents=True, exist_ok=True)
        for fname in ("oauth_creds.json", "google_accounts.json"):
            f = gem_dir / fname
            if f.exists():
                f.unlink()
        delete_secret("GEMINI_CLI_API_KEY")
        (gem_dir / ".cli_logged_out").write_text("1\n", encoding="utf-8")
        return {"ok": True, "provider": p, "ready": False}

    if p == "antigravity":
        delete_secret("GEMINI_API_KEY")
        delete_secret("GOOGLE_API_KEY")
        return {"ok": True, "provider": p, "ready": False}

    if p == "tailscale":
        try:
            subprocess.run(["sudo", "-n", "tailscale", "logout"], capture_output=True, text=True, timeout=10)
        except Exception:
            pass
        return {"ok": True, "provider": p, "ready": False}

    raise ValueError(f"Unsupported provider: {provider}")
