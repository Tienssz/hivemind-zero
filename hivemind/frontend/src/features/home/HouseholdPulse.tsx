import React, { useCallback, useEffect, useState } from 'react';
import { Calendar, Gamepad2, Music2, Settings2 } from 'lucide-react';
import { apiFetch } from '../../lib/api';
import { pollWhileVisible } from '../../lib/visible-poll';
import { useHivemind } from '../../lib/store';

interface SharedSteamInfo {
  persona_name?: string | null;
  online_state?: string;
  playing_game?: string | null;
}

interface SharedMemberFeed {
  id: string;
  name: string;
  role: string;
  accent: string;
  presence?: string | null;
  steam?: SharedSteamInfo | null;
  spotify_track?: string | null;
  shared_providers: string[];
  cinemind_profile?: string;
}

interface SharedCalendarEvent {
  summary: string;
  start: string;
  end?: string | null;
  location?: string;
  all_day?: boolean;
  member_id: string;
  member_name: string;
  accent: string;
}

interface SharedFeedResponse {
  members: SharedMemberFeed[];
  upcoming_events: SharedCalendarEvent[];
}

function fmtEventTime(iso: string, allDay?: boolean): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const now = new Date();
  const sameDay = dt.toDateString() === now.toDateString();
  const tmr = new Date(now);
  tmr.setDate(tmr.getDate() + 1);
  const dayLabel = sameDay
    ? 'Today'
    : dt.toDateString() === tmr.toDateString()
      ? 'Tomorrow'
      : dt.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  if (allDay) return `${dayLabel} · All day`;
  const timeStr = dt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return `${dayLabel} · ${timeStr}`;
}

export const HouseholdPulse: React.FC = () => {
  const { setActiveTab, setSystemSubTab, cinemind, homeConfig } = useHivemind();
  const [feed, setFeed] = useState<SharedFeedResponse | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await apiFetch<SharedFeedResponse>('/api/household/shared-feed', { signal, cache: 'no-store' });
      if (!signal?.aborted) setFeed(res);
    } catch {
      // Quietly omit strip if offline
    }
  }, []);

  useEffect(() => {
    void load();
    return pollWhileVisible(signal => load(signal), () => false, 60000);
  }, [load]);

  if (!feed || !feed.members.length) return null;

  return (
    <section className="rounded-2xl bg-[#101217] border border-white/[0.07] p-4 sm:p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[13px] font-semibold uppercase tracking-wider text-[#9097A6]">
            Household
          </h2>
        </div>
        <button
          type="button"
          onClick={() => {
            setSystemSubTab('integrations');
            setActiveTab('system');
          }}
          className="inline-flex items-center gap-1.5 text-[12px] text-[#9097A6] hover:text-[#F4F6F9] transition-colors cursor-pointer"
        >
          <Settings2 className="w-3.5 h-3.5" />
          <span>Family &amp; Accounts</span>
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {feed.members.map(m => {
          const presenceLabel =
            m.presence === 'home' ? 'Home' : m.presence === 'not_home' ? 'Away' : null;
          return (
            <div
              key={m.id}
              className="rounded-xl border border-white/[0.07] bg-[#161921]/80 px-3.5 py-3 flex items-start gap-3"
            >
              <span
                className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[11px] font-bold text-[#090A0D] mt-0.5"
                style={{ backgroundColor: m.accent || '#38BDF8' }}
              >
                {m.name.slice(0, 2).toUpperCase()}
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[13.5px] font-semibold text-[#F4F6F9]">{m.name}</span>
                  {presenceLabel && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                        presenceLabel === 'Home'
                          ? 'bg-emerald-400/15 text-emerald-300'
                          : 'bg-white/[0.06] text-[#9097A6]'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          presenceLabel === 'Home' ? 'bg-emerald-400' : 'bg-[#64748B]'
                        }`}
                      />
                      {presenceLabel}
                    </span>
                  )}
                </div>

                {m.steam && (
                  <p className="flex items-center gap-1.5 truncate text-[11.5px] text-sky-300">
                    <Gamepad2 className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">
                      {m.steam.playing_game
                        ? `Playing ${m.steam.playing_game}`
                        : `Steam · ${m.steam.online_state || 'offline'}`}
                    </span>
                  </p>
                )}

                {m.spotify_track && (
                  <p className="flex items-center gap-1.5 truncate text-[11.5px] text-emerald-300">
                    <Music2 className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{m.spotify_track}</span>
                  </p>
                )}

                {!m.steam && !m.spotify_track && (
                  <p className="text-[11.5px] text-[#9097A6]">
                    {m.shared_providers.length
                      ? `Sharing ${m.shared_providers.length} integration${m.shared_providers.length > 1 ? 's' : ''}`
                      : (cinemind?.available || !homeConfig?.blank_slate_mode) && m.cinemind_profile
                        ? `${m.role} · CineMind: ${m.cinemind_profile}`
                        : m.role}
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {feed.upcoming_events.length > 0 && (
        <div className="border-t border-white/[0.06] pt-3 space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#9097A6]">
            <Calendar className="w-3.5 h-3.5 text-sky-400" />
            <span>Shared Upcoming</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {feed.upcoming_events.slice(0, 4).map((ev, i) => (
              <div
                key={`${ev.member_id}-${ev.start}-${i}`}
                className="flex items-center justify-between gap-3 rounded-lg bg-[#090A0D] border border-white/[0.06] px-3 py-2 text-[12px]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: ev.accent || '#38BDF8' }}
                  />
                  <span className="truncate font-medium text-[#F4F6F9]">{ev.summary}</span>
                </div>
                <span className="shrink-0 text-[11px] tabular-nums text-[#9097A6]">
                  {ev.member_name} · {fmtEventTime(ev.start, ev.all_day)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
