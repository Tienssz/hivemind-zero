"""Optional ElevenLabs Studio TTS + local Piper TTS router for Hivemind Director."""

from __future__ import annotations

import os
import re
from typing import Any

import httpx

import auth_manager

DEFAULT_ELEVENLABS_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb"
DEFAULT_ELEVENLABS_MODEL_ID = "eleven_flash_v2_5"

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


class VoiceTTSError(RuntimeError):
    """Client-safe TTS synthesis error."""

    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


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
    return {
        "provider": provider,
        "api_key": api_key,
        "voice_id": voice_id,
        "model_id": model_id,
    }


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
    }


def save_voice_settings(
    provider: str,
    api_key: str | None = None,
    voice_id: str | None = None,
    model_id: str | None = None,
) -> dict[str, Any]:
    prov = (provider or "piper").strip().lower()
    if prov not in VALID_PROVIDERS:
        raise ValueError("Provider must be 'piper' or 'elevenlabs'.")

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

    if api_key is not None and api_key.strip():
        updates["ELEVENLABS_API_KEY"] = api_key.strip()

    auth_manager.save_secrets(updates)
    return get_voice_settings()


def clear_elevenlabs() -> dict[str, Any]:
    auth_manager.delete_secret("ELEVENLABS_API_KEY")
    auth_manager.save_secrets({"VOICE_TTS_PROVIDER": "piper"})
    return get_voice_settings()


async def _synthesize_piper(text: str, *, voice_url: str) -> tuple[bytes, str]:
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            res = await client.post(f"{voice_url.rstrip('/')}/speak", json={"text": text})
    except httpx.HTTPError as exc:
        raise VoiceTTSError(502, f"Local Piper TTS unreachable: {exc}") from exc
    if res.status_code >= 400:
        raise VoiceTTSError(res.status_code, res.text or "Local Piper TTS failed")
    return res.content, "audio/wav"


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