import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useHivemind } from '../lib/store';
import { formatTemp } from '../lib/locale';
import { lightStatusLabel } from '../lib/household-status';
import { useModalFocus } from './ui';
import { TriadMark } from './TriadMark';

function findStandByTrigger() {
  // A Quick Find result is removed when it opens StandBy.
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[data-standby-trigger]'))
    .find(button => button.getClientRects().length > 0);
}

export const AmbientOverlay: React.FC = () => {
  const { ambientOpen, setAmbientOpen, unifi, status, heartbeat, homeConfig } = useHivemind();
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus(ambientOpen, closeRef, findStandByTrigger);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    if (!ambientOpen) return;
    setNow(new Date());
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, [ambientOpen]);

  if (!ambientOpen) return null;

  const g = unifi?.hue?.guardian;
  const latest = heartbeat?.history?.[0]?.summary || 'No recent household update';
  const services = status?.services || [];
  const okCount = services.filter(s => s.ok).length;

  const metrics = [services.length ? `${okCount}/${services.length} services online` : 'Service status unavailable'];
  if (g?.temperature_c !== null && g?.temperature_c !== undefined) {
    metrics.push(`${formatTemp(g.temperature_c, homeConfig?.profile)} outside`, g.motion ? 'Motion detected' : 'Clear');
  }
  metrics.push(lightStatusLabel(unifi?.hue?.rooms));
  if (status?.power?.watts !== undefined) metrics.push(`${status.power.watts} W`);

  return (
    <dialog
      ref={dialogRef}
      aria-label="StandBy"
      onCancel={event => {
        event.preventDefault();
        setAmbientOpen(false);
      }}
      className="fixed inset-0 m-0 h-dvh w-screen max-h-none max-w-none overflow-y-auto bg-[#090A0D] p-0 text-inherit"
    >
      <div className="relative flex min-h-full flex-col items-center justify-center px-6 pb-6 pt-16 text-center select-none"
        onClick={() => setAmbientOpen(false)}>
        <button
          type="button"
          ref={closeRef}
          aria-label="Exit StandBy"
          className="absolute top-5 right-5 w-10 h-10 rounded-full bg-white/[0.06] hover:bg-white/[0.12] flex items-center justify-center text-[#9097A6] hover:text-[#F4F6F9] transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-[#38BDF8]"
        >
          <X className="w-5 h-5" strokeWidth={1.5} />
        </button>

        <div className="triad-breathe text-[#F4F6F9] mb-8">
          <TriadMark size={64} />
        </div>

        <div className="tabular-nums text-[64px] sm:text-[84px] font-semibold tracking-tight leading-none text-[#F4F6F9]">
          {now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
        </div>
        <div className="text-[14px] text-[#9097A6] mt-3">
          {now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}
        </div>

        <div className="mt-8 flex flex-wrap items-center justify-center gap-y-2 text-[13px] text-[#9097A6] tabular-nums">
          {metrics.map((m, i) => (
            <React.Fragment key={m}>
              {i > 0 && <span className="mx-2.5 text-[#5B6272]">·</span>}
              <span>{m}</span>
            </React.Fragment>
          ))}
        </div>

        <p className="mt-5 max-w-md text-[13px] text-[#9097A6]">{latest}</p>
        <span className="mt-10 text-[11px] uppercase tracking-widest text-[#9097A6]/80">
          Click anywhere or press Esc to return
        </span>
      </div>
    </dialog>
  );
};
