"""Optional ElevenLabs Studio TTS + local Piper TTS router (sidecar or embedded CPU) for Hivemind Director."""

from __future__ import annotations

import asyncio
import importlib.util
import io
import json
import os
import re
import threading
import wave
from pathlib import Path
from typing import Any

import httpx

import auth_manager

DEFAULT_ELEVENLABS_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb"
DEFAULT_ELEVENLABS_MODEL_ID = "eleven_flash_v2_5"
DEFAULT_PIPER_VOICE = "en_US-lessac-medium"

PIPER_VOICES: dict[str, dict[str, Any]] = {
    "en_US-lessac-medium": {
        "id": "en_US-lessac-medium",
        "label": "Lessac (US English · Medium · ~63 MB)",
        "size_mb": 63,
        "onnx_url": "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx?download=true",
        "config_url": "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json?download=true",
    },
    "en_GB-alba-medium": {
        "id": "en_GB-alba-medium",
        "label": "Alba (UK English · Medium · ~63 MB)",
        "size_mb": 63,
        "onnx_url": "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_GB/alba/medium/en_GB-alba-medium.onnx?download=true",
        "config_url": "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_GB/alba/medium/en_GB-alba-medium.onnx.json?download=true",
    },
}

ELEVENLABS_PRESETS: list[dict[str, str]] = [
    {"id": "JBFqnCBsd6RMkjVDRZzb", "label": "George (Warm British Narrator)"},
    {"id": "21m00Tcm4TlvDq8ikWAM", "label": "Rachel (Calm & Clear)"},
    {"id": "pNInz6obpgDQGcFmaJgB", "label": "Adam (Deep Studio)"},
    {"id": "EXAVITQu4vr4xnSDxMaL", "label": "Bella (Soft Conversational)"},
]

ELEVENLABS_MODELS: list[dict[str, str]] = [
    {"id": "eleven_flash_v2_5", "label": "Eleven Flash v2.5 (Fast / Low Latency)"},
    {"id": "eleven_multilingual_v2", "label": "Eleven Multilingual v2 (Expressive)"},
]

VOICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
MODEL_ID_RE = re.compile(r"^[A-Za-z0-9._-]{4,64}$")
VALID_PROVIDERS = {"piper", "elevenlabs"}

_PIPER_CACHE_LOCK = threading.Lock()
_PIPER_VOICE_CACHE: dict[str, Any] = {}
_PIPER_PULL_LOCK: asyncio.Lock | None = None
_PIPER_PULL_PROGRESS: dict[str, Any] = {
    "active": False,
    "voice": "",
    "downloaded_bytes": 0,
    "total_bytes": 0,
    "percent": 0,
    "status": "idle",
}


def get_piper_pull_progress() -> dict[str, Any]:
    return dict(_PIPER_PULL_PROGRESS)


class VoiceTTSError(RuntimeError):
    """Client-safe TTS synthesis error."""

    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


def _get_pull_lock() -> asyncio.Lock:
    global _PIPER_PULL_LOCK
    if _PIPER_PULL_LOCK is None:
        _PIPER_PULL_LOCK = asyncio.Lock()
    return _PIPER_PULL_LOCK


def get_piper_models_dir() -> Path:
    explicit = os.environ.get("HIVEMIND_PIPER_DIR", "").strip()
    if explicit:
        return Path(explicit)
    db_path = os.environ.get("DIRECTOR_DB_PATH", "").strip()
    if db_path:
        return Path(db_path).resolve().parent / "piper"
    return Path(__file__).resolve().parent / "data" / "piper"


def _read_config_value(secrets_map: dict[str, str], key: str, default: str = "") -> str:
    val = secrets_map.get(key)
    if val is None or not str(val).strip():
        val = os.environ.get(key, default)
    return str(val or default).strip()


def _resolve_raw_settings() -> dict[str, str]:
    secrets_map = auth_manager._read_secrets_map()
    provider = _read_config_value(secrets_map, "VOICE_TTS_PROVIDER", "piper").lower()
    if provider not in VALID_PROVIDERS:
        provider = "piper"
    api_key = _read_config_value(secrets_map, "ELEVENLABS_API_KEY", "")
    voice_id = _read_config_value(secrets_map, "ELEVENLABS_VOICE_ID", DEFAULT_ELEVENLABS_VOICE_ID)
    if not VOICE_ID_RE.match(voice_id):
        voice_id = DEFAULT_ELEVENLABS_VOICE_ID
    model_id = _read_config_value(secrets_map, "ELEVENLABS_MODEL_ID", DEFAULT_ELEVENLABS_MODEL_ID)
    if not MODEL_ID_RE.match(model_id):
        model_id = DEFAULT_ELEVENLABS_MODEL_ID
    piper_voice = _read_config_value(secrets_map, "PIPER_VOICE_MODEL", DEFAULT_PIPER_VOICE)
    if piper_voice not in PIPER_VOICES:
        piper_voice = DEFAULT_PIPER_VOICE
    return {
        "provider": provider,
        "api_key": api_key,
        "voice_id": voice_id,
        "model_id": model_id,
        "piper_voice": piper_voice,
    }


def _piper_model_paths(voice_id: str, models_dir: Path | None = None) -> tuple[Path, Path]:
    base_dir = models_dir or get_piper_models_dir()
    return base_dir / f"{voice_id}.onnx", base_dir / f"{voice_id}.onnx.json"


def _is_voice_model_installed(voice_id: str, models_dir: Path | None = None) -> bool:
    if voice_id not in PIPER_VOICES:
        return False
    onnx_path, cfg_path = _piper_model_paths(voice_id, models_dir)
    try:
        return (
            onnx_path.is_file()
            and cfg_path.is_file()
            and onnx_path.stat().st_size > 0
            and cfg_path.stat().st_size > 0
        )
    except OSError:
        return False


def get_piper_status(selected_voice: str | None = None) -> dict[str, Any]:
    engine_installed = importlib.util.find_spec("piper") is not None
    models_dir = get_piper_models_dir()
    voice_id = selected_voice if (selected_voice in PIPER_VOICES) else _resolve_raw_settings()["piper_voice"]
    voices_out: list[dict[str, Any]] = []
    for vid, meta in PIPER_VOICES.items():
        voices_out.append({
            "id": vid,
            "label": meta["label"],
            "size_mb": meta["size_mb"],
            "installed": _is_voice_model_installed(vid, models_dir),
        })
    model_installed = _is_voice_model_installed(voice_id, models_dir)
    return {
        "piper_engine_installed": engine_installed,
        "piper_model_installed": model_installed,
        "piper_embedded_ready": bool(engine_installed and model_installed),
        "piper_voice": voice_id,
        "piper_voices": voices_out,
    }


def is_embedded_piper_ready() -> bool:
    return bool(get_piper_status()["piper_embedded_ready"])


def get_voice_settings() -> dict[str, Any]:
    raw = _resolve_raw_settings()
    configured = bool(raw["api_key"])
    active_provider = "elevenlabs" if (raw["provider"] == "elevenlabs" and configured) else "piper"
    return {
        "provider": raw["provider"],
        "active_provider": active_provider,
        "elevenlabs_configured": configured,
        "voice_id": raw["voice_id"],
        "model_id": raw["model_id"],
        "presets": ELEVENLABS_PRESETS,
        "models": ELEVENLABS_MODELS,
        **get_piper_status(raw["piper_voice"]),
    }


def save_voice_settings(
    provider: str,
    api_key: str | None = None,
    voice_id: str | None = None,
    model_id: str | None = None,
    piper_voice: str | None = None,
) -> dict[str, Any]:
    prov = (provider or "piper").strip().lower()
    if prov not in VALID_PROVIDERS:
        raise ValueError("Provider must be  piper or elevenlabs.")

    updates: dict[str, str] = {"VOICE_TTS_PROVIDER": prov}

    if voice_id is not None and voice_id.strip():
        vid = voice_id.strip()
        if not VOICE_ID_RE.match(vid):
            raise ValueError("Invalid ElevenLabs Voice ID format.")
        updates["ELEVENLABS_VOICE_ID"] = vid

    if model_id is not None and model_id.strip():
        mid = model_id.strip()
        if not MODEL_ID_RE.match(mid):
            raise ValueError("Invalid ElevenLabs Model ID format.")
        updates["ELEVENLABS_MODEL_ID"] = mid

    if piper_voice is not None and piper_voice.strip():
        pv = piper_voice.strip()
        if pv not in PIPER_VOICES:
            raise ValueError("Unknown Piper voice model.")
        updates["PIPER_VOICE_MODEL"] = pv

    if api_key is not None and api_key.strip():
        updates["ELEVENLABS_API_KEY"] = api_key.strip()

    auth_manager.save_secrets(updates)
    return get_voice_settings()


def clear_elevenlabs() -> dict[str, Any]:
    auth_manager.delete_secret("ELEVENLABS_API_KEY")
    auth_manager.save_secrets({"VOICE_TTS_PROVIDER": "piper"})
    return get_voice_settings()


def _clean_for_speech(text: str) -> str:
    s = re.sub(r"```[\s\S]*?```", " code snippet omitted. ", text)
    s = re.sub(r"`([^`]+)`", r"\1", s)
    s = re.sub(r"https?://\S+", " link ", s)
    s = re.sub(r"\[([^\]]+)\]\([^\)]+\)", r"\1", s)
    s = re.sub(r"[*_#>~|]+", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s[:2000]


def _load_piper_voice(onnx_path: Path) -> Any:
    key = str(onnx_path)
    with _PIPER_CACHE_LOCK:
        cached = _PIPER_VOICE_CACHE.get(key)
        if cached is not None:
            return cached
        from piper import PiperVoice

        voice = PiperVoice.load(key)
        _PIPER_VOICE_CACHE[key] = voice
        return voice


def _evict_piper_cache(onnx_path: Path) -> None:
    key = str(onnx_path)
    with _PIPER_CACHE_LOCK:
        _PIPER_VOICE_CACHE.pop(key, None)


def _synthesize_piper_embedded_sync(text: str, voice_id: str) -> bytes:
    onnx_path, _ = _piper_model_paths(voice_id)
    if not _is_voice_model_installed(voice_id):
        raise VoiceTTSError(502, "Local Piper voice model is not downloaded yet.")
    clean = _clean_for_speech(text) or "Ready."
    try:
        voice = _load_piper_voice(onnx_path)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            if hasattr(voice, "synthesize_wav"):
                voice.synthesize_wav(clean, wf, set_wav_format=True)
            else:
                voice.synthesize(clean, wf)
        return buf.getvalue()
    except VoiceTTSError:
        raise
    except Exception as exc:
        raise VoiceTTSError(502, f"Embedded Piper TTS failed: {exc}") from exc


async def _download_to_temp(
    client: httpx.AsyncClient,
    url: str,
    tmp_path: Path,
    *,
    progress_voice: str = "",
    fallback_total: int = 0,
    track_progress: bool = False,
) -> int:
    total = 0
    async with client.stream("GET", url) as resp:
        if resp.status_code >= 400:
            raise VoiceTTSError(502, f"Failed to download Piper asset (HTTP {resp.status_code}).")
        header_len = resp.headers.get("content-length")
        expected = int(header_len) if header_len and header_len.isdigit() and int(header_len) > 0 else fallback_total
        if track_progress:
            _PIPER_PULL_PROGRESS.update({
                "active": True,
                "voice": progress_voice,
                "downloaded_bytes": 0,
                "total_bytes": expected,
                "percent": 0,
                "status": "downloading",
            })
        with tmp_path.open("wb") as fh:
            async for chunk in resp.aiter_bytes(chunk_size=131072):
                if chunk:
                    fh.write(chunk)
                    total += len(chunk)
                    if track_progress:
                        pct = min(99, int((total * 100) / expected)) if expected > 0 else 0
                        _PIPER_PULL_PROGRESS.update({
                            "downloaded_bytes": total,
                            "total_bytes": expected,
                            "percent": pct,
                        })
    return total


async def pull_piper_voice(voice_id: str = DEFAULT_PIPER_VOICE) -> dict[str, Any]:
    vid = (voice_id or DEFAULT_PIPER_VOICE).strip()
    meta = PIPER_VOICES.get(vid)
    if meta is None:
        raise VoiceTTSError(400, f"Unknown Piper voice: {vid}")
    if importlib.util.find_spec("piper") is None:
        raise VoiceTTSError(501, "Embedded Piper runtime is not installed in this Python environment.")

    models_dir = get_piper_models_dir()
    models_dir.mkdir(parents=True, exist_ok=True)
    onnx_path, cfg_path = _piper_model_paths(vid, models_dir)
    onnx_tmp = models_dir / f".{vid}.onnx.tmp"
    cfg_tmp = models_dir / f".{vid}.onnx.json.tmp"

    est_bytes = int(meta.get("size_mb", 63)) * 1024 * 1024
    async with _get_pull_lock():
        _PIPER_PULL_PROGRESS.update({
            "active": True,
            "voice": vid,
            "downloaded_bytes": 0,
            "total_bytes": est_bytes,
            "percent": 0,
            "status": "starting",
        })
        try:
            timeout = httpx.Timeout(connect=15.0, read=180.0, write=30.0, pool=15.0)
            async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
                await _download_to_temp(client, meta["config_url"], cfg_tmp)
                try:
                    json.loads(cfg_tmp.read_text(encoding="utf-8"))
                except Exception as exc:
                    raise VoiceTTSError(502, f"Downloaded Piper voice config was invalid JSON: {exc}") from exc
                onnx_bytes = await _download_to_temp(
                    client,
                    meta["onnx_url"],
                    onnx_tmp,
                    progress_voice=vid,
                    fallback_total=est_bytes,
                    track_progress=True,
                )
                if onnx_bytes <= 0:
                    raise VoiceTTSError(502, "Downloaded Piper voice model was empty.")
            os.replace(cfg_tmp, cfg_path)
            os.replace(onnx_tmp, onnx_path)
            _PIPER_PULL_PROGRESS.update({
                "active": False,
                "voice": vid,
                "downloaded_bytes": onnx_bytes,
                "total_bytes": onnx_bytes,
                "percent": 100,
                "status": "complete",
            })
        except httpx.HTTPError as exc:
            _PIPER_PULL_PROGRESS.update({"active": False, "status": "error"})
            raise VoiceTTSError(502, f"Piper download failed: {exc}") from exc
        except Exception:
            _PIPER_PULL_PROGRESS.update({"active": False, "status": "error"})
            raise
        finally:
            if _PIPER_PULL_PROGRESS.get("active"):
                _PIPER_PULL_PROGRESS["active"] = False
            for p in (onnx_tmp, cfg_tmp):
                if p.exists():
                    try:
                        p.unlink()
                    except OSError:
                        pass

    _evict_piper_cache(onnx_path)
    raw = _resolve_raw_settings()
    updates = {"PIPER_VOICE_MODEL": vid}
    if not raw["api_key"]:
        updates["VOICE_TTS_PROVIDER"] = "piper"
    auth_manager.save_secrets(updates)
    return {
        "ok": True,
        "voice": vid,
        "bytes": onnx_path.stat().st_size,
        **get_voice_settings(),
    }


async def _synthesize_piper(text: str, *, voice_url: str) -> tuple[bytes, str]:
    http_err: VoiceTTSError | None = None
    timeout = httpx.Timeout(connect=1.5, read=30.0, write=10.0, pool=5.0)
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            res = await client.post(f"{voice_url.rstrip("/")}/speak", json={"text": text})
        if res.status_code < 400:
            return res.content, "audio/wav"
        http_err = VoiceTTSError(res.status_code, res.text or "Local Piper TTS failed")
    except httpx.HTTPError as exc:
        http_err = VoiceTTSError(502, f"Local Piper TTS unreachable: {exc}")

    if is_embedded_piper_ready():
        voice_id = _resolve_raw_settings()["piper_voice"]
        wav_bytes = await asyncio.to_thread(_synthesize_piper_embedded_sync, text, voice_id)
        return wav_bytes, "audio/wav"

    raise VoiceTTSError(
        http_err.status if http_err else 502,
        "Local Piper TTS is not configured yet. Click Pull Piper Voice in System -> Integrations or configure ElevenLabs.",
    )


async def _synthesize_elevenlabs(text: str, *, api_key: str, voice_id: str, model_id: str) -> tuple[bytes, str]:
    if not VOICE_ID_RE.match(voice_id) or not MODEL_ID_RE.match(model_id):
        raise VoiceTTSError(400, "Invalid ElevenLabs voice or model configuration.")
    url = f"https://api.elevenlabs.io/v1/text-to-speech/{voice_id}"
    headers = {
        "xi-api-key": api_key,
        "Accept": "audio/mpeg",
        "Content-Type": "application/json",
    }
    payload = {
        "text": text,
        "model_id": model_id,
        "voice_settings": {
            "stability": 0.5,
            "similarity_boost": 0.75,
        },
    }
    try:
        async with httpx.AsyncClient(timeout=25.0) as client:
            res = await client.post(url, headers=headers, json=payload)
    except httpx.HTTPError as exc:
        raise VoiceTTSError(502, f"ElevenLabs request failed: {exc}") from exc
    if res.status_code >= 400:
        raise VoiceTTSError(502 if res.status_code >= 500 else res.status_code, f"ElevenLabs TTS error ({res.status_code})")
    return res.content, "audio/mpeg"


async def synthesize_speech(
    text: str,
    *,
    voice_url: str,
    provider_override: str | None = None,
    allow_fallback: bool = True,
) -> tuple[bytes, str]:
    clean_text = (text or "").strip()
    if not clean_text:
        raise VoiceTTSError(400, "Text cannot be empty.")

    raw = _resolve_raw_settings()
    if provider_override is not None:
        target = provider_override.strip().lower()
        if target not in VALID_PROVIDERS:
            raise VoiceTTSError(400, "Unsupported TTS provider.")
    else:
        target = raw["provider"]

    if target == "elevenlabs":
        if not raw["api_key"]:
            if allow_fallback and provider_override is None:
                return await _synthesize_piper(clean_text, voice_url=voice_url)
            raise VoiceTTSError(400, "ElevenLabs API key is not configured.")
        try:
            return await _synthesize_elevenlabs(
                clean_text,
                api_key=raw["api_key"],
                voice_id=raw["voice_id"],
                model_id=raw["model_id"],
            )
        except VoiceTTSError:
            if allow_fallback and provider_override is None:
                return await _synthesize_piper(clean_text, voice_url=voice_url)
            raise

    return await _synthesize_piper(clean_text, voice_url=voice_url)
