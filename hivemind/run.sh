#!/usr/bin/env bash
set -euo pipefail

export HIVEMIND_BLANK_SLATE="${HIVEMIND_BLANK_SLATE:-1}"
export DIRECTOR_DB_PATH="${DIRECTOR_DB_PATH:-/data/director.db}"

if [ -f /data/options.json ]; then
  eval "$(python3 -c '
import json, shlex
opts = json.load(open("/data/options.json"))
mapping = {
    "tz": "TZ",
    "ollama_url": "OLLAMA_URL",
    "unifi_host": "UNIFI_HOST",
    "unifi_api_key": "UNIFI_API_KEY",
}
for k, env_k in mapping.items():
    v = str(opts.get(k) or "").strip()
    if v:
        print(f"export {env_k}={shlex.quote(v)}")
')"
fi

exec uvicorn director:app --host 0.0.0.0 --port 8000
