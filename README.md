https://github.com/user-attachments/assets/cc5cbfea-5293-490b-a3b3-49acca727728

# Hivemind Zero

**A 2027 spatial face, visual floor-plan builder, and local AI brain built on top of Home Assistant — or running standalone in Docker on Windows, macOS, Linux, a VM, mini-PC, or spare laptop.**

> **Security Notice (Important):** Hivemind Zero is designed strictly for your trusted local home network (LAN) or encrypted Tailscale / WireGuard VPN. It provides direct hardware control with origin checks, not multi-user internet authentication — **never expose port `8000` directly to the public internet** without a reverse proxy & authentication layer.

## Customizable Foundation · Built With AI

Hivemind Zero is a **working smart-home OS template & foundation** built by an IT generalist directing AI coding agents over SSH (`If -> Then -> Verify`). Connect **ChatGPT Codex, Antigravity, or Claude Code** straight to your server or workspace and tailor rooms, dashboards, or integrations as you see fit.

> **Scope & Maintenance:** Shared as a clean MIT-licensed starting point. Updates are pushed on a best-effort basis whenever I improve my own homelab — there is **no SLA or mandatory upgrade treadmill**.

## System Requirements (Local LLM Optional!)

| Mode | Hardware Needed | AI Engine |
| --- | --- | --- |
| **Light / Cloud-API Mode *(Easiest)*** | Any Docker host — **Windows/macOS PC, Linux VM, mini-PC, spare laptop, or Pi 4/5** (`2 GB RAM`, `2 GB disk`, **no GPU**) | Connect your **ChatGPT/Codex, Gemini, Antigravity, or Claude** subscription or API key — **zero local LLM download required** |
| **100% Offline Local Mode** | Linux / VM / mini-PC / spare laptop with `8–16 GB RAM` (4 GB+ VRAM GPU optional) | Opt-in local **Ollama** (`--profile local-ai`, ~3.5 GB download) + offline CPU **Piper TTS** |

**How 2-Tier AI Chat (`Ask`) Works:** Every chat message sees your live rooms, lights, climate, sensors, local SQLite memories, and connected member accounts (Google Calendar, Spotify, Steam) — answering fast via local Ollama or automatically using your **OpenAI, Gemini, or Anthropic API key** (configured directly in **System → Integrations**, zero local LLM required).

## Choose Your Install Path

### Option 1: Home Assistant OS (HAOS) Add-on *(Easiest — Zero YAML)*
Already running Home Assistant OS? Hivemind snaps right on top of your existing entities and auto-discovers Home Assistant via `SUPERVISOR_TOKEN`:
1. In Home Assistant open **Settings → Add-ons → Add-on Store → ⋮ → Repositories**.
2. Add your forked/cloned repository URL (containing [`repository.yaml`](repository.yaml)).
3. Install **Hivemind Zero**, click **Start**, and open the Web UI on port `8000` to launch the 4-step **Home Setup Wizard**.

### Option 2: Any Docker Host — Windows, macOS, Linux, VM, or Spare Laptop (`docker compose up -d`)
No `.env` setup or 3.5 GB Ollama pull required — default `docker compose up -d` starts Hivemind cleanly by itself in under a minute:

```bash
git clone https://github.com/Tienssz/hivemind-zero.git
cd hivemind-zero
docker compose up -d
```

Open `http://localhost:8000` — the **Home Setup Wizard** launches automatically on first boot.

Pre-built multi-arch container images (`linux/amd64`, `linux/arm64`) are also published to `ghcr.io/tienssz/hivemind-zero:latest` via GitHub Actions:
```bash
docker run -d --name hivemind -p 8000:8000 -v hivemind_data:/data ghcr.io/tienssz/hivemind-zero:latest
```

**Optional Docker Compose Profiles** *(only pull what you want)*:
- **Light / Hivemind only *(default)*:** `docker compose up -d`
- **Add Local Ollama (~3.5 GB):** `docker compose --profile local-ai up -d` *(auto-discovered at `http://ollama:11434`; click **Pull `qwen2.5:3b`** under **System → Integrations → Local Ollama AI**)*
- **Add Home Assistant + Matter *(Linux host network)*:** `docker compose --profile smarthome up -d`
- **Everything together:** `docker compose --profile full up -d`

## Getting Started & AI Development Manual

Open **[`docs/getting-started.html`](docs/getting-started.html)** in any browser for the full offline visual manual covering:
1. Choosing your host (Windows/macOS Docker Desktop, Linux VM, mini-PC, or turning a spare laptop into a 24/7 Ubuntu server)
2. Setting up passwordless SSH (`ssh-keygen`, `ssh-copy-id`, `~/.ssh/config`)
3. Installing Hivemind Zero (HAOS Add-on or `docker compose up -d`) & running the 4-Step Setup Wizard
4. **How to Develop With AI**: connecting Antigravity, Claude Code, Codex, or Cursor over SSH using a lean `AGENTS.md` / `SOUL.md` brain and copy-paste prompts

![Hivemind Zero Spatial Blueprint](docs/screenshots/02-spatial-home.png)
![Hivemind Zero Integrations and Voice Engine](docs/screenshots/04-integrations-voice.png)

## What Is Inside

- **`docs/`** — Interactive offline HTML manual ([`docs/getting-started.html`](docs/getting-started.html)) + blank-slate UI screenshots
- **`hivemind/`** — FastAPI backend + React/TypeScript/Tailwind spatial UI (doubles cleanly as both the HAOS Add-on context and Docker Compose service):
  - **Living Spatial Blueprint & Visual Floor-Plan Builder** (1–5 floors, starter presets, Hue halos, Matter climate badges, UniFi Wi-Fi pins)
  - **4-Step Home Setup Wizard** (Home Identity, Household Members, Floor Plan, Bridges)
  - **7-Trigger Local Automations Engine** (Schedule, Sun, Motion, Sensor, Arrival, Departure, One-Tap)
  - **Two-Tier Household Privacy** (shared home infrastructure + per-member **Shared / Private** personal feeds)
  - **Sovereign Memory Vault & Local AI** (SQLite + hybrid embeddings + Ollama + MCP)
  - **Voice Engine (Piper or ElevenLabs)** (offline zero-cost CPU Piper TTS by default, or optional ElevenLabs Studio TTS)
  - **Production Ops & Self-Check** (atomic SQLite `.backup` + `PRAGMA quick_check`, incident ring buffer)
- **`android/`** — Native Kotlin WebView companion app with LAN/Tailscale automatic failover, home-screen status widget, and SHA-256 self-updating APK flow. *(iPhone / iOS works natively via Safari's "Add to Home Screen" mobile web app.)*

## License

MIT — see [LICENSE](LICENSE). Built to be forked, extended, and customized for your own home.
