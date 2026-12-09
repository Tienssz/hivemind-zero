# Hivemind Design System — Obsidian Architectural

> **As clear as Tesla. As sleek as Apple. As responsive as native hardware.**
> **Guiding principle:** Simplicity on the surface, sophistication underneath.

## 1. Visual Philosophy & Anti-Patterns
Hivemind is a flagship smart-home, AI, and media operating system designed for daily life on desktop, phone, and wall tablet.
- **No decorative AI-slop:** No glowing neon frames, no rainbow gradients, no glassmorphism soup, no redundant borders inside borders.
- **Restrained Luminance Hierarchy:** Depth comes from four calm dark matte surface steps rather than heavy drop shadows or colored outlines:
  - Canvas (`--bg-canvas`): `#090A0D`
  - Primary Surface (`--bg-surface`): `#101217`
  - Elevated Interactive (`--bg-elevated`): `#161921`
  - Active / Pressed (`--bg-active`): `#1E222D`
  - Hairline Divider (`--border-hairline`): `rgba(255, 255, 255, 0.07)`
- **Color Reserved for Physical Truth:**
  - Bone White (`#F4F6F9`) primary text, Muted Slate (`#9097A6`) secondary, Ash (`#5B6272`) tertiary.
  - Warm Tungsten (`#F5A623`) or live room RGB/Kelvin exclusively for active lighting.
  - Crisp Mint (`#30D158`) exclusively for healthy online indicators.
  - Signal Coral (`#FF453A`) exclusively for active motion/errors/destructive actions.
  - Sky Focus (`#38BDF8`) reserved sparingly for primary interactive focus & selections.

## 2. Typography & Iconography
- **Typeface:** `Inter`, `-apple-system`, `SF Pro Display`, sans-serif.
- **Numeric Discipline:** All telemetry (watts, temperatures, percentages, latencies, dBm, RAM) uses `font-variant-numeric: tabular-nums` so numbers never jitter horizontally on refresh.
- **Iconography:** Strictly `lucide-react` 1.5px stroke monochrome icons. Zero OS emojis in UI chrome, buttons, tabs, or headers.
- **Brand Mark:** Your geometric monochrome 3-blade `*Mind` Triad emblem (`/srv/hivemind/brand/triad-mark-mono-light.svg`), used cleanly in the navigation rail and StandBy mode.

## 3. Information Architecture & Progressive Disclosure
Four top-level destinations + Global `⌘K` Command Palette + Ambient StandBy:
1. **Home (Spatial Command):** Calm Glance header -> CAD-minimalist 3-floor + garden `SpatialBlueprint` -> Compact Apple Home-style Room Tiles -> Editorial Tonight strip (`CineMind` + `Cameras & Network`). Advanced lighting controls (Kelvin, RGB swatches, Scenes, individual stairways) live inside a slide-over/bottom **Room Inspector Sheet**.
2. **Ask (AI Workspace):** Distraction-free reading column, collapsible conversation drawer, unified floating composer (text, voice, photo, speaker selector), inline **Action Confirmation Cards** (`before -> after`).
3. **Memory (Knowledge & Identity):** Segmented into `Memories` (7 canonical categories + slide-over `+ Remember` & `Import` sheets), `Knowledge Graph` (entity-grouped facts), and `Identity & Skills` (`SOUL.md` editor + Skills reader + Sleep Cycle).
4. **System (Observability & Network):** Segmented into `Health` (power/GPU/services/docker/heartbeat), `Network` (UniFi radio workbench, AP LEDs, signal stamper, clients, wired LAN), `Integrations` (OAuth/API bridges), and `Preferences`.

## 4. Motion & Responsiveness Standards
- Fast ease-out curve: `cubic-bezier(0.16, 1, 0.3, 1)` (`160ms` micro-interactions, `240ms` drawers/sheets). Zero idle 60fps canvas animation loops.
- **Perceived Performance (SWR):** Hydrate immediately from `localStorage`, pause background polling when `document.hidden`, protect active sliders/drags with `1600ms` optimistic cooldowns (`hueBusyUntil`) + transform-only SVG dragging (`0` DOM teardown mid-drag).
- **Native Device Ergonomics:** Slim `216px` sidebar rail on desktop (`lg+`); mobile (`<768px`) defaults spatial blueprint to single-floor (`Ground`) and uses bottom tab bar + `44px+` touch targets + `viewport-fit=cover` safe-area padding.
