import React, { useState } from 'react';
import { ArrowUpRight, Camera, Film, Play, Wifi } from 'lucide-react';
import { useHivemind } from '../../lib/store';
import { apiJson, getHostIp } from '../../lib/api';

export const TonightStrip: React.FC = () => {
  const {
    status,
    homeConfig,
    unifi,
    cameras,
    cinemind,
    refreshHueOnly,
    setActiveTab,
    setSystemSubTab,
    showToast,
  } = useHivemind();

  const [movieNightPreview, setMovieNightPreview] = useState<{
    dryRun: boolean;
    scene: string;
    picks: Array<{ title: string; name?: string; year?: number | string; rating?: number; reason?: string; url?: string }>;
  } | null>(null);
  const [busyMovie, setBusyMovie] = useState(false);

  const cmUrl = cinemind?.cinemind_url || `http://${getHostIp(status?.host_ip)}:7314`;
  const cw = cinemind?.continue_watching || [];
  const activePicks =
    movieNightPreview?.picks ||
    cinemind?.picks ||
    cinemind?.three_picks ||
    cinemind?.mutual_picks ||
    [];

  const g2 = cameras?.go2rtc;
  const goOnline = Boolean(g2?.online);
  const streamCount = Object.keys(g2?.streams || {}).length + (cameras?.ha_cameras || []).length;
  const sm = unifi?.summary;
  const blankSlate = Boolean(homeConfig?.blank_slate_mode);
  const showCineMind = Boolean(cinemind?.available || !blankSlate);
  const showCameras = Boolean(goOnline || streamCount > 0 || !blankSlate);
  const showWifi = Boolean(unifi?.connected || !blankSlate);

  const triggerMovieNight = async (dryRun: boolean) => {
    setBusyMovie(true);
    try {
      const res = await apiJson<{
        ok: boolean;
        dry_run?: boolean;
        scene_activated?: string;
        scene_entity_id?: string;
        picks?: typeof activePicks;
        three_picks?: typeof activePicks;
      }>('/api/household/movie-night', 'POST', { dry_run: dryRun });

      const picks = res.picks || res.three_picks || [];
      const scene = res.scene_activated || res.scene_entity_id || 'Living Room scene';
      setMovieNightPreview({ dryRun, scene, picks });
      showToast(dryRun ? 'Movie Night preview ready' : 'Movie Night active', 'ok');
      if (!dryRun) {
        window.setTimeout(() => void refreshHueOnly(), 900);
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Movie Night request failed', 'bad');
    } finally {
      setBusyMovie(false);
    }
  };

  if (!showCineMind && !showCameras && !showWifi) return null;

  const hasRight = showCameras || showWifi;
  return (
    <section className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
      {/* CineMind & Movie Night */}
      {showCineMind && (
      <div className={`${hasRight ? 'lg:col-span-7' : 'lg:col-span-12'} rounded-2xl bg-[#101217] border border-white/[0.07] p-4 sm:p-5`}>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <div className="flex items-center gap-2">
            <Film className="w-4 h-4 text-[#9097A6]" strokeWidth={1.6} />
            <h2 className="text-[14px] font-semibold text-[#F4F6F9]">Tonight · CineMind</h2>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busyMovie}
              onClick={() => void triggerMovieNight(true)}
              className="px-2.5 py-1 rounded-lg text-[12px] font-medium bg-[#161921] border border-white/[0.08] text-[#9097A6] hover:text-[#F4F6F9] transition-colors cursor-pointer disabled:opacity-50"
            >
              Preview
            </button>
            <button
              type="button"
              disabled={busyMovie}
              onClick={() => void triggerMovieNight(false)}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-[12px] font-medium bg-[#F4F6F9] text-[#090A0D] hover:bg-white transition-colors cursor-pointer disabled:opacity-50"
            >
              <Play className="w-3 h-3" fill="currentColor" />
              <span>Movie Night</span>
            </button>
          </div>
        </div>

        {movieNightPreview && (
          <div className="mb-3 px-3 py-2 rounded-lg bg-[#161921] border border-white/[0.07] text-[12px] text-[#9097A6] flex items-center justify-between gap-2">
            <span className="truncate">
              {movieNightPreview.dryRun ? 'Preview scene: ' : 'Activated scene: '}
              <span className="text-[#F4F6F9] font-medium">
                {movieNightPreview.scene.replace('scene.living_room_living_room_', '').replace(/_/g, ' ')}
              </span>
            </span>
            <span className="text-[11px] uppercase tracking-wider text-[#9097A6] shrink-0">
              {movieNightPreview.dryRun ? 'Dry Run' : 'Live'}
            </span>
          </div>
        )}

        {cw.length > 0 && (
          <div className="mb-4">
            {cw.slice(0, 1).map(item => (
              <a
                key={item.key || item.title}
                href={item.url || cmUrl}
                target="_blank"
                rel="noreferrer"
                className="block p-3.5 rounded-xl bg-[#161921] border border-white/[0.07] hover:border-white/[0.15] transition-colors"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[11px] uppercase tracking-wider text-[#9097A6]">
                      Continue Watching · {item.profile || 'Together'}
                    </div>
                    <div className="text-[14px] font-medium text-[#F4F6F9] line-clamp-2 mt-0.5 leading-snug">
                      {item.title}
                    </div>
                  </div>
                  <span className="tabular-nums text-[12px] text-[#9097A6] shrink-0 mt-0.5">
                    {item.minutes_left !== undefined ? `${item.minutes_left}m left` : ''}
                  </span>
                </div>
                {item.pct_watched !== undefined && (
                  <div className="mt-2.5 h-1 rounded-full bg-white/[0.08] overflow-hidden">
                    <div className="h-full bg-[#F4F6F9] rounded-full" style={{ width: `${Math.min(100, item.pct_watched)}%` }} />
                  </div>
                )}
              </a>
            ))}
          </div>
        )}

        {activePicks.length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            {activePicks.slice(0, 3).map(p => (
              <a
                key={p.title || p.name}
                href={p.url || cmUrl}
                target="_blank"
                rel="noreferrer"
                className="p-3 rounded-xl bg-[#161921] border border-white/[0.06] hover:border-white/[0.15] transition-colors flex flex-col justify-between gap-1"
              >
                <div className="text-[13px] font-medium text-[#F4F6F9] leading-snug">{p.title || p.name}</div>
                <div className="tabular-nums text-[11.5px] text-[#9097A6]">
                  {[p.year, p.rating ? `${Number(p.rating).toFixed(1)} ★` : null].filter(Boolean).join(' · ')}
                </div>
              </a>
            ))}
          </div>
        ) : (
          <div className="text-[12.5px] text-[#9097A6]">Open CineMind to browse recommendations.</div>
        )}

        <div className="mt-3 flex justify-end">
          <a
            href={cmUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[12px] text-[#9097A6] hover:text-[#F4F6F9] transition-colors"
          >
            <span>Open CineMind</span>
            <ArrowUpRight className="w-3.5 h-3.5" />
          </a>
        </div>
      </div>

      )}

      {/* Cameras & Network Glance — natural compact height */}
      {hasRight && (
      <div className={`${showCineMind ? 'lg:col-span-5' : 'lg:col-span-12'} space-y-4`}>
        {showCameras && (
        <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-4 sm:p-5">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Camera className="w-4 h-4 text-[#9097A6]" strokeWidth={1.6} />
              <h2 className="text-[14px] font-semibold text-[#F4F6F9]">Cameras &amp; Entry</h2>
            </div>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-[#9097A6]">
              <span className={`w-1.5 h-1.5 rounded-full ${goOnline ? 'bg-[#30D158]' : 'bg-[#FF453A]'}`} />
              {!g2 ? 'Status unavailable' : !goOnline ? 'Offline' : g2.version ? `go2rtc v${g2.version}` : 'Online'}
            </span>
          </div>

          <div className="p-3 rounded-xl bg-[#161921] border border-white/[0.06] text-[12.5px] text-[#9097A6]">
            {streamCount > 0 ? (
              <span>{streamCount} configured camera source{streamCount === 1 ? '' : 's'}.</span>
            ) : (
              <span>{!g2 ? 'Camera details are unavailable.' : goOnline ? 'No camera sources reported.' : 'The streaming service isn’t reporting.'}</span>
            )}
          </div>
        </div>
        )}

        {showWifi && (
        <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-4 sm:p-5">
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <Wifi className="w-4 h-4 text-[#9097A6]" strokeWidth={1.6} />
              <span className="text-[13.5px] font-semibold text-[#F4F6F9]">
                {unifi?.wlans?.[0]?.name || status?.primary_ssid || 'Wi-Fi'}
              </span>
            </div>
            <span className="tabular-nums text-[12px] text-[#9097A6]">
              {sm
                ? `${sm.aps_online}/${sm.aps_total} APs · ${sm.clients_total} clients${sm.avg_signal !== null ? ` · ${sm.avg_signal} dBm` : ''}`
                : 'Checking...'}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              setSystemSubTab('network');
              setActiveTab('system');
            }}
            className="text-[12px] text-[#38BDF8] hover:underline cursor-pointer"
          >
            Open Wi-Fi radios &amp; client workbench →
          </button>
        </div>
        )}
      </div>
      )}
    </section>
  );
};
