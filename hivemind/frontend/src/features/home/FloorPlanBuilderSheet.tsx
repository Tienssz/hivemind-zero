import React, { useEffect, useState } from 'react';
import { Copy, Layers, Plus, Sparkles, Trash2 } from 'lucide-react';
import { Sheet } from '../../components/ui';
import { apiJson } from '../../lib/api';
import type {
  FloorDef,
  HomeArchitecture,
  HomeConfigResponse,
  HomePresetDefinition,
  HomePresetSummary,
  RoomRect,
} from '../../lib/types';

function clampNum(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function cloneArch(arch: HomeArchitecture): HomeArchitecture {
  return JSON.parse(JSON.stringify(arch)) as HomeArchitecture;
}

export const FloorPlanBuilderSheet: React.FC<{
  open: boolean;
  onClose: () => void;
  architecture: HomeArchitecture;
  presets: HomePresetSummary[];
  presetDefinitions?: Record<string, HomePresetDefinition>;
  onSaved: (cfg: HomeConfigResponse) => void;
  onOpenWizard?: () => void;
  showToast: (msg: string, tone?: 'ok' | 'warn' | 'bad' | 'info') => void;
}> = ({
  open,
  onClose,
  architecture,
  presets,
  presetDefinitions,
  onSaved,
  onOpenWizard,
  showToast,
}) => {
  const [draft, setDraft] = useState<HomeArchitecture>(() => cloneArch(architecture));
  const [floorIdx, setFloorIdx] = useState(0);
  const [roomIdx, setRoomIdx] = useState(0);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft(cloneArch(architecture));
      setFloorIdx(0);
      setRoomIdx(0);
    }
  }, [open, architecture]);

  const activeFloor: FloorDef | undefined = draft.floors[floorIdx] ?? draft.floors[0];
  const rooms = activeFloor?.rooms ?? [];
  const activeRoom: RoomRect | undefined = rooms[roomIdx] ?? rooms[0];

  const updateFloor = (patch: Partial<FloorDef>) => {
    setDraft(prev => {
      const next = cloneArch(prev);
      if (!next.floors[floorIdx]) return prev;
      next.floors[floorIdx] = { ...next.floors[floorIdx], ...patch };
      next.preset_id = 'custom';
      return next;
    });
  };

  const updateRoom = (patch: Partial<RoomRect>) => {
    setDraft(prev => {
      const next = cloneArch(prev);
      const fl = next.floors[floorIdx];
      if (!fl || !fl.rooms[roomIdx]) return prev;
      const merged = { ...fl.rooms[roomIdx], ...patch };
      merged.x = Number(clampNum(merged.x, 0, 0.92).toFixed(2));
      merged.y = Number(clampNum(merged.y, 0, 0.92).toFixed(2));
      merged.w = Number(clampNum(merged.w, 0.08, Math.max(0.08, 1 - merged.x)).toFixed(2));
      merged.h = Number(clampNum(merged.h, 0.08, Math.max(0.08, 1 - merged.y)).toFixed(2));
      fl.rooms[roomIdx] = merged;
      next.preset_id = 'custom';
      return next;
    });
  };

  const addFloor = () => {
    if (draft.floors.length >= 5) {
      showToast('Maximum 5 floors supported', 'info');
      return;
    }
    const idx = draft.floors.length;
    const key = idx === 0 ? 'bg' : `${idx}e`;
    const uniqueKey = draft.floors.some(f => f.key === key) ? `fl_${idx + 1}` : key;
    const newFloor: FloorDef = {
      key: uniqueKey,
      title: `FLOOR ${idx} · 0${idx}`,
      short_label: `Floor ${idx}`,
      has_backyard: false,
      has_front_yard: false,
      rooms: [{ id: 'room_1', x: 0, y: 0, w: 1, h: 1, label: 'Main Area' }],
    };
    setDraft(prev => ({
      preset_id: 'custom',
      floors: [...prev.floors, newFloor],
    }));
    setFloorIdx(draft.floors.length);
    setRoomIdx(0);
  };

  const removeFloor = () => {
    if (draft.floors.length <= 1) return;
    setDraft(prev => {
      const nextFloors = prev.floors.filter((_, i) => i !== floorIdx);
      return { preset_id: 'custom', floors: nextFloors };
    });
    setFloorIdx(Math.max(0, floorIdx - 1));
    setRoomIdx(0);
  };

  const addRoom = () => {
    if (!activeFloor || activeFloor.rooms.length >= 20) {
      showToast('Maximum 20 rooms per floor', 'info');
      return;
    }
    const newRoom: RoomRect = {
      id: `room_${Date.now().toString().slice(-4)}`,
      x: 0.05,
      y: 0.05,
      w: 0.35,
      h: 0.35,
      label: `Room ${activeFloor.rooms.length + 1}`,
    };
    setDraft(prev => {
      const next = cloneArch(prev);
      next.floors[floorIdx].rooms.push(newRoom);
      next.preset_id = 'custom';
      return next;
    });
    setRoomIdx(activeFloor.rooms.length);
  };

  const duplicateRoom = () => {
    if (!activeFloor || !activeRoom || activeFloor.rooms.length >= 20) return;
    const nx = Number(clampNum(activeRoom.x + 0.06, 0, Math.max(0, 1 - activeRoom.w)).toFixed(2));
    const ny = Number(clampNum(activeRoom.y + 0.06, 0, Math.max(0, 1 - activeRoom.h)).toFixed(2));
    const copyRoom: RoomRect = {
      ...activeRoom,
      id: `${activeRoom.id || 'room'}_copy`,
      label: `${activeRoom.label} 2`.slice(0, 40),
      x: nx,
      y: ny,
    };
    setDraft(prev => {
      const next = cloneArch(prev);
      next.floors[floorIdx].rooms.push(copyRoom);
      next.preset_id = 'custom';
      return next;
    });
    setRoomIdx(activeFloor.rooms.length);
  };

  const deleteRoom = () => {
    if (!activeFloor || activeFloor.rooms.length <= 1) {
      showToast('Each floor needs at least 1 room', 'info');
      return;
    }
    setDraft(prev => {
      const next = cloneArch(prev);
      next.floors[floorIdx].rooms = next.floors[floorIdx].rooms.filter((_, i) => i !== roomIdx);
      next.preset_id = 'custom';
      return next;
    });
    setRoomIdx(Math.max(0, roomIdx - 1));
  };

  const applyPresetDraft = (pid: string) => {
    const def = presetDefinitions?.[pid];
    if (!def) return;
    setDraft({
      preset_id: pid,
      floors: JSON.parse(JSON.stringify(def.floors)) as FloorDef[],
    });
    setFloorIdx(0);
    setRoomIdx(0);
  };

  const save = async () => {
    setSaving(true);
    try {
      const updated = await apiJson<HomeConfigResponse>('/api/home/config', 'PUT', {
        architecture: draft,
      });
      onSaved(updated);
      showToast('Floor plan saved', 'ok');
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not save floor plan', 'bad');
    } finally {
      setSaving(false);
    }
  };

  const S = 260;

  return (
    <Sheet open={open} onClose={onClose} title="Visual Floor-Plan Builder">
      <div className="space-y-4">
        {/* Starter Presets */}
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-wider text-[#9097A6]">
              Starter Templates
            </span>
            {onOpenWizard && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenWizard();
                }}
                className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[#38BDF8] hover:text-[#7DD3FC] cursor-pointer"
              >
                <Sparkles className="h-3 w-3" />
                Setup Wizard
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {presets.map(p => (
              <button
                key={p.id}
                type="button"
                onClick={() => applyPresetDraft(p.id)}
                className={`rounded-lg border px-2.5 py-2 text-left transition-colors cursor-pointer ${
                  draft.preset_id === p.id
                    ? 'border-[#38BDF8]/60 bg-[#38BDF8]/10 text-[#F4F6F9]'
                    : 'border-white/[0.07] bg-[#161921] text-[#C2C7D0] hover:border-white/[0.14]'
                }`}
              >
                <div className="truncate text-[12px] font-semibold">{p.name}</div>
                <div className="text-[10.5px] text-[#9097A6]">
                  {p.floor_count} {p.floor_count === 1 ? 'floor' : 'floors'} · {p.room_count} rooms
                </div>
              </button>
            ))}
          </div>
        </div>

        {/* Floor Switcher & Metadata */}
        <div className="rounded-xl border border-white/[0.07] bg-[#161921]/70 p-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {draft.floors.map((fl, i) => (
                <button
                  key={`${fl.key}-${i}`}
                  type="button"
                  onClick={() => {
                    setFloorIdx(i);
                    setRoomIdx(0);
                  }}
                  className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer ${
                    i === floorIdx
                      ? 'bg-[#38BDF8] text-[#090A0D]'
                      : 'bg-[#0E1015] text-[#9097A6] hover:text-[#F4F6F9]'
                  }`}
                >
                  {fl.short_label || fl.key}
                </button>
              ))}
              {draft.floors.length < 5 && (
                <button
                  type="button"
                  onClick={addFloor}
                  className="inline-flex items-center gap-1 rounded-md border border-dashed border-white/[0.15] px-2 py-1 text-[11.5px] text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
                >
                  <Plus className="h-3 w-3" /> Floor
                </button>
              )}
            </div>
            {draft.floors.length > 1 && (
              <button
                type="button"
                onClick={removeFloor}
                title="Remove selected floor"
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] text-[#FF453A] hover:bg-[#FF453A]/10 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Remove
              </button>
            )}
          </div>

          {activeFloor && (
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[10.5px] text-[#9097A6]">Floor Title</span>
                <input
                  value={activeFloor.title}
                  onChange={e => updateFloor({ title: e.target.value })}
                  className="mt-0.5 w-full rounded-lg border border-white/[0.08] bg-[#0B0D12] px-2.5 py-1.5 text-[12.5px] text-[#F4F6F9]"
                />
              </label>
              <label className="block">
                <span className="text-[10.5px] text-[#9097A6]">Tab Label</span>
                <input
                  value={activeFloor.short_label}
                  onChange={e => updateFloor({ short_label: e.target.value })}
                  className="mt-0.5 w-full rounded-lg border border-white/[0.08] bg-[#0B0D12] px-2.5 py-1.5 text-[12.5px] text-[#F4F6F9]"
                />
              </label>
              <label className="col-span-2 flex items-center gap-4 pt-1 text-[12px] text-[#C2C7D0]">
                <span className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(activeFloor.has_backyard)}
                    onChange={e => updateFloor({ has_backyard: e.target.checked })}
                  />
                  Backyard Zone
                </span>
                <span className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(activeFloor.has_front_yard)}
                    onChange={e => updateFloor({ has_front_yard: e.target.checked })}
                  />
                  Front Yard Zone
                </span>
              </label>
            </div>
          )}
        </div>

        {/* Interactive Preview SVG */}
        {activeFloor && (
          <div className="rounded-xl border border-white/[0.07] bg-[#0B0D12] p-3">
            <div className="mb-2 flex items-center justify-between text-[11.5px] text-[#9097A6]">
              <span className="inline-flex items-center gap-1.5">
                <Layers className="h-3.5 w-3.5 text-[#38BDF8]" />
                Click any room to edit geometry
              </span>
              <span>{rooms.length} rooms</span>
            </div>
            <svg viewBox="0 0 280 280" className="mx-auto block w-full max-w-[270px] select-none">
              <rect
                x={10}
                y={10}
                width={S}
                height={S}
                rx={6}
                fill="#11151E"
                stroke="rgba(255,255,255,0.22)"
                strokeWidth="1.5"
              />
              {rooms.map((rm, idx) => {
                const selected = idx === roomIdx;
                const rx = 10 + rm.x * S;
                const ry = 10 + rm.y * S;
                const rw = rm.w * S;
                const rh = rm.h * S;
                return (
                  <g
                    key={`${rm.id || rm.label}-${idx}`}
                    onClick={() => setRoomIdx(idx)}
                    className="cursor-pointer"
                  >
                    <rect
                      x={rx}
                      y={ry}
                      width={rw}
                      height={rh}
                      fill={
                        selected
                          ? 'rgba(56,189,248,0.16)'
                          : rm.terrace
                            ? 'rgba(56,189,248,0.05)'
                            : 'rgba(255,255,255,0.025)'
                      }
                      stroke={selected ? '#38BDF8' : 'rgba(255,255,255,0.18)'}
                      strokeWidth={selected ? 2 : 1}
                      strokeDasharray={rm.dashed ? '4 3' : undefined}
                    />
                    <text
                      x={rx + rw / 2}
                      y={ry + rh / 2 + 3}
                      textAnchor="middle"
                      fill={selected ? '#F4F6F9' : '#9097A6'}
                      fontSize="9"
                      fontWeight={selected ? '600' : '500'}
                    >
                      {rm.label.slice(0, 14)}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        )}

        {/* Selected Room Editor */}
        {activeRoom && (
          <div className="rounded-xl border border-white/[0.07] bg-[#161921]/70 p-3 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-semibold text-[#F4F6F9]">
                Room: {activeRoom.label}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={addRoom}
                  className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-[#0B0D12] px-2 py-1 text-[11px] text-[#F4F6F9] hover:bg-[#1E222D] cursor-pointer"
                >
                  <Plus className="h-3 w-3" /> Room
                </button>
                <button
                  type="button"
                  onClick={duplicateRoom}
                  title="Duplicate room"
                  className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-[#0B0D12] px-2 py-1 text-[11px] text-[#C2C7D0] hover:bg-[#1E222D] cursor-pointer"
                >
                  <Copy className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={deleteRoom}
                  title="Delete room"
                  className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-[#0B0D12] px-2 py-1 text-[11px] text-[#FF453A] hover:bg-[#FF453A]/10 cursor-pointer"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[10.5px] text-[#9097A6]">Label</span>
                <input
                  value={activeRoom.label}
                  onChange={e => updateRoom({ label: e.target.value })}
                  className="mt-0.5 w-full rounded-lg border border-white/[0.08] bg-[#0B0D12] px-2.5 py-1.5 text-[12.5px] text-[#F4F6F9]"
                />
              </label>
              <label className="block">
                <span className="text-[10.5px] text-[#9097A6]">Subtitle (optional)</span>
                <input
                  value={activeRoom.sub || ''}
                  onChange={e => updateRoom({ sub: e.target.value })}
                  placeholder="Terrace, Stairs, Open…"
                  className="mt-0.5 w-full rounded-lg border border-white/[0.08] bg-[#0B0D12] px-2.5 py-1.5 text-[12.5px] text-[#F4F6F9]"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-[11px]">
              {[
                { key: 'x' as const, label: 'Left (X)', min: 0, max: 90, val: Math.round(activeRoom.x * 100) },
                { key: 'y' as const, label: 'Top (Y)', min: 0, max: 90, val: Math.round(activeRoom.y * 100) },
                { key: 'w' as const, label: 'Width', min: 8, max: Math.round((1 - activeRoom.x) * 100), val: Math.round(activeRoom.w * 100) },
                { key: 'h' as const, label: 'Height', min: 8, max: Math.round((1 - activeRoom.y) * 100), val: Math.round(activeRoom.h * 100) },
              ].map(ctrl => (
                <label key={ctrl.key} className="block">
                  <div className="flex justify-between text-[#9097A6] mb-0.5">
                    <span>{ctrl.label}</span>
                    <span className="font-mono text-[#F4F6F9]">{ctrl.val}%</span>
                  </div>
                  <input
                    type="range"
                    min={ctrl.min}
                    max={Math.max(ctrl.min, ctrl.max)}
                    value={ctrl.val}
                    onChange={e => updateRoom({ [ctrl.key]: Number(e.target.value) / 100 })}
                    className="w-full accent-[#38BDF8]"
                  />
                </label>
              ))}
            </div>

            <div className="flex flex-wrap gap-3 text-[11.5px] text-[#C2C7D0]">
              {[
                { flag: 'dashed' as const, label: 'Open / Void' },
                { flag: 'terrace' as const, label: 'Terrace' },
                { flag: 'stairs' as const, label: 'Stairs' },
                { flag: 'spiral' as const, label: 'Spiral' },
              ].map(opt => (
                <label key={opt.flag} className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(activeRoom[opt.flag])}
                    onChange={e => updateRoom({ [opt.flag]: e.target.checked })}
                  />
                  {opt.label}
                </label>
              ))}
            </div>
          </div>
        )}

        {/* Footer Actions */}
        <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/[0.06]">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-white/[0.08] bg-[#161921] px-3.5 py-2 text-[12.5px] font-medium text-[#C2C7D0] hover:text-[#F4F6F9] cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void save()}
            className="rounded-lg bg-[#38BDF8] px-4 py-2 text-[12.5px] font-semibold text-[#090A0D] hover:bg-[#7DD3FC] disabled:opacity-50 cursor-pointer"
          >
            {saving ? 'Saving…' : 'Save Floor Plan'}
          </button>
        </div>
      </div>
    </Sheet>
  );
};

