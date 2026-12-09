import React from 'react';
import { ChevronRight, Lightbulb, Thermometer } from 'lucide-react';
import { useHivemind } from '../../lib/store';
import { climateRoomKey, formatReading, indoorReading } from './climate';
import type { ClimateDevice } from './climate';

function roomAccent(rgb?: [number, number, number] | null): string {
  if (Array.isArray(rgb) && rgb.length === 3) {
    return `rgb(${Number(rgb[0]) || 245}, ${Number(rgb[1]) || 166}, ${Number(rgb[2]) || 35})`;
  }
  return '#F5A623';
}

export const RoomsGrid: React.FC<{
  climateDevices?: ClimateDevice[];
  climateOnline?: boolean;
  onOpenClimate?: (entityId?: string) => void;
}> = ({ climateDevices = [], climateOnline = false, onOpenClimate }) => {
  const { unifi, toggleHueLight, setHueBrightness, setInspectedRoomId } = useHivemind();
  const hue = unifi?.hue;

  if (!hue?.available) {
    return (
      <div className="rounded-2xl border border-white/[0.07] bg-[#101217] p-5 text-[13px] text-[#9097A6]">
        Home Assistant Philips Hue bridge not configured. Connect it in System → Integrations.
      </div>
    );
  }

  const rooms = hue.rooms || [];

  return (
    <section aria-label="Lighting Rooms">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-[14px] font-semibold tracking-tight text-[#F4F6F9]">Rooms</h2>
        <span className="tabular-nums text-[12px] text-[#9097A6]">
          {rooms.filter(r => r.state === 'on').length} of {rooms.length} on
        </span>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {rooms.map(rm => {
          const isOn = rm.state === 'on';
          const bri = isOn ? (rm.brightness_pct ?? 1) : 0;
          const accent = roomAccent(rm.rgb);
          const unavail = Number(rm.lights_unavailable || 0);
          const roomKey = climateRoomKey(rm.name);
          const climateDev = roomKey
            ? climateDevices.find(d => climateRoomKey(d.room_id) === roomKey)
            : undefined;
          const reading = climateDev && climateOnline ? indoorReading(climateDev) : null;
          const climMode = climateDev?.state;
          const climTone =
            climMode === 'heat'
              ? 'border-amber-400/30 bg-amber-400/10 text-amber-200 hover:bg-amber-400/20'
              : climMode === 'cool'
                ? 'border-sky-400/30 bg-sky-400/10 text-sky-200 hover:bg-sky-400/20'
                : 'border-white/[0.08] bg-white/[0.04] text-[#C2C7D0] hover:bg-white/[0.08]';

          return (
            <div
              key={rm.entity_id}
              className={`group rounded-2xl border p-3.5 transition-colors duration-150 ${
                isOn
                  ? 'border-white/[0.12] bg-[#161921]'
                  : 'border-white/[0.06] bg-[#101217] hover:border-white/[0.11]'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => void toggleHueLight(rm.entity_id, !isOn)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
                  aria-label={`Toggle ${rm.name}`}
                >
                  <span
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl transition-colors"
                    style={{
                      backgroundColor: isOn ? `${accent}26` : 'rgba(255,255,255,0.04)',
                      color: isOn ? accent : '#9097A6',
                    }}
                  >
                    <Lightbulb className="h-4 w-4" strokeWidth={1.75} />
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-[13.5px] font-medium text-[#F4F6F9]">{rm.name}</div>
                    <div className="tabular-nums text-[12px] text-[#9097A6]">
                      {isOn ? `${bri}%` : 'Off'}
                      {unavail > 0 ? ` · ${unavail} off` : ''}
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setInspectedRoomId(rm.entity_id)}
                  aria-label={`Inspect ${rm.name}`}
                  className="flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[#9097A6] transition-colors hover:bg-white/[0.06] hover:text-[#F4F6F9]"
                >
                  <ChevronRight className="h-4 w-4" strokeWidth={1.75} />
                </button>
              </div>

              <div className="mt-3 flex items-center gap-2">
                <input
                  type="range"
                  min={1}
                  max={100}
                  value={isOn ? bri : 0}
                  style={{ ['--slider-fill' as string]: isOn ? accent : 'rgba(255,255,255,0.16)' }}
                  onChange={e => void setHueBrightness(rm.entity_id, Number(e.target.value), false)}
                  onPointerUp={e => void setHueBrightness(rm.entity_id, Number((e.target as HTMLInputElement).value), true)}
                  aria-label={`${rm.name} brightness`}
                  className="room-bar-slider min-w-0 flex-1"
                />
                {climateDev && onOpenClimate && (
                  <button
                    type="button"
                    onClick={() => onOpenClimate(climateDev.entity_id)}
                    aria-label={`${rm.name} climate: ${formatReading(reading)}`}
                    className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors ${climTone}`}
                  >
                    <Thermometer className="h-3 w-3" strokeWidth={1.6} aria-hidden="true" />
                    <span>{formatReading(reading)}</span>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
};
