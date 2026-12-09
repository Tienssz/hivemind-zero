import React, { useEffect, useRef, useState } from 'react';
import { Camera, Lightbulb, Lock, PencilRuler, Radio, SlidersHorizontal, Thermometer, Wifi, X } from 'lucide-react';
import { useHivemind } from '../../lib/store';
import { formatTemp } from '../../lib/locale';
import type { FloorDef, FloorKey, FloorView, HomeArchitecture, HueLight, HueRoom, PinPos } from '../../lib/types';
import { DEFAULT_TOWNHOUSE_ARCHITECTURE, normalizeArchitecture } from './architecture';
import { SegmentedRadioGroup } from '../../components/ui';
import { climateRoomKey, formatReading, indoorReading } from './climate';
import type { ClimateDevice } from './climate';


type LightMode = 'groups' | 'lights';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function clampPillX(centerX: number, w: number, minX: number, maxX: number): number {
  return Math.max(minX + 4, Math.min(maxX - w - 4, centerX - w / 2));
}

function rgbStr(rgb?: [number, number, number] | null): string | null {
  if (Array.isArray(rgb) && rgb.length === 3) {
    return `rgb(${Number(rgb[0]) || 0}, ${Number(rgb[1]) || 0}, ${Number(rgb[2]) || 0})`;
  }
  return null;
}

function displayLightLabel(name: string): string {
  if (name.toLowerCase().includes('front yard')) return 'Front Yard';
  return name.length > 15 ? `${name.slice(0, 14)}…` : name;
}

function mapPinY(
  floor: FloorKey,
  yPct: number,
  oy: number,
  S: number,
  expandedBg: boolean,
  backyardH: number,
  frontH: number
): number {
  if (floor !== 'bg' || (yPct >= 0 && yPct <= 100)) {
    return oy + (yPct / 100) * S;
  }
  if (yPct < 0) {
    if (expandedBg) {
      return clamp(oy + (yPct / 100) * S, oy - backyardH + 12, oy - 12);
    }
    const t = clamp(-yPct / 52, 0, 1);
    return oy - 11 - t * (backyardH - 22);
  }
  if (expandedBg) {
    return clamp(oy + (yPct / 100) * S, oy + S + 14, oy + S + frontH - 12);
  }
  const t = clamp((yPct - 100) / 34, 0, 1);
  return oy + S + 12 + t * (frontH - 22);
}

function getFloorArchitecture(floors: FloorDef[], floorKey: FloorKey): FloorDef {
  return floors.find(f => f.key === floorKey) || floors[0] || DEFAULT_TOWNHOUSE_ARCHITECTURE.floors[0];
}

function stairCoords(floorKey: FloorKey, ox: number, oy: number, S: number, floorDef?: FloorDef) {
  if (floorKey === '1e') return { sx: ox + S * 0.61, sy: oy + S * 0.77 };
  if (floorKey === '2e' || floorKey === 'bg') return { sx: ox + S * 0.45, sy: oy + S * 0.74 };
  const stairRoom = floorDef?.rooms?.find(r => r.stairs || r.spiral);
  if (stairRoom) {
    return { sx: ox + S * (stairRoom.x + stairRoom.w * 0.5), sy: oy + S * (stairRoom.y + stairRoom.h * 0.5) };
  }
  return { sx: ox + S * 0.45, sy: oy + S * 0.74 };
}

type IndividualBucket =
  | 'kitchen'
  | 'entrance'
  | 'stairs_1e'
  | 'stairs_2e'
  | 'backyard'
  | 'front_yard'
  | 'roof_terrace'
  | 'office'
  | 'bedroom_2'
  | 'guest_room'
  | 'living_room';

function classifyBucket(light: HueLight, roomEntityId: string): IndividualBucket {
  const hay = `${light.entity_id} ${light.name}`.toLowerCase();
  if (hay.includes('kitchen')) return 'kitchen';
  if (hay.includes('entrance')) return 'entrance';
  if (hay.includes('second_floor_stairs') || hay.includes('second floor stairs')) return 'stairs_1e';
  if (hay.includes('third_floor_stairs') || hay.includes('third floor stairs')) return 'stairs_2e';
  if (
    roomEntityId.includes('backyard') ||
    hay.includes('backyard') ||
    hay.includes('garden_big_spot') ||
    hay.includes('garden big spot') ||
    hay.includes('festavia') ||
    hay.includes('spotlight_2') ||
    hay.includes('spotlight 2') ||
    hay.includes('spotlight_3') ||
    hay.includes('spotlight 3')
  ) {
    return 'backyard';
  }
  if (
    roomEntityId.includes('front') ||
    hay.includes('front') ||
    hay.includes('impress') ||
    hay.includes('spotlight_1') ||
    hay.includes('spotlight 1')
  ) {
    return 'front_yard';
  }
  if (roomEntityId.includes('roof_terrace') || hay.includes('balcony')) return 'roof_terrace';
  if (roomEntityId.includes('office') || hay.includes('office') || hay.includes('corner 2') || hay.includes('corner_2')) {
    return 'office';
  }
  if (
    roomEntityId.includes('bedroom_2') ||
    hay.includes('bedroom 2') ||
    hay.includes('bedroom_2') ||
    hay.includes('bedroom 1') ||
    hay.includes('bedroom_1')
  ) {
    return 'bedroom_2';
  }
  if (roomEntityId.includes('guest_room') || hay.includes('guest_room')) return 'guest_room';
  return 'living_room';
}

function gridSpread(
  idx: number,
  total: number,
  cols: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number
): { x: number; y: number } {
  const c = Math.min(cols, Math.max(1, total));
  const rows = Math.max(1, Math.ceil(total / c));
  const col = idx % c;
  const row = Math.floor(idx / c);
  const x = c === 1 ? (x0 + x1) / 2 : x0 + (col / (c - 1)) * (x1 - x0);
  const y = rows === 1 ? (y0 + y1) / 2 : y0 + (row / (rows - 1)) * (y1 - y0);
  return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)) };
}

function defaultIndividualPos(bucket: IndividualBucket, idx: number, total: number): PinPos {
  switch (bucket) {
    case 'kitchen':
      return { floor: 'bg', ...gridSpread(idx, total, 3, 64, 94, 75, 93) };
    case 'entrance':
      return { floor: 'bg', ...gridSpread(idx, total, 2, 31, 49, 80, 88) };
    case 'stairs_1e':
      return { floor: '1e', ...gridSpread(idx, total, 2, 57, 67, 74, 84) };
    case 'stairs_2e':
      return { floor: '2e', ...gridSpread(idx, total, 2, 39, 51, 69, 81) };
    case 'backyard':
      return { floor: 'bg', ...gridSpread(idx, total, 4, 15, 85, -40, -14) };
    case 'front_yard':
      return { floor: 'bg', ...gridSpread(idx, total, 3, 20, 80, 114, 124) };
    case 'roof_terrace':
      return { floor: '2e', ...gridSpread(idx, total, 1, 15.5, 15.5, 24, 78) };
    case 'office':
      return { floor: '2e', ...gridSpread(idx, total, 3, 39, 91, 18, 46) };
    case 'bedroom_2':
      return { floor: '2e', ...gridSpread(idx, total, 3, 65, 93, 66, 90) };
    case 'guest_room':
      return { floor: '1e', ...gridSpread(idx, total, 2, 16, 38, 70, 80) };
    case 'living_room':
    default:
      return { floor: 'bg', ...gridSpread(idx, total, 5, 14, 86, 20, 56) };
  }
}

interface IndividualLightEntry {
  light: HueLight;
  room: HueRoom;
  defaultPos: PinPos;
}

interface DragSession {
  kind: 'ap' | 'light';
  key: string;
  el: SVGGElement;
  startClientX: number;
  startClientY: number;
  startPxX: number;
  startPxY: number;
  moved: boolean;
  panels: Array<{ key: FloorKey; ox: number; oy: number }>;
  S: number;
}

export const SpatialBlueprint: React.FC<{
  climateDevices: ClimateDevice[];
  climateOnline: boolean;
  onOpenClimate: (device: string) => void;
  architecture?: HomeArchitecture;
  onOpenBuilder?: () => void;
}> = ({ climateDevices, climateOnline, onOpenClimate, architecture, onOpenBuilder }) => {
  const {
    unifi,
    cameras,
    editLayout,
    setEditLayout,
    setInspectedRoomId,
    toggleHueLight,
    saveFloorplan,
    isDraggingMapRef,
    showToast,
    homeConfig,
    setFloorBuilderOpen,
  } = useHivemind();

  const resolvedArch = normalizeArchitecture(architecture ?? homeConfig?.architecture);
  const floorDefs = resolvedArch.floors;
  const floorIdxMap: Record<string, number> = Object.fromEntries(floorDefs.map((f, i) => [f.key, i]));

  const [floorView, setFloorView] = useState<FloorView>(() =>
    typeof window !== 'undefined' && window.innerWidth < 768 ? 'bg' : 'all'
  );
  const [userPickedFloor, setUserPickedFloor] = useState(false);
  const [lightMode, setLightMode] = useState<LightMode>('groups');
  const [selectedLightId, setSelectedLightId] = useState<string | null>(null);
  const [showLights, setShowLights] = useState(true);
  const [showWifi, setShowWifi] = useState(true);
  const [showSensors, setShowSensors] = useState(true);
  const [showCameras, setShowCameras] = useState(true);
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );

  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<DragSession | null>(null);

  useEffect(() => {
    let tm: number | undefined;
    const onResize = () => {
      window.clearTimeout(tm);
      tm = window.setTimeout(() => {
        const isMob = window.innerWidth < 768;
        setNarrow(isMob);
        if (!userPickedFloor) {
          setFloorView(isMob ? 'bg' : 'all');
        }
      }, 140);
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.clearTimeout(tm);
      window.removeEventListener('resize', onResize);
    };
  }, [userPickedFloor]);

  const activeSingleFloor =
    floorView === 'all'
      ? null
      : floorDefs.find(f => f.key === floorView) || floorDefs[0];
  const effectiveFloorView: FloorView =
    floorView === 'all' ? 'all' : activeSingleFloor?.key || floorDefs[0]?.key || 'bg';
  const activeHasYards = Boolean(activeSingleFloor?.has_backyard || activeSingleFloor?.has_front_yard);
  const expandedBg = effectiveFloorView !== 'all' && activeHasYards;
  const backyardH = expandedBg ? (activeSingleFloor?.has_backyard ? 148 : 0) : 38;
  const frontH = expandedBg ? (activeSingleFloor?.has_front_yard ? 92 : 0) : 38;
  const S = effectiveFloorView === 'all' ? 275 : expandedBg ? 276 : narrow ? 296 : 300;
  const anyBackyard = floorDefs.some(f => f.has_backyard);
  const hy =
    effectiveFloorView === 'all'
      ? anyBackyard ? 62 : 28
      : expandedBg
        ? 26 + backyardH
        : 34;

  const panels: Array<{ key: FloorKey; ox: number; oy: number }> =
    effectiveFloorView === 'all'
      ? floorDefs.map((f, idx) => ({ key: f.key, ox: 35 + idx * 380, oy: hy }))
      : [{ key: effectiveFloorView, ox: expandedBg ? (narrow ? 24 : 232) : narrow ? 22 : 240, oy: hy }];

  const allViewBoxW = floorDefs.length === 3 ? 1110 : Math.max(345, 70 + (floorDefs.length - 1) * 380 + 275);
  const viewBox =
    effectiveFloorView === 'all'
      ? `0 0 ${allViewBoxW} 392`
      : expandedBg
        ? narrow
          ? '0 0 324 560'
          : '0 0 740 560'
        : narrow
          ? '0 0 340 356'
          : '0 0 780 356';

  const svgPointFromEvent = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const pt = svg.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const ctm = svg.getScreenCTM();
    if (!ctm) return { x: 0, y: 0 };
    const p = pt.matrixTransform(ctm.inverse());
    return { x: p.x, y: p.y };
  };

  const handlePinPointerDown = (
    e: React.PointerEvent<SVGGElement>,
    kind: 'ap' | 'light',
    key: string,
    px: number,
    py: number
  ) => {
    if (!editLayout) return;
    e.preventDefault();
    e.stopPropagation();
    const pt = svgPointFromEvent(e.clientX, e.clientY);
    e.currentTarget.setPointerCapture(e.pointerId);
    isDraggingMapRef.current = true;
    dragRef.current = {
      kind,
      key,
      el: e.currentTarget,
      startClientX: pt.x,
      startClientY: pt.y,
      startPxX: px,
      startPxY: py,
      moved: false,
      panels,
      S,
    };
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const pt = svgPointFromEvent(e.clientX, e.clientY);
    const dx = pt.x - d.startClientX;
    const dy = pt.y - d.startClientY;
    if (!d.moved && Math.hypot(dx, dy) > 8) {
      d.moved = true;
    }
    if (d.moved) {
      d.el.setAttribute('transform', `translate(${dx.toFixed(1)}, ${dy.toFixed(1)})`);
    }
  };

  const endDrag = async (e: React.PointerEvent<SVGSVGElement>, commit: boolean) => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    isDraggingMapRef.current = false;
    d.el.removeAttribute('transform');

    if (!commit || !d.moved) return;
    const pt = svgPointFromEvent(e.clientX, e.clientY);
    const finalX = d.startPxX + (pt.x - d.startClientX);
    const finalY = d.startPxY + (pt.y - d.startClientY);

    let target = d.panels.find(pn => finalX >= pn.ox && finalX <= pn.ox + d.S);
    if (!target) {
      target = d.panels.reduce(
        (best, pn) =>
          Math.abs(finalX - (pn.ox + d.S / 2)) < Math.abs(finalX - (best.ox + d.S / 2)) ? pn : best,
        d.panels[0]
      );
    }
    const nx = clamp(((finalX - target.ox) / d.S) * 100, 4, 96);
    let ny: number;
    const targetDef = getFloorArchitecture(floorDefs, target.key);
    if (d.kind === 'light' && (targetDef.has_backyard || targetDef.has_front_yard)) {
      if (!expandedBg && finalY < target.oy) {
        const t = clamp((target.oy - 11 - finalY) / (backyardH - 22), 0, 1);
        ny = -4 - t * 46;
      } else if (!expandedBg && finalY > target.oy + d.S) {
        const t = clamp((finalY - (target.oy + d.S + 12)) / (frontH - 22), 0, 1);
        ny = 104 + t * 28;
      } else {
        ny = clamp(((finalY - target.oy) / d.S) * 100, -50, 132);
      }
    } else {
      ny = clamp(((finalY - target.oy) / d.S) * 100, 4, 96);
    }
    const pos: PinPos = { floor: target.key, x: Number(nx.toFixed(1)), y: Number(ny.toFixed(1)) };

    const body = d.kind === 'ap' ? { ap_positions: { [d.key]: pos } } : { light_positions: { [d.key]: pos } };
    const saved = await saveFloorplan(body);
    if (saved) showToast('Pin position saved', 'ok');
  };

  const aps = unifi?.aps || [];
  const clients = unifi?.clients || [];
  const hue = unifi?.hue;
  const hueRooms: HueRoom[] = hue?.rooms || [];
  const hueStairs = hue?.stairs || [];
  const guardian = hue?.guardian;
  const fp = unifi?.floorplan || { ap_positions: {}, light_positions: {}, probes: [] };

  const individualLights: IndividualLightEntry[] = [];
  const seenLights = new Set<string>();
  const bucketItems = new Map<IndividualBucket, Array<{ light: HueLight; room: HueRoom }>>();
  for (const rm of hueRooms) {
    for (const light of rm.lights || []) {
      if (seenLights.has(light.entity_id)) continue;
      seenLights.add(light.entity_id);
      const bucket = classifyBucket(light, rm.entity_id);
      const arr = bucketItems.get(bucket) || [];
      arr.push({ light, room: rm });
      bucketItems.set(bucket, arr);
    }
  }
  for (const [bucket, entries] of bucketItems.entries()) {
    entries.forEach((entry, idx) => {
      individualLights.push({
        light: entry.light,
        room: entry.room,
        defaultPos: defaultIndividualPos(bucket, idx, entries.length),
      });
    });
  }

  const selectedLightEntry = selectedLightId
    ? individualLights.find(entry => entry.light.entity_id === selectedLightId) ?? null
    : null;

  const g2 = cameras?.go2rtc;
  const goOnline = Boolean(g2?.online);
  const streamCount = Object.keys(g2?.streams || {}).length || (cameras?.ha_cameras || []).length;

  return (
    <section className="rounded-2xl bg-[#101217] border border-white/[0.07] overflow-hidden">
      {/* Integrated Single Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-white/[0.06]">
        <div className="flex flex-wrap items-center gap-2.5">
          <SegmentedRadioGroup
            label="Floor plan view"
            size="xs"
            value={effectiveFloorView}
            onChange={v => {
              setUserPickedFloor(true);
              setFloorView(v);
            }}
            options={[
              ...(floorDefs.length > 1 ? [{ value: 'all', label: 'All' }] : []),
              ...floorDefs.map(f => ({ value: f.key, label: f.short_label || f.key })),
            ]}
          />
          {showLights && (
            <SegmentedRadioGroup
              label="Light pin mode"
              size="xs"
              value={lightMode}
              onChange={v => {
                setLightMode(v);
                if (v === 'groups') setSelectedLightId(null);
              }}
              options={[
                { value: 'groups', label: 'Groups' },
                { value: 'lights', label: 'Lights' },
              ]}
            />
          )}
          <div className="hidden sm:flex items-center gap-1.5 pl-2 border-l border-white/[0.07]">
            {[
              { active: showLights, toggle: () => setShowLights(v => !v), icon: <Lightbulb className="w-3.5 h-3.5" />, label: 'Lights' },
              { active: showWifi, toggle: () => setShowWifi(v => !v), icon: <Wifi className="w-3.5 h-3.5" />, label: 'Wi-Fi' },
              { active: showSensors, toggle: () => setShowSensors(v => !v), icon: <Thermometer className="w-3.5 h-3.5" />, label: 'Sensors' },
              { active: showCameras, toggle: () => setShowCameras(v => !v), icon: <Camera className="w-3.5 h-3.5" />, label: 'Cameras' },
            ].map(l => (
              <button
                key={l.label}
                type="button"
                onClick={l.toggle}
                aria-pressed={l.active}
                title={l.label}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-medium transition-colors cursor-pointer ${
                  l.active
                    ? 'bg-[#1E222D] text-[#F4F6F9]'
                    : 'text-[#9097A6] hover:text-[#9097A6]'
                }`}
              >
                {l.icon}
                <span className="hidden md:inline">{l.label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => (onOpenBuilder ? onOpenBuilder() : setFloorBuilderOpen(true))}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium border bg-[#161921] border-white/[0.07] text-[#9097A6] hover:text-[#F4F6F9] transition-colors cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Customize</span>
          </button>
          <button
            type="button"
            onClick={() => setEditLayout(!editLayout)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium border transition-colors cursor-pointer ${
              editLayout
                ? 'bg-[#38BDF8]/15 border-[#38BDF8]/40 text-[#38BDF8]'
                : 'bg-[#161921] border-white/[0.07] text-[#9097A6] hover:text-[#F4F6F9]'
            }`}
          >
            {editLayout ? <PencilRuler className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
            <span>{editLayout ? 'Done Editing' : 'Edit Layout'}</span>
          </button>
        </div>
      </div>

      {editLayout && (
        <div className="px-4 py-2 bg-[#38BDF8]/10 border-b border-[#38BDF8]/20 text-[12px] text-[#38BDF8]">
          Layout unlocked: drag any dashed {lightMode === 'lights' ? 'bulb' : 'room light'} or AP pin across rooms or floors to reposition.
        </div>
      )}

      {/* Architectural SVG Canvas */}
      <div className="p-3 sm:p-4 bg-[#0B0D12]">
        <svg
          ref={svgRef}
          viewBox={viewBox}
          className="w-full h-auto block select-none"
          style={{ touchAction: editLayout ? 'none' : 'manipulation' }}
          onPointerMove={handleSvgPointerMove}
          onPointerUp={e => void endDrag(e, true)}
          onPointerCancel={e => void endDrag(e, false)}
          onLostPointerCapture={e => void endDrag(e, false)}
        >
          <defs>
            <radialGradient id="cad-ap-up">
              <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.22" />
              <stop offset="60%" stopColor="#38BDF8" stopOpacity="0.06" />
              <stop offset="100%" stopColor="#38BDF8" stopOpacity="0" />
            </radialGradient>
            <radialGradient id="cad-ap-dn">
              <stop offset="0%" stopColor="#A78BFA" stopOpacity="0.22" />
              <stop offset="60%" stopColor="#A78BFA" stopOpacity="0.06" />
              <stop offset="100%" stopColor="#A78BFA" stopOpacity="0" />
            </radialGradient>
            <radialGradient id="cad-light-warm">
              <stop offset="0%" stopColor="#F5A623" stopOpacity="0.34" />
              <stop offset="55%" stopColor="#F5A623" stopOpacity="0.10" />
              <stop offset="100%" stopColor="#F5A623" stopOpacity="0" />
            </radialGradient>
            {hueRooms.map((rm, idx) => {
              const col = rgbStr(rm.rgb);
              if (!col) return null;
              return (
                <radialGradient key={rm.entity_id} id={`cad-rm-${idx}`}>
                  <stop offset="0%" stopColor={col} stopOpacity="0.38" />
                  <stop offset="55%" stopColor={col} stopOpacity="0.12" />
                  <stop offset="100%" stopColor={col} stopOpacity="0" />
                </radialGradient>
              );
            })}
            {panels.map(pn => (
              <clipPath key={`clip-${pn.key}`} id={`cad-clip-${pn.key}`}>
                <rect
                  x={pn.ox}
                  y={pn.key === 'bg' ? pn.oy - backyardH - 4 : pn.oy}
                  width={S}
                  height={pn.key === 'bg' ? S + backyardH + frontH + 8 : S}
                  rx="8"
                />
              </clipPath>
            ))}
          </defs>

          {panels.map(pn => {
            const arch = getFloorArchitecture(floorDefs, pn.key);

            const avoidPts: Array<{ x: number; y: number }> = [];
            if (showWifi) {
              aps.forEach((ap, idx) => {
                const defFl: FloorKey = ap.name.includes('Upstairs') ? '2e' : 'bg';
                const pos = fp.ap_positions?.[ap.mac] || { floor: defFl, x: 50 + idx * 15, y: 40 };
                if (pos.floor === pn.key) {
                  avoidPts.push({ x: pn.ox + (pos.x / 100) * S, y: pn.oy + (pos.y / 100) * S });
                }
              });
            }
            if (showLights) {
              if (lightMode === 'groups') {
                hueRooms.forEach(rm => {
                  const lpos = fp.light_positions?.[rm.entity_id];
                  if (lpos && lpos.floor === pn.key) {
                    avoidPts.push({
                      x: pn.ox + (lpos.x / 100) * S,
                      y: mapPinY(pn.key, lpos.y, pn.oy, S, expandedBg, backyardH, frontH),
                    });
                  }
                });
                hueStairs
                  .filter(st => st.floor === pn.key && st.floor !== 'bg')
                  .forEach(() => {
                    const { sx, sy } = stairCoords(pn.key, pn.ox, pn.oy, S, arch);
                    avoidPts.push({ x: sx, y: sy });
                  });
              } else {
                individualLights.forEach(entry => {
                  const lpos = fp.light_positions?.[entry.light.entity_id] || entry.defaultPos;
                  if (lpos.floor === pn.key) {
                    avoidPts.push({
                      x: pn.ox + (lpos.x / 100) * S,
                      y: mapPinY(pn.key, lpos.y, pn.oy, S, expandedBg, backyardH, frontH),
                    });
                  }
                });
              }
            }

            return (
              <g key={`panel-${pn.key}`}>
                <text
                  x={pn.ox + 2}
                  y={pn.oy - (arch.has_backyard ? backyardH + 10 : 11)}
                  fill="#9097A6"
                  fontSize="9.5"
                  fontWeight="600"
                  letterSpacing="0.8"
                >
                  {arch.title}
                </text>

                {(arch.has_backyard || arch.has_front_yard) && (
                  <>
                    {arch.has_backyard && (
                      <>
                        <rect
                          x={pn.ox}
                          y={pn.oy - backyardH - 4}
                          width={S}
                          height={backyardH}
                          rx="8"
                          fill="rgba(255,255,255,0.015)"
                          stroke="rgba(255,255,255,0.08)"
                          strokeDasharray="3 3"
                        />
                        {expandedBg && (
                          <>
                            <rect
                              x={pn.ox + 1}
                              y={pn.oy - 42}
                              width={S - 2}
                              height={37}
                              fill="rgba(255,255,255,0.02)"
                            />
                            <line
                              x1={pn.ox + 6}
                              y1={pn.oy - 42}
                              x2={pn.ox + S - 6}
                              y2={pn.oy - 42}
                              stroke="rgba(255,255,255,0.06)"
                              strokeDasharray="3 3"
                            />
                            <text x={pn.ox + 10} y={pn.oy - 30} fill="#5B6272" fontSize="6.8" fontWeight="600" letterSpacing="0.5">
                              PATIO
                            </text>
                          </>
                        )}
                        <text
                          x={pn.ox + 10}
                          y={expandedBg ? pn.oy - backyardH + 12 : pn.oy - 25}
                          fill="#9097A6"
                          fontSize="8"
                          fontWeight="600"
                          letterSpacing="0.6"
                        >
                          BACKYARD
                        </text>
                      </>
                    )}
                    {arch.has_front_yard && (
                      <>
                        <rect
                          x={pn.ox}
                          y={pn.oy + S + 4}
                          width={S}
                          height={frontH}
                          rx="8"
                          fill="rgba(255,255,255,0.015)"
                          stroke="rgba(255,255,255,0.08)"
                          strokeDasharray="3 3"
                        />
                        {expandedBg && (
                          <rect
                            x={pn.ox + S * 0.34}
                            y={pn.oy + S + 5}
                            width={S * 0.14}
                            height={frontH - 2}
                            fill="rgba(255,255,255,0.02)"
                            stroke="rgba(255,255,255,0.05)"
                            strokeDasharray="2 2"
                          />
                        )}
                        <text x={pn.ox + 10} y={pn.oy + S + 17} fill="#9097A6" fontSize="8" fontWeight="600" letterSpacing="0.6">
                          FRONT YARD
                        </text>
                      </>
                    )}
                  </>
                )}

                <g transform={`translate(${pn.ox}, ${pn.oy})`}>
                  <rect x="0" y="0" width={S} height={S} rx="8" fill="#101217" stroke="rgba(255,255,255,0.12)" strokeWidth="1.5" />
                  {arch.rooms.map(r => {
                    const rx = r.x * S;
                    const ry = r.y * S;
                    const rw = r.w * S;
                    const rh = r.h * S;
                    return (
                      <g key={r.label}>
                        <rect
                          x={rx}
                          y={ry}
                          width={rw}
                          height={rh}
                          fill={r.terrace ? 'rgba(255,255,255,0.02)' : 'transparent'}
                          stroke="rgba(255,255,255,0.08)"
                          strokeWidth="1"
                          strokeDasharray={r.dashed || r.terrace ? '4 3' : undefined}
                        />
                        {r.dashed && (
                          <line x1={rx + 6} y1={ry + 6} x2={rx + rw - 6} y2={ry + rh - 6} stroke="rgba(255,255,255,0.05)" strokeDasharray="3 3" />
                        )}
                        {r.stairs &&
                          [1, 2, 3, 4].map(k => (
                            <line
                              key={k}
                              x1={rx + rw * 0.22}
                              y1={ry + rh * 0.36 + k * 7}
                              x2={rx + rw * 0.78}
                              y2={ry + rh * 0.36 + k * 7}
                              stroke="rgba(255,255,255,0.09)"
                              strokeWidth="1"
                            />
                          ))}
                        {r.spiral && (
                          <circle
                            cx={rx + rw / 2}
                            cy={ry + rh * 0.68}
                            r={Math.min(rw, rh) * 0.24}
                            fill="rgba(255,255,255,0.02)"
                            stroke="rgba(255,255,255,0.12)"
                            strokeWidth="1"
                          />
                        )}
                        <text x={rx + 6} y={ry + 12} fill="#9097A6" fontSize="8.6" fontWeight="500">
                          {r.label}
                        </text>
                        {r.sub && (
                          <text x={rx + 6} y={ry + 22} fill="#5B6272" fontSize="7.2">
                            {r.sub}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </g>

                <g clipPath={`url(#cad-clip-${pn.key})`} pointerEvents="none">
                  {showWifi &&
                    aps.map((ap, idx) => {
                      const defFl: FloorKey = ap.name.includes('Upstairs') ? '2e' : 'bg';
                      const pos = fp.ap_positions?.[ap.mac] || { floor: defFl, x: 50 + idx * 15, y: 40 };
                      const dist = Math.abs((floorIdxMap[pos.floor] ?? 0) - (floorIdxMap[pn.key] ?? 0));
                      const cx = pn.ox + (pos.x / 100) * S;
                      const cy = pn.oy + (pos.y / 100) * S;
                      const rad = S * (dist === 0 ? 0.44 : dist === 1 ? 0.28 : 0.16);
                      const isUp = ap.mac === '00:00:00:00:00:02' || ap.name.includes('Upstairs');
                      return (
                        <circle
                          key={`apglow-${pn.key}-${ap.mac}`}
                          cx={cx}
                          cy={cy}
                          r={rad}
                          fill={isUp ? 'url(#cad-ap-up)' : 'url(#cad-ap-dn)'}
                          opacity={dist === 0 ? 0.9 : 0.45}
                        />
                      );
                    })}

                  {showLights &&
                    lightMode === 'groups' &&
                    hueRooms.map((rm, idx) => {
                      if (rm.state !== 'on') return null;
                      const lpos = fp.light_positions?.[rm.entity_id];
                      if (!lpos || lpos.floor !== pn.key) return null;
                      const lx = pn.ox + (lpos.x / 100) * S;
                      const ly = mapPinY(pn.key, lpos.y, pn.oy, S, expandedBg, backyardH, frontH);
                      const rGlow = S * (0.14 + ((rm.brightness_pct ?? 50) / 100) * 0.14);
                      return (
                        <circle
                          key={`lglow-${rm.entity_id}`}
                          cx={lx}
                          cy={ly}
                          r={rGlow}
                          fill={rgbStr(rm.rgb) ? `url(#cad-rm-${idx})` : 'url(#cad-light-warm)'}
                        />
                      );
                    })}
                </g>

                {showSensors && pn.key === 'bg' && guardian?.temperature_c !== null && guardian?.temperature_c !== undefined && (
                  <g>
                    <rect
                      x={pn.ox + S - 94}
                      y={expandedBg ? pn.oy - backyardH + 3 : pn.oy - 32}
                      width={86}
                      height={16}
                      rx="5"
                      fill="#161921"
                      stroke={guardian.motion ? '#FF453A' : 'rgba(255,255,255,0.12)'}
                    />
                    <circle
                      cx={pn.ox + S - 85}
                      cy={expandedBg ? pn.oy - backyardH + 11 : pn.oy - 24}
                      r="3"
                      fill={guardian.motion ? '#FF453A' : '#30D158'}
                    />
                    <text
                      x={pn.ox + S - 78}
                      y={expandedBg ? pn.oy - backyardH + 13.8 : pn.oy - 21}
                      fill="#F4F6F9"
                      fontSize="7.6"
                      fontWeight="500"
                    >
                      {guardian.motion ? 'Motion' : 'Clear'} · {formatTemp(guardian.temperature_c, homeConfig?.profile)}
                    </text>
                  </g>
                )}

                {showCameras && pn.key === 'bg' && (
                  <g>
                    <rect
                      x={pn.ox + S - 90}
                      y={pn.oy + S + 8}
                      width={82}
                      height={15}
                      rx="5"
                      fill="#161921"
                      stroke={goOnline ? 'rgba(48,209,88,0.45)' : 'rgba(255,255,255,0.12)'}
                    />
                    <circle cx={pn.ox + S - 81} cy={pn.oy + S + 15.5} r="2.6" fill={goOnline ? '#30D158' : '#5B6272'} />
                    <text x={pn.ox + S - 74} y={pn.oy + S + 18} fill="#9097A6" fontSize="7.4" fontWeight="500">
                      {streamCount ? `Doorbell (${streamCount})` : goOnline ? 'Doorbell Ready' : 'Doorbell'}
                    </text>
                  </g>
                )}

                {/* Light Pins — Group Mode */}
                {showLights &&
                  lightMode === 'groups' &&
                  hueRooms.map(rm => {
                    const lpos = fp.light_positions?.[rm.entity_id];
                    if (!lpos || lpos.floor !== pn.key) return null;
                    const lx = pn.ox + (lpos.x / 100) * S;
                    const ly = mapPinY(pn.key, lpos.y, pn.oy, S, expandedBg, backyardH, frontH);
                    const isOn = rm.state === 'on';
                    const col = isOn ? rgbStr(rm.rgb) || '#F5A623' : '#5B6272';
                    const shortName = displayLightLabel(rm.name);
                    const text = `${shortName} · ${isOn ? `${rm.brightness_pct ?? 1}%` : 'Off'}`;
                    const lw = Math.min(S - 12, Math.max(52, text.length * 4.1 + 12));

                    const isBackyardPin = pn.key === 'bg' && lpos.y < 0;
                    const isFrontPin = pn.key === 'bg' && lpos.y > 100;

                    let pillX = clampPillX(lx, lw, pn.ox, pn.ox + S);
                    let pillY = ly > pn.oy + S - 22 ? ly - 21 : ly + 9.5;

                    if (isBackyardPin && !expandedBg) {
                      pillX = clamp(lx - lw - 10, pn.ox + 4, pn.ox + S - lw - 4);
                      pillY = ly - 6;
                    } else if (isBackyardPin && expandedBg) {
                      pillY = ly > pn.oy - 22 ? ly - 21 : ly + 9.5;
                    } else if (isFrontPin && !expandedBg) {
                      pillX = clamp(lx - lw - 10, pn.ox + 4, pn.ox + S - lw - 4);
                      pillY = clamp(ly - 6, pn.oy + S + 22, pn.oy + S + 27);
                    } else if (isFrontPin && expandedBg) {
                      pillY = ly > pn.oy + S + frontH - 20 ? ly - 21 : ly + 9.5;
                    } else {
                      const enclosing = arch.rooms.find(
                        room =>
                          lx >= pn.ox + room.x * S &&
                          lx <= pn.ox + (room.x + room.w) * S &&
                          ly >= pn.oy + room.y * S &&
                          ly <= pn.oy + (room.y + room.h) * S
                      );
                      if (enclosing) {
                        const rLeft = pn.ox + enclosing.x * S;
                        const rRight = pn.ox + (enclosing.x + enclosing.w) * S;
                        const rTop = pn.oy + enclosing.y * S;
                        const rBot = pn.oy + (enclosing.y + enclosing.h) * S;
                        if (rRight - rLeft >= lw + 6) {
                          pillX = clampPillX(lx, lw, rLeft, rRight);
                        }
                        if (ly + 22 > rBot && ly - 21 >= rTop + 14) {
                          pillY = ly - 21;
                        }
                      }
                    }

                    return (
                      <g
                        key={rm.entity_id}
                        role={editLayout ? undefined : 'button'}
                        tabIndex={editLayout ? undefined : 0}
                        aria-label={editLayout ? undefined : 'Inspect ' + rm.name + ' lighting'}
                        aria-haspopup={editLayout ? undefined : 'dialog'}
                        onKeyDown={event => {
                          if (editLayout || (event.key !== 'Enter' && event.key !== ' ')) return;
                          event.preventDefault();
                          setInspectedRoomId(rm.entity_id);
                        }}
                        style={{ cursor: editLayout ? 'grab' : 'pointer' }}
                        onPointerDown={e => handlePinPointerDown(e, 'light', rm.entity_id, lx, ly)}
                        onClick={e => {
                          if (editLayout) return;
                          e.stopPropagation();
                          setInspectedRoomId(rm.entity_id);
                        }}
                      >
                        <circle cx={lx} cy={ly} r="17" fill="transparent" />
                        {editLayout && (
                          <circle
                            cx={lx}
                            cy={ly}
                            r="10.5"
                            fill="none"
                            stroke="#38BDF8"
                            strokeWidth="1.2"
                            strokeDasharray="2.5 2.5"
                          />
                        )}
                        <circle
                          cx={lx}
                          cy={ly}
                          r="6.2"
                          fill={isOn ? col : '#161921'}
                          stroke={isOn ? '#090A0D' : '#5B6272'}
                          strokeWidth="1.8"
                        />
                        <rect
                          x={pillX}
                          y={pillY}
                          width={lw}
                          height="12.5"
                          rx="4"
                          fill="#090A0D"
                          fillOpacity="0.92"
                          stroke={isOn ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.07)'}
                        />
                        <text
                          x={pillX + lw / 2}
                          y={pillY + 8.8}
                          textAnchor="middle"
                          fill={isOn ? '#F4F6F9' : '#9097A6'}
                          fontSize="7.0"
                          fontWeight="500"
                        >
                          {text}
                        </text>
                      </g>
                    );
                  })}

                {/* Per-floor stair indicator pins (1st & 2nd floor only; Ground already has Hallway) */}
                {showLights &&
                  lightMode === 'groups' &&
                  hueStairs
                    .filter(st => st.floor === pn.key && st.floor !== 'bg')
                    .map(st => {
                      const { sx, sy } = stairCoords(pn.key, pn.ox, pn.oy, S, arch);
                      const isOn = st.state === 'on';
                      const text = `${st.label} · ${isOn ? `${st.brightness_pct ?? 1}%` : 'Off'}`;
                      const sw = Math.min(S - 10, Math.max(54, text.length * 4.1 + 12));
                      const px = clampPillX(sx, sw, pn.ox, pn.ox + S);
                      return (
                        <g
                          key={st.id}
                          role={editLayout ? undefined : 'button'}
                          tabIndex={editLayout ? undefined : 0}
                          aria-label={editLayout ? undefined : 'Inspect ' + st.label + ' lighting'}
                          aria-haspopup={editLayout ? undefined : 'dialog'}
                          onKeyDown={event => {
                            if (editLayout || (event.key !== 'Enter' && event.key !== ' ')) return;
                            event.preventDefault();
                            setInspectedRoomId('light.hallway_hallway');
                          }}
                          style={{ cursor: 'pointer' }}
                          onClick={e => {
                            if (editLayout) return;
                            e.stopPropagation();
                            setInspectedRoomId('light.hallway_hallway');
                          }}
                        >
                          <circle cx={sx} cy={sy} r="15" fill="transparent" />
                          <circle
                            cx={sx}
                            cy={sy}
                            r="5"
                            fill={isOn ? '#F5A623' : '#161921'}
                            stroke="rgba(255,255,255,0.22)"
                            strokeWidth="1.2"
                            strokeDasharray="2 1.5"
                          />
                          <rect x={px} y={sy + 8} width={sw} height="12" rx="4" fill="#090A0D" fillOpacity="0.9" stroke="rgba(255,255,255,0.08)" />
                          <text x={px + sw / 2} y={sy + 16.5} textAnchor="middle" fill={isOn ? '#F4F6F9' : '#9097A6'} fontSize="6.9" fontWeight="500">
                            {text}
                          </text>
                        </g>
                      );
                    })}

                {/* Individual Light Pins — Lights Mode */}
                {showLights &&
                  lightMode === 'lights' &&
                  individualLights.map(entry => {
                    const { light, room, defaultPos } = entry;
                    const lpos = fp.light_positions?.[light.entity_id] || defaultPos;
                    if (lpos.floor !== pn.key) return null;
                    const lx = pn.ox + (lpos.x / 100) * S;
                    const ly = mapPinY(pn.key, lpos.y, pn.oy, S, expandedBg, backyardH, frontH);
                    const isOn = light.state === 'on';
                    const col = isOn ? rgbStr(light.rgb) || '#F5A623' : '#5B6272';
                    const isSelected = selectedLightId === light.entity_id;
                    const tip = `${light.name} (${room.name}) · ${isOn ? `${light.brightness_pct}%` : 'Off'}`;
                    return (
                      <g
                        key={light.entity_id}
                        role={editLayout ? undefined : 'button'}
                        tabIndex={editLayout ? undefined : 0}
                        aria-label={tip}
                        style={{ cursor: editLayout ? 'grab' : 'pointer' }}
                        onPointerDown={e => handlePinPointerDown(e, 'light', light.entity_id, lx, ly)}
                        onKeyDown={event => {
                          if (editLayout || (event.key !== 'Enter' && event.key !== ' ')) return;
                          event.preventDefault();
                          setSelectedLightId(prev => (prev === light.entity_id ? null : light.entity_id));
                        }}
                        onClick={e => {
                          if (editLayout) return;
                          e.stopPropagation();
                          setSelectedLightId(prev => (prev === light.entity_id ? null : light.entity_id));
                        }}
                      >
                        <title>{tip}</title>
                        <circle cx={lx} cy={ly} r="13" fill="transparent" />
                        {isOn && <circle cx={lx} cy={ly} r="10" fill={col} fillOpacity="0.16" pointerEvents="none" />}
                        {(isSelected || editLayout) && (
                          <circle
                            cx={lx}
                            cy={ly}
                            r="8.5"
                            fill="none"
                            stroke="#38BDF8"
                            strokeWidth="1.2"
                            strokeDasharray={editLayout ? '2 2' : undefined}
                          />
                        )}
                        <circle
                          cx={lx}
                          cy={ly}
                          r={isOn ? 4.8 : 4.0}
                          fill={isOn ? col : '#161921'}
                          stroke={isOn ? '#090A0D' : '#5B6272'}
                          strokeWidth="1.4"
                        />
                      </g>
                    );
                  })}

                {/* Clean Wi-Fi AP Pins */}
                {showWifi &&
                  aps.map((ap, idx) => {
                    const defFl: FloorKey = ap.name.includes('Upstairs') ? '2e' : 'bg';
                    const pos = fp.ap_positions?.[ap.mac] || { floor: defFl, x: 50 + idx * 15, y: 40 };
                    if (pos.floor !== pn.key) return null;
                    const ax = pn.ox + (pos.x / 100) * S;
                    const ay = pn.oy + (pos.y / 100) * S;
                    const isUp = ap.mac === '00:00:00:00:00:02' || ap.name.includes('Upstairs');
                    const apCol = isUp ? '#38BDF8' : '#A78BFA';
                    const apClients = clients.filter(c => c.ap_mac === ap.mac);
                    const ch = ap.radios?.na?.channel_live || '?';
                    const apLabel = `${ap.name} · Ch ${ch}${apClients.length ? ` · ${apClients.length}` : ''}`;
                    const apW = Math.min(S - 12, Math.max(88, apLabel.length * 4.2 + 14));
                    const apRectX = clampPillX(ax, apW, pn.ox, pn.ox + S);
                    const apLblY = ay > pn.oy + S - 36 ? ay - 16 : ay + 15;
                    const tip = apClients.length
                      ? `${ap.name} (${apClients.length} Wi-Fi): ${apClients.map(c => c.name).join(', ')}`
                      : ap.name;

                    return (
                      <g
                        key={ap.mac}
                        style={{ cursor: editLayout ? 'grab' : 'default' }}
                        onPointerDown={e => handlePinPointerDown(e, 'ap', ap.mac, ax, ay)}
                      >
                        <title>{tip}</title>
                        <circle cx={ax} cy={ay} r="16" fill="transparent" />
                        {editLayout && (
                          <circle
                            cx={ax}
                            cy={ay}
                            r="11.5"
                            fill="none"
                            stroke="#38BDF8"
                            strokeWidth="1.2"
                            strokeDasharray="2.5 2.5"
                          />
                        )}
                        <circle cx={ax} cy={ay} r="7.5" fill="#090A0D" stroke={apCol} strokeWidth="2" />
                        <circle cx={ax} cy={ay} r="2.6" fill={apCol} />
                        <rect x={apRectX} y={apLblY - 6} width={apW} height="12.5" rx="4" fill="#090A0D" fillOpacity="0.92" stroke="rgba(255,255,255,0.11)" />
                        <text x={apRectX + apW / 2} y={apLblY + 2.8} textAnchor="middle" fill="#F4F6F9" fontSize="7.0" fontWeight="600">
                          {apLabel}
                        </text>
                      </g>
                    );
                  })}

                {/* Collision-aware Temperature badges anchored cleanly inside room corners */}
                {showSensors && !editLayout && !(narrow && floorView === 'all') && arch.rooms.map(room => {
                  const normalized = climateRoomKey(room.label);
                  const roomDevices = climateDevices.filter(device => climateRoomKey(device.room_id) === normalized);
                  const device = roomDevices.find(item => indoorReading(item)) ?? roomDevices.find(item => item.available) ?? roomDevices[0];
                  if (!device) return null;
                  const reading = climateOnline ? indoorReading(device) : null;
                  const text = reading ? formatReading(reading) : '\u2014';
                  const rx = pn.ox + room.x * S;
                  const ry = pn.oy + room.y * S;
                  const rw = room.w * S;
                  const rh = room.h * S;
                  const w = Math.min(64, rw - 6);
                  const h = 24;

                  const candidates = [
                    { bx: rx + 4, by: ry + rh - h - 2 },
                    { bx: rx + rw - w - 4, by: ry + rh - h - 2 },
                    { bx: rx + rw - w - 4, by: ry + 3 },
                  ];
                  const minDistFor = (c: { bx: number; by: number }) => {
                    const cx = c.bx + w / 2;
                    const cy = c.by + h / 2;
                    if (!avoidPts.length) return 999;
                    return Math.min(...avoidPts.map(pt => Math.hypot(cx - pt.x, cy - pt.y)));
                  };
                  let chosen = candidates.find(c => minDistFor(c) >= 26);
                  if (!chosen) {
                    chosen = candidates.reduce((best, c) => (minDistFor(c) > minDistFor(best) ? c : best), candidates[0]);
                  }

                  return (
                    <foreignObject key={room.label} x={chosen.bx} y={chosen.by} width={w} height={h}>
                      <button type="button" aria-haspopup="dialog"
                        aria-label={room.label + ' climate: ' + formatReading(reading)}
                        onClick={event => {
                          event.currentTarget.focus();
                          onOpenClimate(device.entity_id);
                        }}
                        className="flex h-full w-full items-center justify-start p-0 focus-visible:outline-none group">
                        <span className="inline-flex items-center gap-0.5 whitespace-nowrap rounded-md border border-white/[0.14] bg-[#161921] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-[#F4F6F9] group-hover:bg-[#1E222D] group-focus-visible:ring-2 group-focus-visible:ring-[#38BDF8]">
                          <Thermometer size={9} strokeWidth={1.5} aria-hidden="true" />{text}
                        </span>
                      </button>
                    </foreignObject>
                  );
                })}
              </g>
            );
          })}
        </svg>

        {lightMode === 'lights' && selectedLightEntry && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-[#161921] px-3 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{
                  backgroundColor:
                    selectedLightEntry.light.state === 'on'
                      ? rgbStr(selectedLightEntry.light.rgb) || '#F5A623'
                      : '#5B6272',
                }}
              />
              <span className="truncate font-medium text-[#F4F6F9]">{selectedLightEntry.light.name}</span>
              <span className="text-[#9097A6]">
                · {selectedLightEntry.room.name} ·{' '}
                {selectedLightEntry.light.state === 'on'
                  ? `On (${selectedLightEntry.light.brightness_pct}%)`
                  : 'Off'}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() =>
                  void toggleHueLight(selectedLightEntry.light.entity_id, selectedLightEntry.light.state !== 'on')
                }
                className="rounded-lg border border-white/[0.1] bg-[#1E222D] px-2.5 py-1 text-xs font-medium text-[#F4F6F9] hover:bg-[#272C3A] cursor-pointer"
              >
                {selectedLightEntry.light.state === 'on' ? 'Turn Off' : 'Turn On'}
              </button>
              <button
                type="button"
                onClick={() => setInspectedRoomId(selectedLightEntry.room.entity_id)}
                className="rounded-lg border border-white/[0.08] bg-[#101217] px-2.5 py-1 text-xs font-medium text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
              >
                Inspect Room
              </button>
              <button
                type="button"
                aria-label="Close selected light"
                onClick={() => setSelectedLightId(null)}
                className="rounded-lg p-1 text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Clean compact legend bar */}
        <div className="mt-2 pt-2.5 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 text-[11.5px] text-[#9097A6]">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-[#F5A623]" />
              {lightMode === 'lights' ? `${individualLights.length} Lights` : 'Room Groups'}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Radio className="w-3 h-3 text-[#38BDF8]" />
              AP-Upstairs
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Radio className="w-3 h-3 text-[#A78BFA]" />
              AP-Downstairs
            </span>
          </div>
          <span className="tabular-nums text-[#9097A6]">
            {aps.length} APs · {clients.length} Wi-Fi
          </span>
        </div>
      </div>
    </section>
  );
};
