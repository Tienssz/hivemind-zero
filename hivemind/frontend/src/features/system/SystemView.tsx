import React, { useId, useEffect, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Lightbulb,
  RefreshCw,
  RotateCw,
  Shield,
  Sliders,
  Terminal,
  Layers,
  Sparkles,
  Wifi,
} from 'lucide-react';
import { useHivemind } from '../../lib/store';
import { COUNTRY_PRESETS, currencySymbol, formatCurrency, formatTemp } from '../../lib/locale';
import type { HomeConfigResponse } from '../../lib/types';
import { apiFetch, apiJson, fmtUptime, getHostIp } from '../../lib/api';
import { pollWhileVisible } from '../../lib/visible-poll';
import { SegmentedTabs, SegmentPanel, Sheet, StatusDot } from '../../components/ui';

import { IncidentSummary } from './IncidentSummary';
import { IntegrationsHub } from './IntegrationsHub';
import { ReleasesPanel } from './ReleasesPanel';
import { OpsPanel } from './OpsPanel';

export const SystemView: React.FC = () => {
  const tabsId = useId();
  const {
    systemSubTab,
    setSystemSubTab,
    homeConfig,
    setHomeConfig,
    setSetupWizardOpen,
    setFloorBuilderOpen,
    status,
    householdSummary,
    unifi,
    cinemind,
    heartbeat,
    refreshStatus,
    refreshHouseholdSummary,
    refreshUnifi,
    refreshHeartbeat,
    showToast,
  } = useHivemind();

  const [rateInput, setRateInput] = useState('0.28');
  const [regionBusy, setRegionBusy] = useState(false);
  const [cityQuery, setCityQuery] = useState('');
  const [cityResults, setCityResults] = useState<Array<{
    name: string;
    label: string;
    country_code: string;
    latitude: number;
    longitude: number;
    timezone: string;
  }>>([]);
  const [citySearching, setCitySearching] = useState(false);
  useEffect(() => {
    if (status?.power?.eur_per_kwh) setRateInput(String(status.power.eur_per_kwh));
    else if (homeConfig?.profile?.kwh_price != null) setRateInput(String(homeConfig.profile.kwh_price));
  }, [status?.power?.eur_per_kwh, homeConfig?.profile?.kwh_price]);
  const prof = homeConfig?.profile;
  const curSym = currencySymbol(prof);

  const [apDraft, setApDraft] = useState<
    Record<string, { ht5: string; ch5: string; pw5: string; ch2: string; pw2: string }>
  >({});
  useEffect(() => {
    const aps = unifi?.aps || [];
    setApDraft(prev => {
      const next = { ...prev };
      aps.forEach(ap => {
        if (!next[ap.id]) {
          next[ap.id] = {
            ht5: ap.radios?.na?.ht_cfg || '80',
            ch5: ap.radios?.na?.channel_cfg || 'auto',
            pw5: ap.radios?.na?.tx_power_mode || 'high',
            ch2: ap.radios?.ng?.channel_cfg || 'auto',
            pw2: ap.radios?.ng?.tx_power_mode || 'medium',
          };
        }
      });
      return next;
    });
  }, [unifi?.aps]);

  const [authModal, setAuthModal] = useState<{ kind: 'oauth' | 'apikey' | 'ha' | 'tg' | 'ollama'; provider: string } | null>(null);
  const [authState, setAuthState] = useState<{ status?: string; auth_url?: string; user_code?: string; detail?: string }>({});
  const [authInput, setAuthInput] = useState('');
  const [authInput2, setAuthInput2] = useState('');

  useEffect(() => {
    if (!authModal || authModal.kind !== 'oauth') return;
    const provider = authModal.provider;
    return pollWhileVisible(
      signal => apiFetch<typeof authState>(`/api/auth/state/${encodeURIComponent(provider)}`, { signal }),
      d => {
        setAuthState(d);
        const finished = d.status === 'success' || d.status === 'error' || d.status === 'cancelled';
        if (finished) void refreshStatus(true);
        if (d.status === 'success') {
          showToast(`${provider} connected`, 'ok');
          setAuthModal(null);
        }
        return finished;
      },
      2000,
    );
  }, [authModal, refreshStatus, showToast]);

  const startOAuth = async (provider: string) => {
    setAuthInput('');
    setAuthState({ status: 'starting' });
    setAuthModal({ kind: 'oauth', provider });
    const d = await apiJson<typeof authState>('/api/auth/start', 'POST', { provider });
    setAuthState(d);
  };

  const showReleases = !homeConfig?.blank_slate_mode;
  useEffect(() => {
    if (!showReleases && systemSubTab === 'releases') {
      setSystemSubTab('health');
    }
  }, [showReleases, systemSubTab, setSystemSubTab]);

  const services = status?.services || [];
  const docker = status?.docker || [];
  const l2 = status?.layers?.layer2_status || {};
  const hostIp = getHostIp(status?.host_ip);

  const gpu = status?.gpu;
  const ram = status?.ram;
  const ramPct = ram?.percent ?? ram?.pct;
  const gpuHasReading = [gpu?.temp_c, gpu?.mem_used_mb, gpu?.mem_total_mb, gpu?.util_pct].some(value => value != null);
  const ramHasReading = [ram?.used_gb, ram?.total_gb, ramPct].some(value => value != null);
  const estMonthly = status?.power?.est_eur_month ?? status?.power?.monthly_est_eur;
  const tsReady = Boolean(status?.tailscale?.ready || (status?.tailscale?.ips && status.tailscale.ips.length > 0));
  const tsLabel =
    status?.tailscale?.ips?.[0] ||
    (status?.tailscale?.state === 'NeedsLogin' ? 'Needs sign-in' : status?.tailscale?.state) ||
    'Disconnected';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[#F4F6F9]">System</h1>
          <p className="text-[13px] text-[#9097A6] mt-0.5">
            Hardware telemetry, UniFi network tuning, AI engines, and server endpoints.
          </p>
        </div>

        <SegmentedTabs
          id={tabsId}
          label="System sections"
          value={systemSubTab}
          onChange={setSystemSubTab}
          options={[
            { value: 'health', label: 'Health' },
            { value: 'network', label: 'Network' },
            { value: 'integrations', label: 'Integrations' },
            ...(showReleases ? [{ value: 'releases' as const, label: 'Releases' }] : []),
            { value: 'preferences', label: 'Endpoints' },
          ]}
        />
      </div>

      {/* HEALTH */}
      <SegmentPanel group={tabsId} name="health" active={systemSubTab === 'health'}>{() => (
        <div className="space-y-5">
          <IncidentSummary />
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5">
              <div className="text-[12px] text-[#9097A6]">Power &amp; Monthly Cost</div>
              <div className="tabular-nums text-[26px] font-semibold text-[#F4F6F9] mt-1">
                {status?.power?.watts != null ? `${status.power.watts} W` : 'Unavailable'}
              </div>
              <div className="tabular-nums text-[12.5px] text-[#9097A6] mt-0.5">
                {estMonthly != null ? `Est. ${formatCurrency(Number(estMonthly), prof, 2)}/mo` : 'No cost estimate'}
                {status?.power?.source ? ` (${status.power.source})` : ''}
              </div>
              <div className="mt-3 flex items-center gap-2">
                <input
                  value={rateInput}
                  onChange={e => setRateInput(e.target.value)}
                  aria-label={`${prof?.currency || 'EUR'} per kWh`}
                  className="w-20 px-2.5 py-1 rounded-lg bg-[#090A0D] border border-white/[0.08] text-[12px] text-[#F4F6F9] tabular-nums"
                />
                <button
                  type="button"
                  onClick={async () => {
                    const rate = Number(rateInput) || 0.28;
                    await apiJson('/api/settings/power-rate', 'POST', { eur_per_kwh: rate });
                    await apiJson<HomeConfigResponse>('/api/home/config', 'PUT', { profile: { kwh_price: rate } })
                      .then(updated => setHomeConfig(updated))
                      .catch(() => {});
                    showToast('Power rate saved', 'ok');
                    await refreshStatus(true);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-[#161921] border border-white/[0.08] text-[12px] text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
                >
                  Save {curSym.trim()}/kWh
                </button>
              </div>
            </div>

            <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5">
              <div className="text-[12px] text-[#9097A6]">GPU{gpu?.name ? ` · ${gpu.name}` : ''}</div>
              {gpuHasReading ? (
                <>
                  {gpu?.temp_c != null && (
                    <div className="tabular-nums text-[26px] font-semibold text-[#F4F6F9] mt-1">{formatTemp(gpu.temp_c, prof, 0)}</div>
                  )}
                  <div className="flex flex-wrap gap-x-2 tabular-nums text-[12.5px] text-[#9097A6] mt-0.5">
                    {(gpu?.mem_used_mb != null || gpu?.mem_total_mb != null) && (
                      <span>VRAM {gpu.mem_used_mb ?? '—'} / {gpu.mem_total_mb ?? '—'} MiB</span>
                    )}
                    {gpu?.util_pct != null && <span>Util {gpu.util_pct}%</span>}
                  </div>
                </>
              ) : <p className="text-[13px] text-[#9097A6] mt-2">GPU telemetry unavailable</p>}
            </div>

            <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between">
              <div>
                <div className="text-[12px] text-[#9097A6]">System Memory</div>
                {!ramHasReading && <p className="text-[13px] text-[#9097A6] mt-2">Memory telemetry unavailable</p>}
                {(ram?.used_gb != null || ram?.total_gb != null) && (
                  <div className="tabular-nums text-[26px] font-semibold text-[#F4F6F9] mt-1">
                    {ram.used_gb ?? '—'} / {ram.total_gb ?? '—'} GB
                  </div>
                )}
                {ramPct != null && <div className="tabular-nums text-[12px] text-[#9097A6] mt-0.5">{ramPct}% allocated</div>}
              </div>
              {ramPct != null && <div className="mt-3 h-2 rounded-full bg-white/[0.09] overflow-hidden" aria-hidden="true">
                <div className="h-full bg-[#38BDF8] rounded-full transition-all" style={{ width: `${ramPct}%` }} />
              </div>}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5">
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-[14px] font-semibold text-[#F4F6F9]">
                  Services{services.length > 0 ? ` (${services.filter(s => s.ok).length}/${services.length})` : ''}
                </h2>
                <button
                  type="button"
                  onClick={() => void refreshStatus(true)}
                  className="inline-flex items-center gap-1.5 text-[12px] text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Refresh</span>
                </button>
              </div>
              {services.length === 0 && <p className="text-[13px] text-[#9097A6]">Service status unavailable</p>}
              <div className="divide-y divide-white/[0.06]">
                {services.map(s => {
                  const lat = s.latency_ms ?? s.ms;
                  return (
                    <div key={s.name} className="py-2.5 flex items-center justify-between gap-3 text-[13px]">
                      <StatusDot ok={s.ok} label={s.name} />
                      <span className="tabular-nums text-[12px] text-[#9097A6]">
                        {lat !== undefined ? `${lat} ms` : '-'}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5">
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-[14px] font-semibold text-[#F4F6F9]">Containers &amp; Heartbeat</h2>
                <button
                  type="button"
                  onClick={async () => {
                    await apiJson('/api/heartbeat/run', 'POST');
                    showToast('Heartbeat pulse completed', 'ok');
                    await refreshHeartbeat();
                  }}
                  className="inline-flex items-center gap-1.5 text-[12px] text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
                >
                  <Activity className="w-3.5 h-3.5" />
                  <span>Pulse</span>
                </button>
              </div>
              {docker.length === 0 && <p className="text-[13px] text-[#9097A6]">Container status unavailable</p>}
              <div className="divide-y divide-white/[0.06] mb-3">
                {docker.map(c => (
                  <div key={c.name} className="py-2 flex items-center justify-between gap-3 text-[12.5px]">
                    <StatusDot ok={c.state === 'running'} label={c.name} />
                    <span className="text-[11.5px] text-[#9097A6] truncate">{c.status}</span>
                  </div>
                ))}
              </div>
              {heartbeat?.history?.[0] ? (
                <div className="p-3 rounded-xl bg-[#161921] text-[12px] text-[#9097A6]">
                  Latest pulse: <span className="text-[#F4F6F9]">{heartbeat.history[0].summary}</span>
                </div>
              ) : <p className="text-[13px] text-[#9097A6]">No heartbeat reported</p>}
            </div>
          </div>
          <OpsPanel showToast={showToast} />
        </div>
      )}</SegmentPanel>

      {/* NETWORK */}
      <SegmentPanel group={tabsId} name="network" active={systemSubTab === 'network'}>{() => (
        <div className="space-y-5">
          {unifi?.wlans?.[0] && (
            <div className="rounded-2xl bg-[#101217] border border-white/[0.07] px-5 py-4 flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-2.5">
                <Wifi className="w-4 h-4 text-[#38BDF8]" />
                <span className="text-[14px] font-semibold text-[#F4F6F9]">
                  SSID: {unifi.wlans[0].name}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-4 text-[12.5px] text-[#9097A6]">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    className="accent-[#38BDF8]"
                    checked={Boolean(unifi.wlans[0].wpa3_support || unifi.wlans[0].wpa3_transition)}
                    onChange={async e => {
                      await apiJson('/api/unifi/wlan/options', 'POST', {
                        wlan_id: unifi.wlans![0].id,
                        wpa3_transition: e.target.checked,
                      });
                      showToast('WLAN security updated', 'ok');
                      await refreshUnifi();
                    }}
                  />
                  <span>WPA2/WPA3 Transition</span>
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    className="accent-[#38BDF8]"
                    checked={Boolean(unifi.wlans[0].bss_transition)}
                    onChange={async e => {
                      await apiJson('/api/unifi/wlan/options', 'POST', {
                        wlan_id: unifi.wlans![0].id,
                        bss_transition: e.target.checked,
                      });
                      showToast('Fast roaming updated', 'ok');
                      await refreshUnifi();
                    }}
                  />
                  <span>802.11v Fast Roaming</span>
                </label>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {(unifi?.aps || []).map(ap => {
              const draft = apDraft[ap.id] || { ht5: '80', ch5: 'auto', pw5: 'high', ch2: 'auto', pw2: 'medium' };
              const ledOff = ap.led_override === 'off';
              return (
                <div key={ap.id} className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="text-[15px] font-semibold text-[#F4F6F9]">{ap.name}</div>
                      <div className="tabular-nums text-[12px] text-[#9097A6]">
                        {ap.ip} · {ap.model} · v{ap.version} · Up {fmtUptime(ap.uptime)}
                      </div>
                    </div>
                    <StatusDot ok={ap.state === 1} label={`${ap.num_sta} ${ap.num_sta === 1 ? 'client' : 'clients'}`} />
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-[12px]">
                    {[
                      { label: '5 GHz Width', key: 'ht5' as const, opts: ['40', '80'] },
                      { label: '5 GHz Channel', key: 'ch5' as const, opts: ['auto', '36', '40', '44', '48', '52', '100'] },
                      { label: '5 GHz Power', key: 'pw5' as const, opts: ['low', 'medium', 'high', 'auto'] },
                      { label: '2.4 GHz Channel', key: 'ch2' as const, opts: ['auto', '1', '6', '11'] },
                      { label: '2.4 GHz Power', key: 'pw2' as const, opts: ['low', 'medium', 'high', 'auto'] },
                    ].map(f => (
                      <label key={f.key} className="block relative">
                        <span className="block text-[11px] text-[#9097A6] mb-1">{f.label}</span>
                        <select
                          value={draft[f.key]}
                          onChange={e =>
                            setApDraft(p => ({ ...p, [ap.id]: { ...draft, [f.key]: e.target.value } }))
                          }
                          className="appearance-auto w-full px-2.5 py-1.5 rounded-lg bg-[#161921] border border-white/[0.08] text-[#F4F6F9] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#38BDF8]"
                        >
                          {f.opts.map(o => (
                            <option key={o} value={o}>
                              {o}
                            </option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-white/[0.06]">
                    <button
                      type="button"
                      onClick={async () => {
                        await apiJson('/api/unifi/ap/radio', 'POST', {
                          ap_id: ap.id,
                          radio: 'na',
                          ht: draft.ht5,
                          channel: draft.ch5,
                          tx_power_mode: draft.pw5,
                        });
                        await apiJson('/api/unifi/ap/radio', 'POST', {
                          ap_id: ap.id,
                          radio: 'ng',
                          ht: '20',
                          channel: draft.ch2,
                          tx_power_mode: draft.pw2,
                        });
                        showToast(`${ap.name} radios updated`, 'ok');
                        window.setTimeout(() => void refreshUnifi(), 4000);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#F4F6F9] text-[#090A0D] text-[12px] font-medium hover:bg-white cursor-pointer"
                    >
                      <Sliders className="w-3.5 h-3.5" />
                      <span>Apply Radios</span>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await apiJson('/api/unifi/ap/led', 'POST', { ap_id: ap.id, enabled: ledOff });
                        showToast(`${ap.name} LED ${ledOff ? 'enabled' : 'off'}`, 'ok');
                        await refreshUnifi();
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#161921] border border-white/[0.08] text-[12px] text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
                    >
                      <Lightbulb className="w-3.5 h-3.5" />
                      <span>{ledOff ? 'LED Off' : 'LED On'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await apiJson('/api/unifi/ap/restart', 'POST', { mac: ap.mac });
                        showToast(`Rebooting ${ap.name}`, 'warn');
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#161921] border border-white/[0.08] text-[12px] text-[#9097A6] hover:border-[#FF453A]/50 hover:text-[#FF453A] transition-colors cursor-pointer"
                    >
                      <RotateCw className="w-3.5 h-3.5" />
                      <span>Reboot</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
            <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5">
              <h2 className="text-[14px] font-semibold text-[#F4F6F9] mb-3">
                Wireless Clients ({(unifi?.clients || []).length})
              </h2>
              <div className="divide-y divide-white/[0.06]">
                {(unifi?.clients || []).map(c => (
                  <div key={c.mac} className="py-2.5 flex items-center justify-between gap-3 text-[12.5px]">
                    <div className="min-w-0">
                      <div className="font-medium text-[#F4F6F9] truncate">{c.name}</div>
                      <div className="tabular-nums text-[11.5px] text-[#9097A6]">
                        {[c.ip, c.ap_name, c.radio].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="tabular-nums text-[#9097A6]">{c.signal ?? '?'} dBm</span>
                      <button
                        type="button"
                        onClick={async () => {
                          await apiJson('/api/unifi/client/kick', 'POST', { mac: c.mac });
                          showToast(`Reconnecting ${c.name}`, 'info');
                          window.setTimeout(() => void refreshUnifi(), 2500);
                        }}
                        className="px-2 py-1 rounded bg-[#161921] border border-white/[0.06] text-[11px] text-[#9097A6] hover:text-[#F4F6F9] cursor-pointer"
                      >
                        Reconnect
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5">
              <h2 className="text-[14px] font-semibold text-[#F4F6F9] mb-3">
                Wired &amp; LAN Neighbors ({(unifi?.lan_neighbors || []).length})
              </h2>
              <div className="divide-y divide-white/[0.06] max-h-80 overflow-y-auto">
                {(unifi?.lan_neighbors || []).map(n => (
                  <div key={`${n.ip}-${n.mac}`} className="py-2 flex items-center justify-between gap-3 text-[12.5px]">
                    <div className="min-w-0">
                      <div className="font-medium text-[#F4F6F9] truncate">{n.name}</div>
                      <div className="text-[11px] text-[#9097A6] truncate">
                        {[n.vendor, n.mac].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                    <span className="tabular-nums text-[12px] text-[#9097A6] shrink-0">{n.ip}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}</SegmentPanel>

      {/* INTEGRATIONS — clean semantic groups */}
      <SegmentPanel group={tabsId} name="integrations" active={systemSubTab === 'integrations'}>{() => (
        <IntegrationsHub
          status={status}
          householdSummary={householdSummary}
          unifi={unifi}
          cinemind={cinemind}
          hostIp={hostIp}
          tsReady={tsReady}
          tsLabel={tsLabel}
          l2={l2}
          startOAuth={startOAuth}
          onOpenAuthModal={modal => {
            setAuthInput('');
            setAuthInput2('');
            setAuthModal(modal);
          }}
          showToast={showToast}
        />
      )}</SegmentPanel>

      {showReleases && (
        <SegmentPanel group={tabsId} name="releases" active={systemSubTab === 'releases'}>{() => (
          <ReleasesPanel hostIp={hostIp} showToast={showToast} />
        )}</SegmentPanel>
      )}

      {/* ENDPOINTS & SHORTCUTS */}
      <SegmentPanel group={tabsId} name="preferences" active={systemSubTab === 'preferences'}>{() => (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
          <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 space-y-3">
            <h2 className="flex items-center gap-2 text-[14px] font-semibold text-[#F4F6F9]">
              <Shield className="w-4 h-4 text-[#9097A6]" />
              <span>Endpoints &amp; MCP Config</span>
            </h2>
            {(() => {
              const blankSlate = Boolean(homeConfig?.blank_slate_mode);
              const portalUrl = blankSlate
                ? (typeof window !== 'undefined' ? window.location.origin : `http://${hostIp}:8000`)
                : `http://${hostIp}:8000`;
              const hasCineMind = Boolean(cinemind?.available || !blankSlate);
              const hasStandaloneVault = Boolean(services.some(s => s.name === 'Memory Vault' && s.url) || !blankSlate);
              const eps = [
                { label: 'Hivemind Portal', val: portalUrl },
                ...(hasCineMind ? [{ label: 'CineMind Server', val: `http://${hostIp}:7314` }] : []),
                hasStandaloneVault
                  ? { label: 'Sovereign Memory MCP', val: `http://${hostIp}:8001/mcp/` }
                  : { label: 'Memory Vault', val: 'Embedded SQLite (/data/director.db)' },
              ];
              return eps;
            })().map(ep => (
              <div key={ep.label} className="flex items-center justify-between gap-3 p-3 rounded-xl bg-[#161921]">
                <div className="min-w-0">
                  <div className="text-[11.5px] text-[#9097A6]">{ep.label}</div>
                  <div className="text-[13px] font-mono text-[#F4F6F9] truncate">{ep.val}</div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(ep.val);
                    showToast('Copied to clipboard', 'ok');
                  }}
                  className="p-2 rounded-lg text-[#9097A6] hover:text-[#F4F6F9] hover:bg-white/[0.06] cursor-pointer"
                  aria-label={`Copy ${ep.label}`}
                >
                  <Copy className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>

          <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 space-y-3">
            <h2 className="flex items-center gap-2 text-[14px] font-semibold text-[#F4F6F9]">
              <Layers className="w-4 h-4 text-[#38BDF8]" />
              <span>Home Blueprint &amp; Setup Wizard</span>
            </h2>
            <p className="text-[12.5px] text-[#9097A6]">
              Active layout:{' '}
              <span className="font-medium text-[#F4F6F9]">
                {homeConfig?.profile?.home_name || 'Hivemind'}
              </span>{' '}
              ({homeConfig?.architecture?.floors?.length ?? 3} floors · preset{' '}
              <code className="text-[#C2C7D0]">{homeConfig?.architecture?.preset_id || 'townhouse_3f'}</code>)
            </p>
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                onClick={() => setSetupWizardOpen(true)}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-[#38BDF8] px-3.5 py-1.5 text-[12px] font-semibold text-[#090A0D] hover:bg-[#7DD3FC] cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" />
                Launch Home Setup Wizard
              </button>
              <button
                type="button"
                onClick={() => setFloorBuilderOpen(true)}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/[0.09] bg-[#161921] px-3 py-1.5 text-[12px] font-medium text-[#F4F6F9] hover:bg-[#1E222D] cursor-pointer"
              >
                <Layers className="w-3.5 h-3.5" />
                Customize Floor Plan
              </button>
            </div>
            <div className="pt-2 border-t border-white/[0.06] flex flex-wrap items-center gap-2">
              <span className="text-[12px] text-[#9097A6]">Region &amp; Units:</span>
              <select
                aria-label="Country region"
                disabled={regionBusy}
                value={prof?.country || 'NL'}
                onChange={async e => {
                  const code = e.target.value;
                  const match = (homeConfig?.country_presets || COUNTRY_PRESETS).find(c => c.code === code);
                  if (!match) return;
                  setRegionBusy(true);
                  try {
                    const updated = await apiJson<HomeConfigResponse>('/api/home/config', 'PUT', {
                      profile: {
                        country: match.code,
                        currency: match.currency,
                        currency_symbol: match.currency_symbol,
                        temperature_unit: match.temperature_unit,
                        unit_system: match.unit_system,
                        timezone: match.timezone,
                        kwh_price: match.kwh_price,
                      },
                    });
                    setHomeConfig(updated);
                    await apiJson('/api/settings/power-rate', 'POST', { eur_per_kwh: match.kwh_price }).catch(() => {});
                    await refreshStatus(true);
                    showToast(`Region updated to ${match.name} (${match.currency_symbol} · °${match.temperature_unit})`, 'ok');
                  } catch (err) {
                    showToast(err instanceof Error ? err.message : 'Failed to update region', 'bad');
                  } finally {
                    setRegionBusy(false);
                  }
                }}
                className="rounded-lg border border-white/[0.09] bg-[#161921] px-2.5 py-1 text-[12px] text-[#F4F6F9]"
              >
                {(homeConfig?.country_presets || COUNTRY_PRESETS).map(c => (
                  <option key={c.code} value={c.code}>
                    {c.code === 'CUSTOM'
                      ? 'Custom Region (Set manually)'
                      : `${c.name} (${c.currency_symbol}${c.kwh_price}/kWh · °${c.temperature_unit})`}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={regionBusy}
                onClick={async () => {
                  const next = prof?.temperature_unit === 'F' ? 'C' : 'F';
                  setRegionBusy(true);
                  try {
                    const updated = await apiJson<HomeConfigResponse>('/api/home/config', 'PUT', {
                      profile: { temperature_unit: next, unit_system: next === 'F' ? 'imperial' : 'metric' },
                    });
                    setHomeConfig(updated);
                    showToast(`Units set to °${next}`, 'ok');
                  } finally {
                    setRegionBusy(false);
                  }
                }}
                className="rounded-lg border border-white/[0.09] bg-[#161921] px-2.5 py-1 text-[12px] text-[#F4F6F9] hover:bg-[#1E222D] cursor-pointer"
              >
                Toggle °{prof?.temperature_unit === 'F' ? 'C' : 'F'}
              </button>
            </div>

            <div className="pt-2 border-t border-white/[0.06] space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12px] text-[#9097A6]">
                  Weather &amp; Sun Location:
                  <strong className="ml-1 font-medium text-[#F4F6F9]">
                    {prof?.location_name || 'Region default'}
                  </strong>
                </span>
              </div>
              <form
                onSubmit={async e => {
                  e.preventDefault();
                  const q = cityQuery.trim();
                  if (q.length < 2) return;
                  setCitySearching(true);
                  try {
                    const res = await apiFetch<{ results: typeof cityResults }>(
                      `/api/weather/geocode?q=${encodeURIComponent(q)}`,
                    );
                    setCityResults(res.results || []);
                    if (!(res.results || []).length) showToast('No matching cities found', 'info');
                  } catch {
                    showToast('City lookup failed', 'bad');
                  } finally {
                    setCitySearching(false);
                  }
                }}
                className="flex flex-wrap items-center gap-2"
              >
                <input
                  type="text"
                  value={cityQuery}
                  onChange={e => setCityQuery(e.target.value)}
                  placeholder="Enter your city for local weather & sunrise/sunset…"
                  className="flex-1 min-w-[210px] rounded-lg border border-white/[0.09] bg-[#161921] px-2.5 py-1.5 text-[12px] text-[#F4F6F9] placeholder-[#64748B]"
                />
                <button
                  type="submit"
                  disabled={citySearching || cityQuery.trim().length < 2}
                  className="rounded-lg border border-white/[0.09] bg-[#161921] px-3 py-1.5 text-[12px] font-medium text-[#F4F6F9] hover:bg-[#1E222D] disabled:opacity-45 cursor-pointer"
                >
                  {citySearching ? 'Searching…' : 'Set City'}
                </button>
              </form>
              {cityResults.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {cityResults.map(c => (
                    <button
                      key={`${c.latitude},${c.longitude}`}
                      type="button"
                      disabled={regionBusy}
                      onClick={async () => {
                        setRegionBusy(true);
                        try {
                          const updated = await apiJson<HomeConfigResponse>('/api/home/config', 'PUT', {
                            profile: {
                              location_name: c.label || c.name,
                              latitude: c.latitude,
                              longitude: c.longitude,
                              ...(c.timezone ? { timezone: c.timezone } : {}),
                            },
                          });
                          setHomeConfig(updated);
                          setCityResults([]);
                          setCityQuery('');
                          showToast(`Weather location set to ${c.label || c.name}`, 'ok');
                        } catch (err) {
                          showToast(err instanceof Error ? err.message : 'Failed to save city', 'bad');
                        } finally {
                          setRegionBusy(false);
                        }
                      }}
                      className="rounded-lg border border-[#38BDF8]/30 bg-[#161921] px-2.5 py-1 text-[11.5px] text-[#F4F6F9] hover:bg-[#1E222D] cursor-pointer"
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 space-y-3">
            <h2 className="flex items-center gap-2 text-[14px] font-semibold text-[#F4F6F9]">
              <Terminal className="w-4 h-4 text-[#9097A6]" />
              <span>Keyboard Shortcuts</span>
            </h2>
            <div className="space-y-2 text-[13px] text-[#9097A6]">
              {[
                {
                  key: (typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent))
                    ? '⌘K'
                    : 'Ctrl+K',
                  desc: 'Open global command palette',
                },
                { key: '1 · 2 · 3 · 4', desc: 'Switch Home / Ask / Memory / System' },
                { key: 'Esc', desc: 'Close inspector, modal, or StandBy' },
              ].map(s => (
                <div key={s.key} className="flex items-center justify-between py-2 border-b border-white/[0.05] last:border-0">
                  <span>{s.desc}</span>
                  <kbd className="px-2 py-0.5 rounded bg-[#161921] border border-white/[0.08] text-[11.5px] font-mono text-[#F4F6F9]">
                    {s.key}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}</SegmentPanel>

      {/* Auth Sheet */}
      <Sheet open={Boolean(authModal)} onClose={() => setAuthModal(null)} title={`Configure ${authModal?.provider || ''}`}>
        {authModal?.kind === 'oauth' && (
          <div className="space-y-4">
            <div className="text-[13px] text-[#9097A6]">Status: {authState.status || 'waiting'}</div>
            {authState.auth_url && (
              <a
                href={authState.auth_url}
                target="_blank"
                rel="noreferrer"
                className="inline-block px-4 py-2 rounded-xl bg-[#F4F6F9] text-[#090A0D] text-[13px] font-medium"
              >
                Open Sign-In Page ↗
              </a>
            )}
            {authState.user_code && (
              <div className="p-3 rounded-xl bg-[#161921] font-mono text-[16px] text-[#F4F6F9] tracking-widest">
                {authState.user_code}
              </div>
            )}
            {authModal.provider === 'gemini' && (
              <div className="space-y-2">
                <input
                  value={authInput}
                  onChange={e => setAuthInput(e.target.value)}
                  placeholder="Paste authorization code..."
                  className="w-full px-3 py-2 rounded-xl bg-[#161921] border border-white/[0.08] text-[13px] text-[#F4F6F9]"
                />
                <button
                  type="button"
                  onClick={async () => {
                    await apiJson('/api/auth/submit', 'POST', { provider: 'gemini', code: authInput });
                    showToast('Submitted verification code', 'info');
                  }}
                  className="px-4 py-2 rounded-xl bg-[#1E222D] text-[13px] text-[#F4F6F9] cursor-pointer"
                >
                  Submit Code
                </button>
              </div>
            )}
          </div>
        )}

        {(authModal?.kind === 'apikey' || authModal?.kind === 'ha') && (
          <div className="space-y-3">
            {authModal.kind === 'ha' && (
              <input
                value={authInput2}
                onChange={e => setAuthInput2(e.target.value)}
                placeholder="Home Assistant URL (e.g. http://192.168.1.50:8123 or http://host.docker.internal:8123)"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13px] text-[#F4F6F9] outline-none"
              />
            )}
            <input
              type="password"
              value={authInput}
              onChange={e => setAuthInput(e.target.value)}
              placeholder={authModal.kind === 'ha' ? 'Paste Long-Lived Access Token...' : 'Paste API Key...'}
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13px] text-[#F4F6F9] outline-none"
            />
            <button
              type="button"
              onClick={async () => {
                try {
                  if (authModal.kind === 'ha') {
                    await apiJson('/api/integrations/ha', 'POST', {
                      url: authInput2.trim(),
                      token: authInput.trim(),
                    });
                    showToast('Home Assistant settings saved', 'ok');
                    await refreshHouseholdSummary();
                  } else {
                    await apiJson('/api/auth/apikey', 'POST', { provider: authModal.provider, api_key: authInput });
                    showToast('API key saved', 'ok');
                  }
                  setAuthModal(null);
                  await refreshStatus(true);
                } catch (err) {
                  showToast(err instanceof Error ? err.message : 'Save failed', 'bad');
                }
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#F4F6F9] text-[#090A0D] text-[13px] font-medium cursor-pointer"
            >
              <Check className="w-4 h-4" />
              <span>Save</span>
            </button>
          </div>
        )}

        {authModal?.kind === 'ollama' && (
          <div className="space-y-3">
            <input
              value={authInput}
              onChange={e => setAuthInput(e.target.value)}
              placeholder="http://ollama:11434 or http://host.docker.internal:11434"
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13px] text-[#F4F6F9] outline-none"
            />
            <button
              type="button"
              onClick={async () => {
                try {
                  const res = await apiJson<{ ok: boolean; url: string; models?: string[]; error?: string | null }>(
                    '/api/integrations/ollama',
                    'POST',
                    { url: authInput.trim() },
                  );
                  showToast(
                    res.ok
                      ? `Connected to Ollama at ${res.url}`
                      : `Saved URL (${res.url}), not reachable yet`,
                    res.ok ? 'ok' : 'warn',
                  );
                  setAuthModal(null);
                  await refreshStatus(true);
                } catch (err) {
                  showToast(err instanceof Error ? err.message : 'Failed to save Ollama URL', 'bad');
                }
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#F4F6F9] text-[#090A0D] text-[13px] font-medium cursor-pointer"
            >
              <Check className="w-4 h-4" />
              <span>Save</span>
            </button>
          </div>
        )}

        {authModal?.kind === 'tg' && (
          <div className="space-y-3">
            <input
              type="password"
              value={authInput}
              onChange={e => setAuthInput(e.target.value)}
              placeholder="Telegram Bot Token"
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13px] text-[#F4F6F9]"
            />
            <input
              value={authInput2}
              onChange={e => setAuthInput2(e.target.value)}
              placeholder="Allowed User IDs (comma-separated)"
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#161921] border border-white/[0.08] text-[13px] text-[#F4F6F9]"
            />
            <button
              type="button"
              onClick={async () => {
                await apiJson('/api/integrations/telegram', 'POST', {
                  bot_token: authInput,
                  allowed_user_ids: authInput2,
                });
                showToast('Telegram saved', 'ok');
                setAuthModal(null);
                await refreshHouseholdSummary();
                await refreshStatus(true);
              }}
              className="px-4 py-2 rounded-xl bg-[#F4F6F9] text-[#090A0D] text-[13px] font-medium cursor-pointer"
            >
              Save Telegram
            </button>
          </div>
        )}
      </Sheet>
    </div>
  );
};
