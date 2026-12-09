import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Cloud, CloudRain, CloudSnow, Command, MapPin, MessageSquare, Sparkles, Sun, Sunrise, Sunset, Thermometer } from 'lucide-react';
import { apiFetch } from '../../lib/api';
import type { WeatherSnapshot } from '../../lib/types';
import { lightStatusLabel } from '../../lib/household-status';
import { useHivemind } from '../../lib/store';
import { formatTemp } from '../../lib/locale';
import { SpatialBlueprint } from './SpatialBlueprint';
import { RoomsGrid } from './RoomsGrid';
import { TonightStrip } from './TonightStrip';
import { HouseholdPulse } from './HouseholdPulse';
import { RoomInspectorSheet } from './RoomInspectorSheet';
import { ClimateInspectorSheet } from './ClimateInspectorSheet';
import { useClimate } from './climate';

function getGreeting(): string {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

export const HomeView: React.FC = () => {
  const { status, unifi, homeConfig, setActiveTab, setSystemSubTab, setCommandPaletteOpen } = useHivemind();
  const [weather, setWeather] = useState<WeatherSnapshot | null>(null);

  useEffect(() => {
    let active = true;
    apiFetch<WeatherSnapshot>('/api/weather')
      .then(data => {
        if (active) setWeather(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [homeConfig?.profile?.latitude, homeConfig?.profile?.longitude, homeConfig?.profile?.country, homeConfig?.profile?.timezone]);

  const climate = useClimate();
  const [climateOpen, setClimateOpen] = useState(false);
  const [selectedClimate, setSelectedClimate] = useState('');
  const climateButton = useRef<HTMLButtonElement>(null);
  const climateFallbackFocus = useCallback(() => climateButton.current ?? undefined, []);
  function openClimate(id = '') {
    setSelectedClimate(id);
    setClimateOpen(true);
  }

  const g = unifi?.hue?.guardian;
  const okSvc = (status?.services || []).filter(s => s.ok).length;
  const totalSvc = (status?.services || []).length;

  const summaryBits: Array<{ text: string; tone?: string }> = [];
  if (g?.temperature_c !== null && g?.temperature_c !== undefined) {
    summaryBits.push({ text: `${formatTemp(g.temperature_c, homeConfig?.profile)} outside` });
    summaryBits.push({ text: g.motion ? 'Motion detected' : 'Backyard clear', tone: g.motion ? 'text-[#FF453A]' : undefined });
  }
  summaryBits.push({ text: lightStatusLabel(unifi?.hue?.rooms) });
  if (status?.power?.watts !== undefined) {
    summaryBits.push({ text: `${status.power.watts} W` });
  }
  if (totalSvc > 0) {
    summaryBits.push({
      text: `${okSvc}/${totalSvc} healthy`,
      tone: okSvc === totalSvc ? 'text-[#30D158]' : 'text-[#FF9F0A]',
    });
  }

  return (
    <div className="space-y-6">
      {/* Calm Glance Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[22px] sm:text-[26px] font-semibold tracking-tight text-[#F4F6F9]">
            {getGreeting()}
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-y-1 text-[13px] text-[#9097A6] tabular-nums">
            {summaryBits.map((b, i) => (
              <React.Fragment key={b.text}>
                {i > 0 && <span className="mx-2 text-[#9097A6]">·</span>}
                <span className={b.tone}>{b.text}</span>
              </React.Fragment>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button ref={climateButton} type="button" aria-haspopup="dialog" onClick={event => {
            event.currentTarget.focus();
            openClimate();
          }}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-white/[0.07] bg-[#161921] px-3 text-[12.5px] text-[#F4F6F9] transition-colors hover:bg-[#1E222D] focus-visible:outline-2 focus-visible:outline-[#38BDF8]">
            <Thermometer size={14} strokeWidth={1.5} aria-hidden="true" />
            Climate
          </button>
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#161921] border border-white/[0.07] text-[12.5px] text-[#9097A6] hover:text-[#F4F6F9] transition-colors cursor-pointer"
          >
            <Command className="w-3.5 h-3.5" />
            <span>Commands</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('ask')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1E222D] border border-white/[0.09] text-[12.5px] font-medium text-[#F4F6F9] hover:bg-white/[0.12] transition-colors cursor-pointer"
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span>Ask</span>
          </button>
        </div>
      </div>

      {/* Local Weather & Solar Horizon */}
      {weather && (
        <div className="rounded-2xl bg-[#101217] border border-white/[0.07] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 min-w-0">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-sky-400/10 text-[#38BDF8] shrink-0">
              {weather.icon === 'rain' || weather.icon === 'storm' ? (
                <CloudRain className="w-4 h-4" />
              ) : weather.icon === 'snow' ? (
                <CloudSnow className="w-4 h-4" />
              ) : weather.icon === 'sun' ? (
                <Sun className="w-4 h-4 text-amber-300" />
              ) : (
                <Cloud className="w-4 h-4" />
              )}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-[13px]">
                <span className="font-semibold text-[#F4F6F9] tabular-nums">
                  {weather.temperature_c != null ? formatTemp(weather.temperature_c, homeConfig?.profile) : 'Weather unavailable'}
                </span>
                <span className="text-[#C2C7D0]">{weather.condition}</span>
                {weather.today?.high_c != null && weather.today?.low_c != null && (
                  <span className="text-[12px] text-[#9097A6] tabular-nums">
                    H {formatTemp(weather.today.high_c, homeConfig?.profile)} · L {formatTemp(weather.today.low_c, homeConfig?.profile)}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[#9097A6]">
                <span className="inline-flex items-center gap-1">
                  <MapPin className="w-3 h-3" />
                  {weather.location_name}
                </span>
                {weather.location_is_default && (
                  <button
                    type="button"
                    onClick={() => {
                      setSystemSubTab('preferences');
                      setActiveTab('system');
                    }}
                    className="text-[#38BDF8] hover:underline cursor-pointer"
                  >
                    Set your city
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-[12px] text-[#C2C7D0] tabular-nums">
            <span className="inline-flex items-center gap-1.5" title="Sunrise today">
              <Sunrise className="w-3.5 h-3.5 text-amber-300" />
              <span>{weather.today?.sunrise || '--:--'}</span>
            </span>
            <span className="inline-flex items-center gap-1.5" title="Sunset today">
              <Sunset className="w-3.5 h-3.5 text-orange-400" />
              <span>{weather.today?.sunset || '--:--'}</span>
            </span>
            <span className="rounded-full border border-white/[0.08] bg-[#161921] px-2.5 py-0.5 text-[11px] text-[#9097A6]">
              {weather.sun_state === 'above_horizon' ? 'Daylight' : 'Night'}
            </span>
          </div>
        </div>
      )}

      {/* Spatial Architecture Hero */}
      <SpatialBlueprint
        climateDevices={climate.snapshot?.items ?? []}
        climateOnline={climate.snapshot?.available === true}
        onOpenClimate={openClimate}
      />

      {/* Calm Room Tiles */}
      <RoomsGrid
        climateDevices={climate.snapshot?.items ?? []}
        climateOnline={climate.snapshot?.available === true}
        onOpenClimate={openClimate}
      />

      {/* Shared Household Pulse */}
      <HouseholdPulse />

      {/* Editorial Tonight Strip */}
      <TonightStrip />

      {/* Subtle Quick Hint */}
      <div className="flex items-center justify-center gap-2 py-1 text-[11.5px] text-[#9097A6]">
        <Sparkles className="w-3 h-3" />
        <span>Click any room chevron or map pin to adjust warmth, color, scenes, or stairwell floors.</span>
      </div>

      <RoomInspectorSheet />
      <ClimateInspectorSheet
        open={climateOpen}
        onClose={() => setClimateOpen(false)}
        selected={selectedClimate}
        onSelect={setSelectedClimate}
        climate={climate}
        fallbackFocus={climateFallbackFocus}
      />
    </div>
  );
};
