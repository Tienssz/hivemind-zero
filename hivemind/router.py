from __future__ import annotations

import asyncio
import importlib.metadata
import importlib.util
import json
import os
import re
import shutil
import signal
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Any, AsyncIterator

import httpx

from upstream_io import ClientPool

SOUL_PATH = Path(os.environ.get("HIVEMIND_SOUL_PATH", "/srv/hivemind/soul/SOUL.md"))
SOUL_HISTORY_DIR = Path(os.environ.get("HIVEMIND_SOUL_HISTORY", "/srv/hivemind/soul/history"))
SKILLS_DIR = Path(os.environ.get("HIVEMIND_SKILLS_DIR", "/srv/hivemind/skills"))
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
VAULT_URL = os.environ.get("VAULT_URL", "http://127.0.0.1:8001")
CHAT_MODEL = os.environ.get("CHAT_MODEL", "qwen2.5:3b")
HOST_IP = os.environ.get("HIVEMIND_IP", "192.168.1.100")

_VERSION_CACHE: dict[str, str] = {}
_OLLAMA_DISCOVERED: dict[str, Any] = {"url": "", "ts": 0.0}
_OLLAMA_CANDIDATES = (
    "http://ollama:11434",
    "http://127.0.0.1:11434",
    "http://host.docker.internal:11434",
)


def reset_ollama_cache() -> None:
    _OLLAMA_DISCOVERED["url"] = ""
    _OLLAMA_DISCOVERED["ts"] = 0.0


def get_ollama_url() -> str:
    explicit = os.environ.get("OLLAMA_URL", "").strip().rstrip("/")
    if explicit:
        return explicit
    discovered = str(_OLLAMA_DISCOVERED.get("url") or "").strip().rstrip("/")
    if discovered:
        return discovered
    return OLLAMA_URL.rstrip("/")


async def discover_ollama_url(
    client: httpx.AsyncClient,
    *,
    blank_slate: bool = False,
) -> tuple[str, bool, int | None, float, list[str], str]:
    import time as _t

    explicit = os.environ.get("OLLAMA_URL", "").strip().rstrip("/")
    candidates = [get_ollama_url()] if (explicit or not blank_slate) else list(_OLLAMA_CANDIDATES)
    last_err = ""
    last_status: int | None = None
    last_ms = 0.0
    for base in candidates:
        t0 = _t.perf_counter()
        try:
            r = await client.get(f"{base}/api/tags", follow_redirects=True)
            ms = round((_t.perf_counter() - t0) * 1000, 1)
            models: list[str] = []
            if r.status_code == 200:
                raw_models = r.json().get("models") or []
                models = [m["name"] for m in raw_models if isinstance(m, dict) and "name" in m]
            if r.status_code < 400:
                if not explicit:
                    _OLLAMA_DISCOVERED["url"] = base
                    _OLLAMA_DISCOVERED["ts"] = _t.monotonic()
                return base, True, r.status_code, ms, models, ""
            last_status = r.status_code
            last_ms = ms
        except Exception as exc:
            last_ms = round((_t.perf_counter() - t0) * 1000, 1)
            last_err = str(exc)
    return candidates[0], False, last_status, last_ms, [], last_err


_HTTP_POOL = ClientPool()
http_pool = _HTTP_POOL.lifespan


def _ollama_http(timeout: float):
    return _HTTP_POOL.client(timeout, lambda: httpx.AsyncClient(
        timeout=timeout, trust_env=False,
        limits=httpx.Limits(max_connections=8, max_keepalive_connections=4),
    ))


def clean_llm_reply(text: str) -> str:
    cleaned = re.sub(r"<think>.*?</think>", "", text, flags=re.S)
    if "</think>" in cleaned:
        cleaned = cleaned.split("</think>", 1)[1]
    return cleaned.strip()


def load_soul() -> str:
    if SOUL_PATH.exists():
        return SOUL_PATH.read_text(encoding="utf-8")
    if os.environ.get("HIVEMIND_BLANK_SLATE", "").strip().lower() in {"1", "true", "yes", "on"}:
        return "# Hivemind Soul\nYou are Hivemind, a calm, local-first smart home AI assistant.\n"
    return (
        "# Hivemind Soul\n"
        "You are Hivemind, Your helpful household AI living on his Dell Precision 5530.\n"
    )


def save_soul(content: str) -> dict[str, Any]:
    SOUL_PATH.parent.mkdir(parents=True, exist_ok=True)
    SOUL_HISTORY_DIR.mkdir(parents=True, exist_ok=True)
    archived_as = None
    if SOUL_PATH.exists():
        old = SOUL_PATH.read_text(encoding="utf-8")
        if old != content:
            stamp = datetime.now().astimezone().strftime("%Y%m%d-%H%M%S")
            snap = SOUL_HISTORY_DIR / f"SOUL-{stamp}.md"
            snap.write_text(old, encoding="utf-8")
            archived_as = snap.name
    SOUL_PATH.write_text(content, encoding="utf-8")
    return {"saved": True, "bytes": len(content.encode("utf-8")), "archived_snapshot": archived_as}


def list_soul_history(limit: int = 20) -> list[dict[str, Any]]:
    if not SOUL_HISTORY_DIR.exists():
        return []
    files = sorted(SOUL_HISTORY_DIR.glob("SOUL-*.md"), reverse=True)[:limit]
    return [{"name": f.name, "size": f.stat().st_size} for f in files]


def _cli_env() -> dict[str, str]:
    npm_bin = Path.home() / ".npm-global" / "bin"
    local_bin = Path.home() / ".local" / "bin"
    return {**os.environ, "PATH": f"{npm_bin}:{local_bin}:{os.environ.get('PATH', '')}"}


def _probe_version(cmd_path: str, key: str) -> str:
    if key in _VERSION_CACHE:
        return _VERSION_CACHE[key]
    try:
        out = subprocess.check_output([cmd_path, "--version"], text=True, timeout=4, env=_cli_env()).strip()
        ver = out.splitlines()[0] if out else "installed"
    except Exception:
        ver = "installed"
    _VERSION_CACHE[key] = ver
    return ver


def _gemini_account_email() -> str | None:
    acct_file = Path.home() / ".gemini" / "google_accounts.json"
    if not acct_file.exists():
        return None
    try:
        data = json.loads(acct_file.read_text(encoding="utf-8"))
        active = data.get("active")
        return str(active) if active else None
    except Exception:
        return None


def get_layer2_status() -> dict[str, Any]:
    env = _cli_env()
    codex_exe = shutil.which("codex", path=env["PATH"])
    gemini_exe = shutil.which("gemini", path=env["PATH"])

    codex_oauth = (Path.home() / ".codex" / "auth.json").exists()
    codex_apikey = bool(os.environ.get("OPENAI_API_KEY"))
    codex_auth = codex_oauth or codex_apikey

    try:
        agy_installed = importlib.util.find_spec("google.antigravity") is not None
    except ModuleNotFoundError:
        agy_installed = False
    agy_apikey = bool(os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY"))
    agy_creds = (Path.home() / ".gemini" / "antigravity" / "credentials.json").exists()
    agy_auth = agy_apikey or agy_creds

    gemini_oauth = (Path.home() / ".gemini" / "oauth_creds.json").exists()
    gemini_cli_apikey = bool(os.environ.get("GEMINI_CLI_API_KEY"))
    gemini_logged_out = (Path.home() / ".gemini" / ".cli_logged_out").exists()
    gemini_apikey = gemini_cli_apikey or (
        bool(os.environ.get("GEMINI_API_KEY")) and not agy_installed and not gemini_logged_out
    )
    gemini_auth = gemini_oauth or gemini_apikey

    agy_ver = None
    if agy_installed:
        try:
            agy_ver = importlib.metadata.version("google-antigravity")
        except Exception:
            agy_ver = "installed"

    anthropic_apikey = bool(os.environ.get("ANTHROPIC_API_KEY"))
    openai_model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini")
    gemini_model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash")
    anthropic_model = os.environ.get("ANTHROPIC_MODEL", "claude-3-5-haiku-latest")
    gemini_ready_auth = "oauth" if gemini_oauth else ("api_key" if (gemini_apikey or agy_apikey) else None)

    return {
        "codex": {
            "installed": bool(codex_exe),
            "ready": bool((codex_exe and codex_auth) or codex_apikey),
            "auth_method": "oauth" if codex_oauth else ("api_key" if codex_apikey else None),
            "account": None,
            "path": codex_exe,
            "version": _probe_version(codex_exe, "codex") if codex_exe else (openai_model if codex_apikey else None),
            "login_cmd": 'Paste an OpenAI API key in System -> Integrations',
        },
        "gemini": {
            "installed": bool(gemini_exe),
            "ready": bool((gemini_exe and gemini_auth) or agy_apikey),
            "auth_method": gemini_ready_auth,
            "account": _gemini_account_email() if gemini_oauth else None,
            "path": gemini_exe,
            "version": _probe_version(gemini_exe, "gemini") if gemini_exe else (gemini_model if agy_apikey else None),
            "login_cmd": 'Paste a Gemini API key in System -> Integrations',
        },
        "claude": {
            "installed": False,
            "ready": anthropic_apikey,
            "auth_method": "api_key" if anthropic_apikey else None,
            "account": None,
            "path": None,
            "version": anthropic_model if anthropic_apikey else None,
            "login_cmd": 'Paste an Anthropic API key in System -> Integrations',
        },
        "antigravity": {
            "installed": agy_installed,
            "ready": bool(agy_installed and agy_auth),
            "auth_method": "api_key" if agy_apikey else ("oauth" if agy_creds else None),
            "account": None,
            "version": agy_ver,
            "login_cmd": 'Set GEMINI_API_KEY or GOOGLE_API_KEY in hivemind-director.service',
        },
    }


def parse_command(user_msg: str) -> tuple[str | None, str]:
    s = user_msg.strip()
    lower = s.lower()
    if lower == "/status" or lower.startswith("/status "):
        return "local", s
    prefixes = [
        ("/remember ", "remember"),
        ("/local ", "local"),
        ("/codex ", "codex"),
        ("/gemini ", "gemini"),
        ("/claude ", "claude"),
        ("/antigravity ", "antigravity"),
        ("/agy ", "antigravity"),
        ("/deep ", "deep"),
    ]
    for pref, cmd in prefixes:
        if lower.startswith(pref):
            return cmd, s[len(pref):].strip()
    if lower in {"/local", "/codex", "/gemini", "/claude", "/antigravity", "/agy", "/deep"}:
        return lower.lstrip("/").replace("agy", "antigravity"), ""
    return None, s


def pick_cloud_fallback(l2: dict[str, Any]) -> str | None:
    for pick in ("codex", "gemini", "claude", "antigravity"):
        if (l2.get(pick) or {}).get("ready"):
            return pick
    return None


async def classify_route(user_msg: str, recent_history: list[dict[str, str]], auto_route: bool = True) -> dict[str, Any]:
    cmd, clean_msg = parse_command(user_msg)
    if cmd == "remember":
        return {"route": "remember", "clean_msg": clean_msg, "reason": "Explicit /remember command", "explicit": True}
    if cmd in {"local", "codex", "gemini", "claude", "antigravity"}:
        return {"route": cmd, "clean_msg": clean_msg or user_msg, "reason": f"Explicit /{cmd} override", "explicit": True}
    if cmd == "deep":
        l2 = await asyncio.to_thread(get_layer2_status)
        for pick in ("gemini", "codex", "claude", "antigravity"):
            if (l2.get(pick) or {}).get("ready"):
                return {"route": pick, "clean_msg": clean_msg or user_msg, "reason": f"Explicit /deep -> {pick}", "explicit": True}
        return {"route": "codex", "clean_msg": clean_msg or user_msg, "reason": "Explicit /deep requested", "explicit": True}

    if not auto_route or len(clean_msg) < 18:
        return {"route": "local", "clean_msg": clean_msg, "reason": "System 1 local fast path", "explicit": False}

    low = clean_msg.lower()
    is_household_query = bool(re.search(
        r"(?:\b(?:light|lights|lamp|hue|scene|dim|brightness|backyard|garden|front|garden|frontyard|hallway|bedroom|living room|office|guest_room|pink|roof_terrace|sensor|motion|temperature|thermostat|doorbell|camera|airco|switch|turn on|turn off|wifi|wi-fi|unifi|access point|movie|film|cinemind|watchlist|tv|series|show|movie night|turned on|turned off|on right now)\b|/status\b)",
        low,
    ))
    is_code_query = bool(re.search(
        r"\b(?:code|coding|refactor|script|python|docker|systemd|bug|debug|debugging|stack trace|git|repo)\b",
        low,
    ))
    if is_household_query and not is_code_query:
        return {"route": "local", "clean_msg": clean_msg, "reason": "System 1 household/live-context fast path", "explicit": False}

    hist_hint = "\n".join(f"{m['role']}: {m['content'][:160]}" for m in recent_history[-3:])
    triage_prompt = (
        "Classify which cognitive layer should answer the user's message.\n"
        "- local: greetings, quick Q&A, status checks, live smart-home light/sensor checks, Home Assistant status, Wi-Fi status, CineMind queries, memory lookup, household chat, simple questions (default).\n"
        "- codex: multi-file software engineering, code debugging, repo refactoring, shell/Docker troubleshooting.\n"
        "- gemini: deep research synthesis, complex multi-step planning, long architectural reasoning.\n"
        "- antigravity: autonomous multi-step agent tasks needing tool execution across workspace.\n"
        'Return strict JSON: {"route":"local|codex|gemini|antigravity","reason":"short 3-8 word reason"}\n\n'
        f"Recent:\n{hist_hint}\n\nUser: {clean_msg[:1200]}"
    )
    try:
        async with _ollama_http(8.0) as client:
            r = await client.post(
                f"{get_ollama_url()}/api/chat",
                json={
                    "model": CHAT_MODEL,
                    "stream": False,
                    "think": False,
                    "format": "json",
                    "messages": [{"role": "user", "content": triage_prompt}],
                },
            )
            if r.status_code == 200:
                raw = clean_llm_reply(r.json().get("message", {}).get("content", ""))
                data = json.loads(raw)
                route = str(data.get("route", "local")).lower().strip()
                if route not in {"local", "codex", "gemini", "antigravity"}:
                    route = "local"
                reason = str(data.get("reason") or f"Auto-routed to {route}")
                if route == "antigravity":
                    l2 = await asyncio.to_thread(get_layer2_status)
                    if l2["antigravity"].get("auth_method") == "api_key":
                        if l2["gemini"]["ready"]:
                            route = "gemini"
                        elif l2["codex"]["ready"]:
                            route = "codex"
                        else:
                            route = "local"
                        reason = f"{reason} (OAuth preferred -> {route})"
                return {
                    "route": route,
                    "clean_msg": clean_msg,
                    "reason": reason,
                    "explicit": False,
                }
    except Exception:
        pass
    return {"route": "local", "clean_msg": clean_msg, "reason": "System 1 default", "explicit": False}


def build_unified_system_prompt(
    soul_text: str,
    recalled: list[dict[str, Any]],
    graph_facts: list[dict[str, Any]] | None = None,
) -> str:
    mem_block = "\n".join(f"- [{m['category']}] {m['title']}: {m['content']}" for m in recalled) or "- (No specific vault memories matched.)"
    graph_section = ""
    if graph_facts:
        lines = [
            f"- {f['src']} {f['rel']} {f['dst']}"
            for f in graph_facts[:15]
            if isinstance(f, dict) and f.get("src") and f.get("rel") and f.get("dst")
        ]
        if lines:
            graph_section = "\n\n## Household Knowledge Graph\n" + "\n".join(lines)
    return (
        f"{soul_text.strip()}\n\n"
        "---\n"
        f"## Live System Context\n"
        f"- Host: hivemind ({HOST_IP}) | Local System 1: {CHAT_MODEL}\n"
        f"- Note: Speak as Hivemind in one consistent voice. Ground answers in recalled memories below when relevant.\n\n"
        f"## Recalled Sovereign Memories\n{mem_block}"
        f"{graph_section}"
    )


async def stream_local_ollama(messages: list[dict[str, str]]) -> AsyncIterator[str]:
    in_think = False
    buf = ""
    async with _ollama_http(90.0) as client:
        async with client.stream(
            "POST",
            f"{get_ollama_url()}/api/chat",
            json={"model": CHAT_MODEL, "stream": True, "think": False, "messages": messages},
        ) as resp:
            if resp.status_code != 200:
                raise RuntimeError(f"Ollama could not respond (HTTP {resp.status_code}).")
            async for line in resp.aiter_lines():
                if not line.strip():
                    continue
                try:
                    chunk = json.loads(line)
                except Exception:
                    continue
                delta = chunk.get("message", {}).get("content") or ""
                if not delta:
                    continue
                buf += delta
                while buf:
                    if in_think:
                        end_idx = buf.find("</think>")
                        if end_idx != -1:
                            buf = buf[end_idx + len("</think>"):].lstrip()
                            in_think = False
                        else:
                            buf = ""
                    else:
                        start_idx = buf.find("<think>")
                        if start_idx != -1:
                            if start_idx > 0:
                                yield buf[:start_idx]
                            buf = buf[start_idx + len("<think>"):]
                            in_think = True
                        elif "</think>" in buf:
                            buf = buf.split("</think>", 1)[1].lstrip()
                        elif "<" in buf and len(buf) - buf.rfind("<") < 8:
                            safe = buf[: buf.rfind("<")]
                            if safe:
                                yield safe
                            buf = buf[buf.rfind("<"):]
                            break
                        else:
                            yield buf
                            buf = ""
            if buf and not in_think:
                yield buf


async def _run_cli(argv: list[str], prompt: str, env: dict[str, str], *, timeout: float = 120.0) -> str:
    """Cancellation/timeout terminates the child (and POSIX descendants)."""
    process_group = os.name == "posix"
    proc = await asyncio.create_subprocess_exec(
        *argv, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, env=env,
        **({"start_new_session": True} if process_group else {}),
    )
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(prompt.encode()), timeout)
    except (TimeoutError, asyncio.CancelledError) as exc:
        try:
            if process_group:
                os.killpg(proc.pid, signal.SIGKILL)
            elif proc.returncode is None:
                proc.kill()
        except ProcessLookupError:
            pass
        try:
            await asyncio.wait_for(proc.wait(), 2.0)
        except TimeoutError:
            pass
        if isinstance(exc, TimeoutError):
            raise RuntimeError("Local assistant process timed out.") from None
        raise
    if proc.returncode != 0:
        raise RuntimeError(f"Local assistant process exited with status {proc.returncode}.")
    return stdout.decode(errors="replace").strip()


async def run_openai_api(system_prompt: str, history: list[dict[str, str]], user_msg: str) -> str:
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("OPENAI_API_KEY not configured")
    model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini"
    msgs = [
        {"role": "system", "content": system_prompt},
        *[{"role": ("assistant" if m.get("role") == "assistant" else "user"), "content": str(m.get("content", ""))} for m in history[-6:]],
        {"role": "user", "content": user_msg},
    ]
    async with httpx.AsyncClient(timeout=60.0) as client:
        r = await client.post(
            "https://api.openai.com/v1/chat/completions",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={"model": model, "messages": msgs},
        )
    if r.status_code >= 400:
        raise RuntimeError(f"OpenAI API error ({r.status_code}): {r.text[:160]}")
    data = r.json()
    text = ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
    return str(text).strip()


async def run_gemini_api(system_prompt: str, history: list[dict[str, str]], user_msg: str) -> str:
    api_key = (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY not configured")
    model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash").strip() or "gemini-2.5-flash"
    contents = [
        {"role": ("model" if m.get("role") == "assistant" else "user"), "parts": [{"text": str(m.get("content", ""))}]}
        for m in history[-6:]
    ]
    contents.append({"role": "user", "parts": [{"text": user_msg}]})
    async with httpx.AsyncClient(timeout=60.0) as client:
        r = await client.post(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
            headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
            json={"systemInstruction": {"parts": [{"text": system_prompt}]}, "contents": contents},
        )
    if r.status_code >= 400:
        raise RuntimeError(f"Gemini API error ({r.status_code}): {r.text[:160]}")
    data = r.json()
    parts = (((data.get("candidates") or [{}])[0].get("content") or {}).get("parts") or [])
    return "".join(str(p.get("text", "")) for p in parts if isinstance(p, dict)).strip()


async def run_anthropic_api(system_prompt: str, history: list[dict[str, str]], user_msg: str) -> str:
    api_key = os.environ.get("ANTHROPIC_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("ANTHROPIC_API_KEY not configured")
    model = os.environ.get("ANTHROPIC_MODEL", "claude-3-5-haiku-latest").strip() or "claude-3-5-haiku-latest"
    msgs = [
        {"role": ("assistant" if m.get("role") == "assistant" else "user"), "content": str(m.get("content", ""))}
        for m in history[-6:]
    ]
    msgs.append({"role": "user", "content": user_msg})
    async with httpx.AsyncClient(timeout=60.0) as client:
        r = await client.post(
            "https://api.anthropic.com/v1/messages",
            headers={
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
                "Content-Type": "application/json",
            },
            json={"model": model, "max_tokens": 1024, "system": system_prompt, "messages": msgs},
        )
    if r.status_code >= 400:
        raise RuntimeError(f"Anthropic API error ({r.status_code}): {r.text[:160]}")
    data = r.json()
    blocks = data.get("content") or []
    return "".join(str(b.get("text", "")) for b in blocks if isinstance(b, dict) and b.get("type") == "text").strip()


async def run_codex_cli(system_prompt: str, history: list[dict[str, str]], user_msg: str) -> str:
    env = _cli_env()
    exe = await asyncio.to_thread(shutil.which, "codex", path=env["PATH"])
    if not exe:
        if os.environ.get("OPENAI_API_KEY", "").strip():
            return await run_openai_api(system_prompt, history, user_msg)
        raise RuntimeError("codex CLI not installed")
    hist_txt = "\n".join(f"{m['role'].upper()}: {m['content']}" for m in history[-6:])
    full_prompt = f"{system_prompt}\n\n## Recent Timeline\n{hist_txt}\n\nUSER: {user_msg}\n\nRespond directly as Hivemind:"
    return await _run_cli(
        [exe, "exec", "--sandbox", "read-only", "--skip-git-repo-check", "-C", "/srv/hivemind", "-"],
        full_prompt, env,
    )


async def run_gemini_cli(system_prompt: str, history: list[dict[str, str]], user_msg: str) -> str:
    env = _cli_env()
    if await asyncio.to_thread((Path.home() / ".gemini" / "oauth_creds.json").exists):
        env.pop("GEMINI_API_KEY", None)
        env.pop("GOOGLE_API_KEY", None)
    exe = await asyncio.to_thread(shutil.which, "gemini", path=env["PATH"])
    if not exe:
        if (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip():
            return await run_gemini_api(system_prompt, history, user_msg)
        raise RuntimeError("gemini CLI not installed")
    hist_txt = "\n".join(f"{m['role'].upper()}: {m['content']}" for m in history[-6:])
    full_prompt = f"{system_prompt}\n\n## Recent Timeline\n{hist_txt}\n\nUSER: {user_msg}\n\nRespond directly as Hivemind:"
    return await _run_cli(
        [exe, "-p", "Follow the system persona and answer the final USER message concisely as Hivemind."],
        full_prompt, env,
    )


async def stream_antigravity_sdk(system_prompt: str, history: list[dict[str, str]], user_msg: str) -> AsyncIterator[str]:
    from google.antigravity import Agent, CapabilitiesConfig, LocalAgentConfig
    from google.antigravity.types import McpStreamableHttpServer

    hist_txt = "\n".join(f"{m['role'].upper()}: {m['content']}" for m in history[-6:])
    prompt = f"Recent Timeline:\n{hist_txt}\n\nUSER: {user_msg}" if hist_txt else user_msg
    config = LocalAgentConfig(
        system_instructions=system_prompt,
        capabilities=CapabilitiesConfig(),
        workspaces=["/srv/hivemind"],
        skills_paths=[str(SKILLS_DIR)] if SKILLS_DIR.exists() else None,
        mcp_servers=[McpStreamableHttpServer(name="hivemind-vault", url=f"{VAULT_URL}/mcp/")],
        api_key=os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY"),
    )
    async with Agent(config) as agent:
        response = await agent.chat(prompt)
        async for token in response:
            yield str(token)
