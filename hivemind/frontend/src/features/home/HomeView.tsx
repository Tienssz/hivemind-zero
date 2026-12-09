import React, { useCallback, useRef, useState } from 'react';
import { Command, MessageSquare, Sparkles, Thermometer } from 'lucide-react';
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
  const { status, unifi, homeConfig, setActiveTab, setCommandPaletteOpen } = useHivemind();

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
