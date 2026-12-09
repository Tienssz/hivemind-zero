import React, { lazy, Suspense, useEffect, useState } from 'react';
import { AlertTriangle, Palette, Power, Sliders, Sparkles, Sun, Thermometer, Wand2 } from 'lucide-react';
import { useHivemind } from '../../lib/store';
import { Sheet } from '../../components/ui';
import { RoomSceneBrowser } from './RoomSceneBrowser';

const SceneStudio = lazy(() => import('../scenes/SceneStudio'));

type SheetTab = 'controls' | 'scenes' | 'studio';

const KELVIN_PRESETS = [
  { label: 'Warm', kelvin: 2200 },
  { label: 'Soft', kelvin: 2700 },
  { label: 'Neutral', kelvin: 4000 },
  { label: 'Daylight', kelvin: 6500 },
];

const COLOR_SWATCHES: Array<{ label: string; hex: string; rgb: [number, number, number] }> = [
  { label: 'Amber', hex: '#F5A623', rgb: [255, 166, 35] },
  { label: 'Coral', hex: '#FB7185', rgb: [251, 113, 133] },
  { label: 'Rose', hex: '#E879F9', rgb: [232, 121, 249] },
  { label: 'Violet', hex: '#A855F7', rgb: [168, 85, 247] },
  { label: 'Sky', hex: '#38BDF8', rgb: [56, 189, 248] },
  { label: 'Mint', hex: '#34D399', rgb: [52, 211, 153] },
];

function rgbToHex(rgb?: [number, number, number] | null): string {
  if (!Array.isArray(rgb) || rgb.length !== 3) return '#F5A623';
  return '#' + rgb.map(v => Math.max(0, Math.min(255, Number(v) || 0)).toString(16).padStart(2, '0')).join('');
}

function rgbDist(a: [number, number, number], b: [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function getReadableText(rgb?: [number, number, number] | null): string {
  if (!Array.isArray(rgb) || rgb.length !== 3) return '#090A0D';
  const lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  return lum > 0.55 ? '#090A0D' : '#F4F6F9';
}

export const RoomInspectorSheet: React.FC = () => {
  const {
    unifi,
    inspectedRoomId,
    setInspectedRoomId,
    toggleHueLight,
    toggleHueLights,
    setHueBrightness,
    setHueKelvin,
    setHueRgb,
    activateHueScene,
    refreshHueOnly,
    activeSceneByRoom,
  } = useHivemind();

  const rooms = unifi?.hue?.rooms || [];
  const room = rooms.find(r => r.entity_id === inspectedRoomId) || null;
  const stairs = unifi?.hue?.stairs || [];
  const [tab, setTab] = useState<SheetTab>('controls');

  useEffect(() => {
    setTab('controls');
  }, [inspectedRoomId]);

  const isOn = room?.state === 'on';
  const bri = isOn ? (room?.brightness_pct ?? 1) : 0;
  const supportsColor = Boolean(room?.supported_color_modes?.some(m => m === 'xy' || m === 'hs' || m === 'rgb'));
  const unavail = Number(room?.lights_unavailable || 0);
  const total = Number(room?.lights_total || 0);
  const activeScene = room ? activeSceneByRoom[room.entity_id] : undefined;
  const isHallway = room?.entity_id === 'light.hallway_hallway';

  const hasRgb = Boolean(isOn && Array.isArray(room?.rgb) && room!.rgb.length === 3);
  const activeColor = hasRgb ? `rgb(${room!.rgb![0]}, ${room!.rgb![1]}, ${room!.rgb![2]})` : '#F5A623';
  const btnTextColor = hasRgb ? getReadableText(room!.rgb) : '#090A0D';
  const inKelvinMode = Boolean(isOn && room?.color_mode === 'color_temp');
  const currentKelvin = inKelvinMode ? (room?.color_temp_kelvin ?? 0) : 0;
  const nearestKelvinPreset = KELVIN_PRESETS.reduce((nearest, preset) =>
    Math.abs(currentKelvin - preset.kelvin) < Math.abs(currentKelvin - nearest.kelvin) ? preset : nearest,
  );
  const activeKelvin =
    inKelvinMode && Math.abs(currentKelvin - nearestKelvinPreset.kelvin) <= 250 ? nearestKelvinPreset.kelvin : null;

  return (
    <Sheet
      open={Boolean(room)}
      onClose={() => {
        setTab('controls');
        setInspectedRoomId(null);
      }}
      title={room?.name || 'Room'}
      subtitle={room ? `${isOn ? `On · ${bri}%` : 'Off'}${total ? ` · ${total} bulbs` : ''}` : undefined}
    >
      {room && (
        <div className="space-y-5">
          {/* Sleek 3-Tab Switcher */}
          <div className="grid grid-cols-3 gap-1 rounded-xl border border-white/[0.08] bg-[#090A0D] p-1" role="tablist" aria-label="Room sections">
            {([
              { id: 'controls', label: 'Controls', icon: <Sliders size={13} aria-hidden="true" /> },
              { id: 'scenes', label: `Hue Scenes${room.scenes?.length ? ` (${room.scenes.length})` : ''}`, icon: <Palette size={13} aria-hidden="true" /> },
              { id: 'studio', label: 'Scene Studio', icon: <Wand2 size={13} aria-hidden="true" /> },
            ] as const).map(item => {
              const selected = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setTab(item.id)}
                  className={'flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors cursor-pointer '
                    + (selected
                      ? item.id === 'studio'
                        ? 'bg-[#211C15] text-[#F8BD59] border border-[#F5A623]/35'
                        : 'bg-[#1E222D] text-[#F4F6F9]'
                      : 'text-[#9097A6] hover:text-[#F4F6F9]')}
                >
                  {item.icon}
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>

          {tab === 'controls' && (
            <div className="space-y-6">
              {/* Power Switch */}
              <div className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-[#161921] p-4">
                <div>
                  <div className="text-[14px] font-medium text-[#F4F6F9]">Power</div>
                  <div className="tabular-nums text-[12px] text-[#9097A6]">
                    {isOn ? `Active at ${bri}% brightness` : 'All bulbs off'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void toggleHueLight(room.entity_id, !isOn)}
                  style={isOn ? { backgroundColor: activeColor, color: btnTextColor } : undefined}
                  className={`inline-flex cursor-pointer items-center gap-2 rounded-lg px-4 py-2 text-[13px] font-medium transition-colors ${
                    isOn ? 'hover:opacity-90' : 'bg-[#1E222D] text-[#F4F6F9] hover:bg-white/[0.12]'
                  }`}
                >
                  <Power className="h-4 w-4" strokeWidth={1.75} />
                  <span>{isOn ? 'Turn Off' : 'Turn On'}</span>
                </button>
              </div>

              {unavail > 0 && (
                <div className="flex items-center gap-2.5 rounded-xl border border-[#FF9F0A]/25 bg-[#FF9F0A]/10 px-3.5 py-2.5 text-[12.5px] text-[#FF9F0A]">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>
                    {unavail === total
                      ? 'All bulbs unreachable — physical wall switch is likely off.'
                      : `${unavail} of ${total} bulbs unreachable.`}
                  </span>
                </div>
              )}

              {/* Tactile Brightness Scrub Bar */}
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-medium uppercase tracking-wider text-[#9097A6]">
                    <Sun className="h-3.5 w-3.5" />
                    Brightness
                  </span>
                  <span className="tabular-nums text-[14px] font-semibold text-[#F4F6F9]">
                    {isOn ? `${bri}%` : 'Off'}
                  </span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={100}
                  value={isOn ? bri : 50}
                  style={{ ['--slider-fill' as string]: activeColor }}
                  onChange={e => void setHueBrightness(room.entity_id, Number(e.target.value), false)}
                  onPointerUp={e => void setHueBrightness(room.entity_id, Number((e.target as HTMLInputElement).value), true)}
                  className="hivemind-slider"
                  aria-label={`${room.name} brightness`}
                />
              </div>

              {/* Warmth Presets */}
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-medium uppercase tracking-wider text-[#9097A6]">
                    <Thermometer className="h-3.5 w-3.5" />
                    Warmth
                  </span>
                  {inKelvinMode && room.color_temp_kelvin ? (
                    <span className="tabular-nums text-[12px] text-[#9097A6]">{room.color_temp_kelvin}K</span>
                  ) : null}
                </div>
                <div className="grid grid-cols-4 gap-2">
                  {KELVIN_PRESETS.map(k => {
                    const active = activeKelvin === k.kelvin;
                    return (
                      <button
                        key={k.kelvin}
                        type="button"
                        aria-pressed={active}
                        onClick={() => void setHueKelvin(room.entity_id, k.kelvin)}
                        className={`cursor-pointer rounded-lg border px-2 py-2 text-center transition-colors ${
                          active
                            ? 'border-[#F5A623]/70 bg-[#1E222D] text-[#F4F6F9]'
                            : 'border-white/[0.07] bg-[#161921] text-[#9097A6] hover:bg-[#1E222D]'
                        }`}
                      >
                        <div className="text-[12px] font-medium">{k.label}</div>
                        <div className="tabular-nums text-[10.5px] text-[#9097A6]">{k.kelvin}K</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Color Swatches */}
              {supportsColor && (
                <div>
                  <div className="mb-2 text-[12px] font-medium uppercase tracking-wider text-[#9097A6]">Color</div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    {COLOR_SWATCHES.map(sw => {
                      const selected =
                        isOn
                        && room.color_mode === 'xy'
                        && Array.isArray(room.rgb)
                        && rgbDist(room.rgb, sw.rgb) <= 55;
                      return (
                        <button
                          key={sw.label}
                          type="button"
                          title={sw.label}
                          aria-label={sw.label}
                          onClick={() => void setHueRgb(room.entity_id, sw.rgb)}
                          style={{ backgroundColor: sw.hex }}
                          className={`h-8 w-8 cursor-pointer rounded-full border-2 border-[#090A0D] transition-transform ${
                            selected ? 'scale-105 ring-2 ring-[#F4F6F9]' : 'ring-1 ring-white/20 hover:scale-105'
                          }`}
                        />
                      );
                    })}
                    <label
                      className="relative h-8 w-8 cursor-pointer overflow-hidden rounded-full border border-white/25 transition-transform hover:scale-105"
                      title="Custom color"
                    >
                      <input
                        type="color"
                        value={rgbToHex(room.rgb)}
                        onChange={e => {
                          const hex = e.target.value;
                          const rgb: [number, number, number] = [
                            parseInt(hex.slice(1, 3), 16),
                            parseInt(hex.slice(3, 5), 16),
                            parseInt(hex.slice(5, 7), 16),
                          ];
                          void setHueRgb(room.entity_id, rgb);
                        }}
                        className="absolute inset-0 -m-1 h-10 w-10 cursor-pointer opacity-0"
                      />
                      <span
                        className="block h-full w-full"
                        style={{ background: 'conic-gradient(#FB7185, #F5A623, #34D399, #38BDF8, #A855F7, #FB7185)' }}
                      />
                    </label>
                  </div>
                </div>
              )}

              {/* Stairwell Floors */}
              {isHallway && stairs.length > 0 && (
                <div>
                  <div className="mb-2 text-[12px] font-medium uppercase tracking-wider text-[#9097A6]">
                    Stairwell Floors
                  </div>
                  <div className="space-y-2">
                    {stairs.map(st => {
                      const stOn = st.state === 'on';
                      return (
                        <div
                          key={st.id}
                          className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-[#161921] px-3.5 py-2.5"
                        >
                          <div>
                            <div className="text-[13px] font-medium text-[#F4F6F9]">{st.label}</div>
                            <div className="tabular-nums text-[11.5px] text-[#9097A6]">
                              {stOn ? `On · ${st.brightness_pct ?? 1}%` : 'Off'}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => void toggleHueLights(st.entity_ids, !stOn)}
                            className={`cursor-pointer rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors ${
                              stOn
                                ? 'border border-[#F5A623]/40 bg-[#F5A623]/20 text-[#F5A623]'
                                : 'bg-[#1E222D] text-[#9097A6] hover:text-[#F4F6F9]'
                            }`}
                          >
                            {stOn ? 'Turn Off' : 'Turn On'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Quick Scene Strip */}
              {room.scenes?.length ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-medium uppercase tracking-wider text-[#9097A6]">
                      <Sparkles className="size-3.5" aria-hidden="true" /> Quick scenes
                    </span>
                    <button
                      type="button"
                      onClick={() => setTab('scenes')}
                      className="text-xs font-medium text-[#C2C7D0] hover:text-white cursor-pointer"
                    >
                      View all ({room.scenes.length})
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {room.scenes.slice(0, 4).map(sc => {
                      const isActive = activeScene === sc.name && isOn;
                      return (
                        <button
                          key={sc.entity_id}
                          type="button"
                          onClick={() => void activateHueScene(room.entity_id, sc.entity_id, sc.name)}
                          className={'min-h-10 cursor-pointer truncate rounded-xl border px-3 py-2 text-left text-[12.5px] font-medium transition-colors '
                            + (isActive
                              ? 'border-[#F5A623]/60 bg-[#1E222D] text-[#F4F6F9]'
                              : 'border-white/[0.07] bg-[#161921] text-[#9097A6] hover:border-white/[0.14] hover:text-[#F4F6F9]')}
                        >
                          {sc.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          )}

          {tab === 'scenes' && (
            <RoomSceneBrowser
              key={room.entity_id}
              room={room}
              activeScene={activeScene}
              onClose={() => setTab('controls')}
              apply={activateHueScene}
              refresh={refreshHueOnly}
            />
          )}

          {tab === 'studio' && (
            <Suspense fallback={<p role="status" className="text-xs text-[#BAC1CF]">Opening Scene Designer…</p>}>
              <SceneStudio
                key={room.entity_id}
                roomId={room.entity_id}
                roomName={room.name}
                onClose={() => setTab('controls')}
                onApplied={() => {
                  void refreshHueOnly();
                }}
              />
            </Suspense>
          )}
        </div>
      )}
    </Sheet>
  );
};
