import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  Lightbulb,
  Palette,
  Power,
  Save,
  Shuffle,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  Wand2,
} from 'lucide-react';
import type { CSSProperties } from 'react';
import {
  BULB_SWATCHES,
  KELVIN_CHIPS,
  canColor,
  canDim,
  canWhite,
  catalog,
  fileLimit,
  fromPreset,
  gradient,
  kelvinToPreviewHex,
  maxName,
  maxWhite,
  minWhite,
  portable,
  readPortable,
  rotatePalette,
  scaleRoomBrightness,
  settingPreviewColor,
  toHex,
  toHs,
} from './model';
import type { Recipe, Setting, Studio } from './model';
import { groups } from './model';
import { apiFetch, apiJson } from '../../lib/api';

const quiet = 'text-xs leading-relaxed text-[#9097A6]';
const button =
  'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-white/[0.09] bg-[#161921] px-3 text-xs font-medium text-[#F4F6F9] hover:bg-[#1E222D] disabled:opacity-45 transition-colors cursor-pointer';
const primary =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#F4F6F9] px-4 text-sm font-semibold text-[#090A0D] hover:bg-white disabled:opacity-45 transition-colors cursor-pointer';
function avgBrightness(lights: Setting[]): number {
  const active = lights.filter(l => l.on);
  if (!active.length) return 0;
  const total = active.reduce((sum, l) => sum + (l.brightness ?? 100), 0);
  return Math.round(total / active.length);
}

function sameRecipe(a: Recipe, b: Recipe): boolean {
  return JSON.stringify({ name: a.name.trim(), room_id: a.room_id, lights: a.lights })
    === JSON.stringify({ name: b.name.trim(), room_id: b.room_id, lights: b.lights });
}

export default function SceneStudio({
  roomId,
  roomName,
  onClose,
  onApplied,
}: {
  roomId: string;
  roomName: string;
  onClose: () => void;
  onApplied?: () => void;
}) {
  const [inventory, setInventory] = useState<Studio | null>(null);
  const [loadError, setLoadError] = useState('');
  const [group, setGroup] = useState<string>('All');
  const [draft, setDraft] = useState<Recipe | null>(null);
  const [saved, setSaved] = useState<Recipe | null>(null);
  const [selectedBulbId, setSelectedBulbId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const mounted = useRef(true);
  const working = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const headingId = useId();

  const room = inventory?.rooms.find(r => r.id === roomId);
  const recipes = (inventory?.recipes ?? []).filter(r => r.room_id === roomId);
  const visible = group === 'All' ? catalog : catalog.filter(p => p.group === group);
  const allOnline = Boolean(room && room.lights.length > 0 && room.lights.every(l => l.available));
  const matchesRoom = Boolean(room && draft && draft.lights.length === room.lights.length);
  const dirty = Boolean(draft && (!saved || !sameRecipe(draft, saved)));

  async function refresh() {
    setLoadError('');
    try {
      const next = await apiFetch<Studio>('/api/scene-studio', { cache: 'no-store' });
      if (!mounted.current) return;
      setInventory(next);
      const nextRoom = next.rooms.find(r => r.id === roomId);
      if (nextRoom) {
        if (!draft) {
          const initial = next.recipes.find(r => r.room_id === roomId) ?? fromPreset(catalog[0], nextRoom);
          setDraft(initial);
          setSaved(next.recipes.find(r => r.id === initial.id) ?? null);
          setSelectedBulbId(nextRoom.lights[0]?.id ?? '');
        } else if (!selectedBulbId && nextRoom.lights[0]) {
          setSelectedBulbId(nextRoom.lights[0].id);
        }
      }
    } catch {
      if (mounted.current) setLoadError('Could not load lighting inventory for this room.');
    }
  }

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  const stageGradient = useMemo(() => {
    if (!draft) return 'radial-gradient(circle at 50% 45%, rgba(245,166,35,0.20), rgba(9,10,13,0.95) 75%)';
    const onLights = draft.lights.filter(l => l.on);
    if (!onLights.length) return 'radial-gradient(circle at 50% 50%, rgba(255,255,255,0.04), #090A0D 75%)';
    const spots = onLights.slice(0, 4).map((l, idx) => {
      const x = onLights.length === 1 ? 50 : Math.round(18 + (idx / (Math.min(onLights.length, 4) - 1)) * 64);
      const hex = settingPreviewColor(l);
      return `radial-gradient(circle at ${x}% 48%, ${hex}48 0%, transparent 58%)`;
    });
    return [...spots, 'linear-gradient(180deg, rgba(16,18,23,0.92), #090A0D)'].join(', ');
  }, [draft]);

  function openRecipe(next: Recipe, baseline: Recipe | null, message = '') {
    setDraft(next);
    setSaved(baseline);
    setDeleting(false);
    setNotice(message);
    if (room && (!selectedBulbId || !next.lights.some(l => l.id === selectedBulbId))) {
      setSelectedBulbId(room.lights[0]?.id ?? '');
    }
  }

  function editSetting(lightId: string, fn: (current: Setting) => Setting) {
    if (!draft) return;
    setDraft({
      ...draft,
      lights: draft.lights.map(s => (s.id === lightId ? fn(s) : s)),
    });
  }

  async function saveOnly(): Promise<(Recipe & { id: string }) | null> {
    if (!draft || !matchesRoom || !draft.name.trim()) return null;
    const body = {
      name: draft.name.trim(),
      room_id: draft.room_id,
      lights: draft.lights,
      ...(draft.id ? { id: draft.id, revision: draft.revision } : {}),
    };
    const next = await apiJson<Recipe & { id: string }>('/api/scene-studio', 'POST', body);
    if (!mounted.current) return null;
    setInventory(inv =>
      inv
        ? { ...inv, recipes: [...inv.recipes.filter(r => r.id !== next.id), next] }
        : inv,
    );
    openRecipe(next, next, 'Scene saved locally.');
    return next;
  }

  async function mutate(kind: 'save' | 'apply' | 'saveAndApply' | 'delete') {
    if (working.current || !draft) return;
    working.current = true;
    setBusy(true);
    setDeleting(false);
    setNotice('');
    try {
      if (kind === 'save') {
        await saveOnly();
      } else if (kind === 'delete' && draft.id && draft.revision) {
        await apiJson('/api/scene-studio/' + encodeURIComponent(draft.id), 'DELETE', { revision: draft.revision });
        if (!mounted.current) return;
        setInventory(inv => (inv ? { ...inv, recipes: inv.recipes.filter(r => r.id !== draft.id) } : inv));
        if (room) openRecipe(fromPreset(catalog[0], room), null, 'Recipe removed.');
      } else if (kind === 'apply' && draft.id && draft.revision) {
        const res = await apiJson<{ applied: number }>(
          '/api/scene-studio/' + encodeURIComponent(draft.id) + '/apply',
          'POST',
          { revision: draft.revision },
        );
        if (!mounted.current) return;
        setNotice(`Applied “${draft.name}” across ${res.applied} light${res.applied === 1 ? '' : 's'} in ${roomName}.`);
        onApplied?.();
      } else if (kind === 'saveAndApply') {
        let target = (!dirty && draft.id && draft.revision) ? (draft as Recipe & { id: string }) : await saveOnly();
        if (target?.id && target.revision && mounted.current) {
          const res = await apiJson<{ applied: number }>(
            '/api/scene-studio/' + encodeURIComponent(target.id) + '/apply',
            'POST',
            { revision: target.revision },
          );
          if (!mounted.current) return;
          setNotice(`Saved & applied “${target.name}” across ${res.applied} light${res.applied === 1 ? '' : 's'}.`);
          onApplied?.();
        }
      }
    } catch (err) {
      if (mounted.current) setNotice(err instanceof Error ? err.message : 'Request could not be completed.');
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function exportFile() {
    if (!draft || !matchesRoom || !draft.name.trim()) return;
    const blob = new Blob([portable(draft)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${draft.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'scene'}.hivemind-scene.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice('Exported portable scene JSON.');
  }

  async function importFile(file: File) {
    if (!room) return;
    if (file.size > fileLimit) {
      setNotice('Choose a scene JSON file under 8 KB.');
      return;
    }
    try {
      const imported = readPortable(await file.text(), room);
      openRecipe(imported, null, `Loaded “${imported.name}”. Save or apply when ready.`);
      setImportOpen(false);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Could not read this scene file.');
    }
  }

  if (loadError) {
    return (
      <div className="space-y-3 rounded-2xl border border-white/[0.08] bg-[#161921] p-4">
        <p role="alert" className="text-sm text-rose-200">{loadError}</p>
        <div className="flex gap-2">
          <button type="button" className={button} onClick={() => void refresh()}>Retry</button>
          <button type="button" className={button} onClick={onClose}>Back</button>
        </div>
      </div>
    );
  }

  if (!inventory) {
    return (
      <div className="rounded-2xl border border-white/[0.08] bg-[#161921] p-5 text-sm text-[#9097A6]">
        Loading {roomName} lighting canvas…
      </div>
    );
  }

  if (!room) {
    return (
      <div className="space-y-3 rounded-2xl border border-white/[0.08] bg-[#161921] p-4">
        <p className={quiet}>
          Scene Studio needs a Hue room with individual bulbs exposed in Home Assistant. Use Browse Scenes or room controls for {roomName}.
        </p>
        <button type="button" className={button} onClick={onClose}>Back</button>
      </div>
    );
  }

  const activeSetting = draft?.lights.find(s => s.id === selectedBulbId) ?? draft?.lights[0];
  const activeLight = room.lights.find(l => l.id === activeSetting?.id) ?? room.lights[0];
  const masterBri = draft ? avgBrightness(draft.lights) : 50;
  const applyBlocked = !inventory.apply_enabled || !allOnline || busy;

  return (
    <section aria-labelledby={headingId} className="space-y-5">
      {/* Studio Heading */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 id={headingId} className="flex items-center gap-1.5 text-sm font-semibold text-[#F4F6F9]">
            <Wand2 size={15} className="text-amber-300" aria-hidden="true" />
            Scene Designer · {room.name}
          </h3>
          <p className={quiet}>{room.lights.length} individual lights · live preview on screen until applied</p>
        </div>
        <button
          type="button"
          className={button}
          onClick={() => setImportOpen(v => !v)}
        >
          <Upload size={13} aria-hidden="true" />
          Import / Export
        </button>
      </div>

      {importOpen && draft && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-[#090A0D] p-3">
          <div className="flex flex-wrap gap-2">
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={e => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void importFile(f);
              }}
            />
            <button type="button" className={button} disabled={busy} onClick={() => fileRef.current?.click()}>
              <Upload size={13} aria-hidden="true" /> Load JSON file
            </button>
            <button
              type="button"
              className={button}
              disabled={!matchesRoom || !draft.name.trim() || busy}
              onClick={exportFile}
            >
              <Download size={13} aria-hidden="true" /> Export JSON
            </button>
          </div>
          <span className="text-[11px] text-[#9097A6]">Portable · zero device IDs</span>
        </div>
      )}

      {notice && (
        <p role="status" className="rounded-xl border border-emerald-400/25 bg-emerald-400/[0.07] px-3.5 py-2.5 text-xs text-emerald-200">
          {notice}
        </p>
      )}

      {/* Ambient Live Room Glow Canvas */}
      {draft && (
        <div
          className="relative overflow-hidden rounded-2xl border border-white/[0.10] p-4 transition-all"
          style={{ background: stageGradient }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <input
                aria-label="Scene name"
                maxLength={maxName}
                disabled={busy}
                value={draft.name}
                onChange={e => setDraft({ ...draft, name: e.target.value })}
                className="w-full bg-transparent text-base font-semibold text-[#F4F6F9] placeholder-white/40 focus:outline-none"
                placeholder="Untitled room scene…"
              />
              <span className="text-[11px] text-white/65 tabular-nums">
                {draft.lights.filter(l => l.on).length}/{draft.lights.length} bulbs lit · {masterBri}% avg brightness
              </span>
            </div>

            <button
              type="button"
              disabled={busy}
              onClick={() => setDraft(rotatePalette(draft, room))}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-white/15 bg-black/45 px-3 text-xs font-medium text-[#F4F6F9] backdrop-blur-sm hover:bg-black/65 cursor-pointer"
              title="Cycle palette colors across bulbs"
            >
              <Shuffle size={12} aria-hidden="true" />
              Shuffle bulbs
            </button>
          </div>

          {/* Clickable Light Orbs */}
          <div className="mt-4 flex flex-wrap gap-2">
            {room.lights.map(l => {
              const s = draft.lights.find(x => x.id === l.id) ?? { id: l.id, on: false };
              const hex = settingPreviewColor(s);
              const selected = activeLight?.id === l.id;
              return (
                <button
                  key={l.id}
                  type="button"
                  onClick={() => setSelectedBulbId(l.id)}
                  className={'flex items-center gap-2 rounded-full border px-2.5 py-1.5 text-left text-xs transition-all cursor-pointer '
                    + (selected
                      ? 'border-white/60 bg-black/65 text-white shadow-lg'
                      : 'border-white/12 bg-black/40 text-white/80 hover:border-white/30')}
                >
                  <span
                    className="size-3.5 shrink-0 rounded-full border border-white/25"
                    style={{
                      backgroundColor: s.on ? hex : '#1E222D',
                      boxShadow: s.on ? `0 0 10px ${hex}` : undefined,
                    }}
                    aria-hidden="true"
                  />
                  <span className="max-w-[9.5rem] truncate font-medium">{l.name}</span>
                  <span className="tabular-nums text-[10px] text-white/60">
                    {s.on ? `${s.brightness ?? 100}%` : 'Off'}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Master Room Brightness */}
          <div className="mt-4 space-y-1.5 border-t border-white/10 pt-3">
            <div className="flex items-center justify-between text-[11px] font-medium text-white/80">
              <span className="inline-flex items-center gap-1.5">
                <Sun size={12} aria-hidden="true" /> Master scene brightness
              </span>
              <span className="tabular-nums">{masterBri}%</span>
            </div>
            <input
              type="range"
              min={1}
              max={100}
              disabled={busy}
              aria-label="Master scene brightness"
              value={masterBri || 1}
              style={{ '--slider-fill': settingPreviewColor(draft.lights.find(x => x.on) ?? { id: '', on: true }) } as CSSProperties}
              onChange={e => setDraft(scaleRoomBrightness(draft, room, Number(e.target.value)))}
              className="hivemind-slider"
            />
          </div>
        </div>
      )}

      {/* Selected Bulb Fine Control */}
      {draft && activeSetting && activeLight && (
        <div className="space-y-3 rounded-2xl border border-white/[0.08] bg-[#161921] p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <span
                className="grid size-8 shrink-0 place-items-center rounded-xl border border-white/15"
                style={{ backgroundColor: activeSetting.on ? settingPreviewColor(activeSetting) + '28' : '#090A0D' }}
              >
                <Lightbulb size={15} style={{ color: activeSetting.on ? settingPreviewColor(activeSetting) : '#9097A6' }} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <strong className="block truncate text-sm text-[#F4F6F9]">{activeLight.name}</strong>
                <span className="block text-[11px] text-[#9097A6]">
                  {!activeLight.available ? 'Offline in HA · ' : ''}
                  {activeSetting.on ? `${activeSetting.brightness ?? 100}% brightness` : 'Off in scene'}
                </span>
              </div>
            </div>

            <button
              type="button"
              disabled={busy}
              onClick={() =>
                editSetting(activeLight.id, () =>
                  activeSetting.on
                    ? { id: activeLight.id, on: false }
                    : { id: activeLight.id, on: true, ...(canDim(activeLight) ? { brightness: 70 } : {}) },
                )
              }
              className={'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer '
                + (activeSetting.on ? 'bg-amber-400/20 text-amber-200' : 'border border-white/10 bg-[#090A0D] text-[#9097A6] hover:text-white')}
            >
              <Power size={12} aria-hidden="true" />
              {activeSetting.on ? 'Lit' : 'Off'}
            </button>
          </div>

          {activeSetting.on && (
            <div className="space-y-3 border-t border-white/[0.07] pt-3">
              {canDim(activeLight) && (
                <div className="space-y-1.5">
                  <div className="flex justify-between text-xs text-[#C2C7D0]">
                    <span>Bulb brightness</span>
                    <span className="tabular-nums font-medium">{activeSetting.brightness ?? 100}%</span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={100}
                    disabled={busy}
                    aria-label={`${activeLight.name} brightness`}
                    value={activeSetting.brightness ?? 100}
                    style={{ '--slider-fill': settingPreviewColor(activeSetting) } as CSSProperties}
                    onChange={e =>
                      editSetting(activeLight.id, old => ({ ...old, brightness: Number(e.target.value) }))
                    }
                    className="hivemind-slider"
                  />
                </div>
              )}

              {(canColor(activeLight) || canWhite(activeLight)) && (
                <div className="space-y-2.5">
                  <div className="grid grid-cols-3 gap-1 rounded-xl border border-white/[0.07] bg-[#090A0D] p-1">
                    {([
                      { mode: 'color', label: 'Color', show: canColor(activeLight) },
                      { mode: 'white', label: 'White (K)', show: canWhite(activeLight) },
                      { mode: 'unchanged', label: 'Unchanged', show: true },
                    ] as const)
                      .filter(t => t.show)
                      .map(tab => {
                        const current =
                          activeSetting.hue !== undefined
                            ? 'color'
                            : activeSetting.kelvin !== undefined
                              ? 'white'
                              : 'unchanged';
                        const active = current === tab.mode;
                        return (
                          <button
                            key={tab.mode}
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              editSetting(activeLight.id, ({ hue, saturation, kelvin, ...rest }) => ({
                                ...rest,
                                ...(tab.mode === 'white'
                                  ? { kelvin: Math.max(minWhite(activeLight), Math.min(2700, maxWhite(activeLight))) }
                                  : tab.mode === 'color'
                                    ? toHs('#F5A623')
                                    : {}),
                              }))
                            }
                            className={'rounded-lg py-1.5 text-xs font-medium transition-colors cursor-pointer '
                              + (active ? 'bg-[#1E222D] text-[#F4F6F9]' : 'text-[#9097A6] hover:text-[#F4F6F9]')}
                          >
                            {tab.label}
                          </button>
                        );
                      })}
                  </div>

                  {activeSetting.hue !== undefined && (
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      {BULB_SWATCHES.map(hex => (
                        <button
                          key={hex}
                          type="button"
                          disabled={busy}
                          aria-label={`Color ${hex}`}
                          onClick={() => editSetting(activeLight.id, old => ({ ...old, ...toHs(hex) }))}
                          style={{ backgroundColor: hex }}
                          className="size-7 rounded-full border border-[#090A0D] ring-1 ring-white/20 transition-transform hover:scale-110 cursor-pointer"
                        />
                      ))}
                      <label
                        title="Custom color picker"
                        className="relative size-7 cursor-pointer overflow-hidden rounded-full border border-white/30 hover:scale-110 transition-transform"
                      >
                        <input
                          type="color"
                          disabled={busy}
                          value={toHex(activeSetting.hue, activeSetting.saturation ?? 0)}
                          onChange={e => editSetting(activeLight.id, old => ({ ...old, ...toHs(e.target.value) }))}
                          className="absolute inset-0 -m-1 size-9 cursor-pointer opacity-0"
                        />
                        <span
                          className="block size-full"
                          style={{ background: 'conic-gradient(#FB7185,#F5A623,#34D399,#38BDF8,#A855F7,#FB7185)' }}
                        />
                      </label>
                    </div>
                  )}

                  {activeSetting.kelvin !== undefined && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-xs text-[#C2C7D0]">
                        <span>Color temperature</span>
                        <span className="tabular-nums font-medium">{activeSetting.kelvin} K</span>
                      </div>
                      <input
                        type="range"
                        min={minWhite(activeLight)}
                        max={maxWhite(activeLight)}
                        step={50}
                        disabled={busy}
                        aria-label={`${activeLight.name} white temperature`}
                        value={activeSetting.kelvin}
                        style={{ '--slider-fill': kelvinToPreviewHex(activeSetting.kelvin) } as CSSProperties}
                        onChange={e =>
                          editSetting(activeLight.id, old => ({ ...old, kelvin: Number(e.target.value) }))
                        }
                        className="hivemind-slider"
                      />
                      <div className="grid grid-cols-4 gap-1.5">
                        {KELVIN_CHIPS.map(k => {
                          const bounded = Math.max(minWhite(activeLight), Math.min(k.kelvin, maxWhite(activeLight)));
                          const close = Math.abs((activeSetting.kelvin ?? 0) - bounded) <= 150;
                          return (
                            <button
                              key={k.label}
                              type="button"
                              disabled={busy}
                              onClick={() => editSetting(activeLight.id, old => ({ ...old, kelvin: bounded }))}
                              className={'rounded-lg border py-1.5 text-[11px] font-medium transition-colors cursor-pointer '
                                + (close
                                  ? 'border-amber-400/50 bg-amber-400/15 text-amber-200'
                                  : 'border-white/[0.08] bg-[#090A0D] text-[#9097A6] hover:text-white')}
                            >
                              {k.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Save / Apply Footer */}
      {draft && (
        <div className="space-y-2 rounded-2xl border border-white/[0.08] bg-[#161921] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={button}
                disabled={busy || !dirty || !matchesRoom || !draft.name.trim()}
                onClick={() => void mutate('save')}
              >
                <Save size={13} aria-hidden="true" />
                Save
              </button>
              {draft.id && (
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={() => setDeleting(v => !v)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  {deleting ? 'Cancel' : 'Delete'}
                </button>
              )}
            </div>

            <button
              type="button"
              className={primary}
              disabled={!matchesRoom || !draft.name.trim() || applyBlocked}
              onClick={() => void mutate(dirty || !draft.id ? 'saveAndApply' : 'apply')}
            >
              <Sparkles size={15} aria-hidden="true" />
              {busy ? 'Applying…' : dirty || !draft.id ? `Save & Apply to ${room.name}` : `Apply to ${room.name}`}
            </button>
          </div>

          {deleting && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] pt-2.5">
              <span className="text-xs text-[#C2C7D0]">Remove “{draft.name}” from saved scenes?</span>
              <button
                type="button"
                className="rounded-lg bg-rose-500/20 px-3 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-500/30 cursor-pointer"
                onClick={() => void mutate('delete')}
              >
                Confirm delete
              </button>
            </div>
          )}

          {!allOnline && (
            <p className="text-[11px] text-amber-200/90">Some bulbs in {room.name} are unreachable (check physical wall switch) — you can still design and save.</p>
          )}
        </div>
      )}

      {/* Curated Visual Mood Presets */}
      <div className="space-y-3 border-t border-white/[0.08] pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#9097A6]">
            <Palette size={13} aria-hidden="true" /> Mood palettes
          </h4>
          <div className="flex flex-wrap gap-1">
            {groups.map(item => (
              <button
                key={item}
                type="button"
                onClick={() => setGroup(item)}
                className={'rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer '
                  + (group === item
                    ? 'bg-[#F4F6F9] text-[#090A0D]'
                    : 'border border-white/[0.08] bg-[#161921] text-[#9097A6] hover:text-white')}
              >
                {item}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          {visible.map(preset => {
            const selected = draft?.name === preset.name;
            return (
              <button
                key={preset.name}
                type="button"
                onClick={() => openRecipe(fromPreset(preset, room), null)}
                className={'group relative overflow-hidden rounded-xl border p-3 text-left transition-all cursor-pointer '
                  + (selected
                    ? 'border-white/50 bg-[#1B1F2A]'
                    : 'border-white/[0.08] bg-[#101217] hover:border-white/25')}
              >
                <div
                  className="mb-2 h-9 w-full rounded-lg opacity-85 transition-opacity group-hover:opacity-100"
                  style={{ background: gradient(preset.colors) }}
                />
                <div className="flex items-center justify-between gap-1">
                  <strong className="truncate text-xs font-semibold text-[#F4F6F9]">{preset.name}</strong>
                  <span className="shrink-0 tabular-nums text-[10px] text-[#9097A6]">{preset.brightness}%</span>
                </div>
                <p className="mt-0.5 truncate text-[11px] text-[#9097A6]">{preset.description}</p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Saved Recipes */}
      {recipes.length > 0 && (
        <div className="space-y-2 border-t border-white/[0.08] pt-4">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-[#9097A6]">
            Saved in {room.name}
          </h4>
          <div className="grid grid-cols-2 gap-2">
            {recipes.map(recipe => {
              const active = draft?.id === recipe.id;
              return (
                <button
                  key={recipe.id}
                  type="button"
                  onClick={() => openRecipe(recipe, recipe)}
                  className={'flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left text-xs transition-colors cursor-pointer '
                    + (active ? 'border-amber-400/50 bg-[#1B1F2A] text-white' : 'border-white/[0.08] bg-[#161921] text-[#C2C7D0] hover:border-white/25')}
                >
                  <span className="min-w-0 truncate font-medium">{recipe.name}</span>
                  <span className="flex shrink-0 items-center -space-x-1">
                    {recipe.lights.slice(0, 3).map((s, idx) => (
                      <span
                        key={idx}
                        className="size-3 rounded-full border border-[#090A0D]"
                        style={{ backgroundColor: settingPreviewColor(s) }}
                      />
                    ))}
                    {active && <Check size={12} className="ml-1.5 text-amber-300" aria-hidden="true" />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
