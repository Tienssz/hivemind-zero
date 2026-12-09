import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Home, Layers, Plug, Sparkles, UserPlus, Users, X } from 'lucide-react';
import { apiFetch, apiJson } from '../../lib/api';
import { useHivemind } from '../../lib/store';
import { COUNTRY_PRESETS, currencySymbol } from '../../lib/locale';
import type { HomeConfigResponse } from '../../lib/types';

interface MemberItem {
  id: string;
  name: string;
  role: string;
  color?: string;
}

export const SetupWizardModal: React.FC<{
  open: boolean;
  onClose: () => void;
  config: HomeConfigResponse | null;
  onConfigUpdated: (cfg: HomeConfigResponse) => void;
  onOpenFloorBuilder?: () => void;
  showToast: (msg: string, tone?: 'ok' | 'warn' | 'bad' | 'info') => void;
}> = ({
  open,
  onClose,
  config,
  onConfigUpdated,
  onOpenFloorBuilder,
  showToast,
}) => {
  const { status, householdSummary, unifi, setActiveTab, setSystemSubTab } = useHivemind();
  const [step, setStep] = useState(0);
  const [homeName, setHomeName] = useState(config?.profile.home_name || 'My Hivemind Home');
  const [country, setCountry] = useState(config?.profile.country || 'CUSTOM');
  const [timezone, setTimezone] = useState(config?.profile.timezone || 'UTC');
  const [currency, setCurrency] = useState(config?.profile.currency || 'EUR');
  const [tempUnit, setTempUnit] = useState<'C' | 'F'>(config?.profile.temperature_unit || 'C');
  const [kwhPrice, setKwhPrice] = useState(String(config?.profile.kwh_price ?? 0.28));
  const [selectedPreset, setSelectedPreset] = useState(config?.architecture.preset_id || 'house_2f');

  const [members, setMembers] = useState<MemberItem[]>([]);
  const [newMemberName, setNewMemberName] = useState('');
  const [busy, setBusy] = useState(false);

  const presetsList = config?.country_presets?.length ? config.country_presets : COUNTRY_PRESETS;

  const applyCountryPreset = (code: string) => {
    setCountry(code);
    const match = presetsList.find(p => p.code === code);
    if (match && code !== 'CUSTOM') {
      setTimezone(match.timezone);
      setCurrency(match.currency);
      setTempUnit(match.temperature_unit);
      setKwhPrice(String(match.kwh_price));
    }
  };

  const initializedOpenRef = useRef(false);
  const hydratedConfigRef = useRef(false);

  useEffect(() => {
    if (!open) {
      initializedOpenRef.current = false;
      hydratedConfigRef.current = false;
      return;
    }
    if (initializedOpenRef.current) return;
    initializedOpenRef.current = true;
    setStep(0);
    apiFetch<{ members: MemberItem[] }>('/api/members', { cache: 'no-store' })
      .then(res => setMembers(res.members || []))
      .catch(() => setMembers([]));
  }, [open]);

  useEffect(() => {
    if (!open || !config || hydratedConfigRef.current) return;
    hydratedConfigRef.current = true;
    setHomeName(config.profile.home_name || 'My Hivemind Home');
    let initCountry = config.profile.country || 'CUSTOM';
    let initTz = config.profile.timezone || 'UTC';
    let initCur = config.profile.currency || 'EUR';
    let initTemp: 'C' | 'F' = config.profile.temperature_unit === 'F' ? 'F' : 'C';
    let initKwh = String(config.profile.kwh_price ?? 0.28);

    if (!config.profile.setup_completed && initCountry === 'CUSTOM') {
      try {
        const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
        const tzMap: Array<[string[], string]> = [
          [['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Phoenix', 'America/Anchorage', 'Pacific/Honolulu', 'America/Detroit'], 'US'],
          [['America/Toronto', 'America/Vancouver', 'America/Edmonton', 'America/Winnipeg', 'America/Halifax'], 'CA'],
          [['Europe/London'], 'GB'],
          [['Europe/Amsterdam'], 'NL'],
          [['Europe/Berlin'], 'DE'],
          [['Europe/Paris'], 'FR'],
          [['Australia/'], 'AU'],
          [['Asia/Tokyo'], 'JP'],
        ];
        const hit = tzMap.find(([prefixes]) => prefixes.some(px => browserTz === px || (px.endsWith('/') && browserTz.startsWith(px))));
        if (hit) {
          const match = presetsList.find(pr => pr.code === hit[1]);
          if (match) {
            initCountry = match.code;
            initTz = browserTz || match.timezone;
            initCur = match.currency;
            initTemp = match.temperature_unit;
            initKwh = String(match.kwh_price);
          }
        } else if (browserTz) {
          initTz = browserTz;
        }
      } catch {
        // Ignore environments without Intl timezone support.
      }
    }

    setCountry(initCountry);
    setTimezone(initTz);
    setCurrency(initCur);
    setTempUnit(initTemp);
    setKwhPrice(initKwh);
    setSelectedPreset(config.architecture.preset_id || 'house_2f');
  }, [open, config, presetsList]);

  if (!open) return null;

  const addMember = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newMemberName.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await apiJson('/api/members', 'POST', { name: trimmed, role: 'member' });
      const res = await apiFetch<{ members: MemberItem[] }>('/api/members', { cache: 'no-store' });
      setMembers(res.members || []);
      setNewMemberName('');
      showToast(`Added ${trimmed}`, 'ok');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to add member', 'bad');
    } finally {
      setBusy(false);
    }
  };

  const removeMember = async (member: MemberItem) => {
    setBusy(true);
    try {
      await apiJson(`/api/members/${encodeURIComponent(member.id)}`, 'DELETE', {});
      const res = await apiFetch<{ members: MemberItem[] }>('/api/members', { cache: 'no-store' });
      setMembers(res.members || []);
      showToast(`Removed ${member.name}`, 'ok');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to remove member', 'bad');
    } finally {
      setBusy(false);
    }
  };

  const saveIdentityAndNext = async () => {
    setBusy(true);
    try {
      const cleanCur = currency.trim().toUpperCase() || 'EUR';
      const updated = await apiJson<HomeConfigResponse>('/api/home/config', 'PUT', {
        profile: {
          home_name: homeName.trim() || 'Hivemind',
          country,
          timezone: timezone.trim() || 'UTC',
          currency: cleanCur,
          currency_symbol: currencySymbol({ currency: cleanCur }),
          temperature_unit: tempUnit,
          unit_system: tempUnit === 'F' ? 'imperial' : 'metric',
          kwh_price: Number(kwhPrice) || 0.28,
        },
      });
      onConfigUpdated(updated);
      setStep(1);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not save home identity', 'bad');
    } finally {
      setBusy(false);
    }
  };

  const applyPresetAndNext = async () => {
    setBusy(true);
    try {
      if (selectedPreset && selectedPreset !== 'custom' && selectedPreset !== config?.architecture.preset_id) {
        const updated = await apiJson<HomeConfigResponse>('/api/home/config/preset', 'POST', {
          preset_id: selectedPreset,
        });
        onConfigUpdated(updated);
      }
      setStep(3);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not apply preset', 'bad');
    } finally {
      setBusy(false);
    }
  };

  const finishWizard = async () => {
    setBusy(true);
    try {
      const updated = await apiJson<HomeConfigResponse>('/api/home/config', 'PUT', {
        profile: { setup_completed: true },
      });
      onConfigUpdated(updated);
      showToast('Home setup complete', 'ok');
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not finalize setup', 'bad');
    } finally {
      setBusy(false);
    }
  };

  const steps = [
    { label: 'Home Identity', icon: <Home className="h-3.5 w-3.5" /> },
    { label: 'Household', icon: <Users className="h-3.5 w-3.5" /> },
    { label: 'Floor Plan', icon: <Layers className="h-3.5 w-3.5" /> },
    { label: 'Connections', icon: <Plug className="h-3.5 w-3.5" /> },
  ];

  const presets = config?.presets || [];
  const defs = config?.preset_definitions || {};
  const haOk = Boolean(householdSummary?.home_assistant?.reachable);
  const unifiOk = Boolean(unifi?.connected);
  const ollamaOk = Boolean(status?.ollama?.ok || (status?.ollama?.models || []).length > 0 || (status?.local_models || []).length > 0);
  const cloudAiOk = Boolean(Object.values(status?.layers?.layer2_status || {}).some(p => p?.ready));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Hivemind Home Setup Wizard"
    >
      <div className="w-full max-w-2xl rounded-2xl border border-white/[0.1] bg-[#101217] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/[0.07] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#38BDF8]/15 text-[#38BDF8]">
              <Sparkles className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-[15px] font-semibold text-[#F4F6F9]">Home Setup Wizard</h2>
              <p className="text-[11.5px] text-[#9097A6]">Configure your home blueprint, household &amp; local integrations</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close setup wizard"
            className="rounded-lg p-1.5 text-[#9097A6] hover:bg-white/[0.06] hover:text-[#F4F6F9] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Stepper */}
        <div className="grid grid-cols-4 gap-1 border-b border-white/[0.06] bg-[#0B0D12] px-5 py-2.5">
          {steps.map((s, idx) => (
            <button
              key={s.label}
              type="button"
              onClick={() => setStep(idx)}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-[11.5px] font-medium transition-colors cursor-pointer ${
                step === idx
                  ? 'bg-[#1E222D] text-[#F4F6F9]'
                  : idx < step
                    ? 'text-[#30D158]'
                    : 'text-[#64748B]'
              }`}
            >
              {idx < step ? <Check className="h-3.5 w-3.5" /> : s.icon}
              <span className="hidden sm:inline">{s.label}</span>
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          {step === 0 && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-[11.5px] text-[#9097A6]">Home Name</span>
                  <input
                    value={homeName}
                    onChange={e => setHomeName(e.target.value)}
                    placeholder="My Hivemind Home"
                    className="mt-1 w-full rounded-xl border border-white/[0.09] bg-[#161921] px-3 py-2 text-[13px] text-[#F4F6F9]"
                  />
                </label>
                <label className="block">
                  <span className="text-[11.5px] text-[#9097A6]">Country / Region</span>
                  <select
                    value={country}
                    onChange={e => applyCountryPreset(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-white/[0.09] bg-[#161921] px-3 py-2 text-[13px] text-[#F4F6F9]"
                  >
                    {presetsList.map(c => (
                      <option key={c.code} value={c.code}>
                        {c.code === 'CUSTOM'
                          ? 'Custom Region (Set manually)'
                          : `${c.name} (${c.currency_symbol}${c.kwh_price}/kWh · °${c.temperature_unit})`}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-[11.5px] text-[#9097A6]">Timezone</span>
                  <input
                    value={timezone}
                    onChange={e => setTimezone(e.target.value)}
                    placeholder="UTC"
                    className="mt-1 w-full rounded-xl border border-white/[0.09] bg-[#161921] px-3 py-2 text-[13px] text-[#F4F6F9]"
                  />
                </label>
                <div className="block">
                  <span className="text-[11.5px] text-[#9097A6]">Units</span>
                  <div className="mt-1 grid grid-cols-2 gap-1.5 rounded-xl border border-white/[0.09] bg-[#161921] p-1">
                    <button
                      type="button"
                      onClick={() => setTempUnit('C')}
                      className={`rounded-lg py-1.5 text-[12px] font-medium cursor-pointer ${tempUnit === 'C' ? 'bg-[#38BDF8] text-[#090A0D]' : 'text-[#9097A6] hover:text-[#F4F6F9]'}`}
                    >
                      °C · Metric
                    </button>
                    <button
                      type="button"
                      onClick={() => setTempUnit('F')}
                      className={`rounded-lg py-1.5 text-[12px] font-medium cursor-pointer ${tempUnit === 'F' ? 'bg-[#38BDF8] text-[#090A0D]' : 'text-[#9097A6] hover:text-[#F4F6F9]'}`}
                    >
                      °F · Imperial
                    </button>
                  </div>
                </div>
                <label className="block">
                  <span className="text-[11.5px] text-[#9097A6]">Currency</span>
                  <input
                    value={currency}
                    onChange={e => setCurrency(e.target.value.toUpperCase())}
                    placeholder="EUR"
                    className="mt-1 w-full rounded-xl border border-white/[0.09] bg-[#161921] px-3 py-2 text-[13px] text-[#F4F6F9]"
                  />
                </label>
                <label className="block">
                  <span className="text-[11.5px] text-[#9097A6]">Electricity Rate ({currency}/kWh)</span>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max="1000"
                    value={kwhPrice}
                    onChange={e => setKwhPrice(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-white/[0.09] bg-[#161921] px-3 py-2 text-[13px] text-[#F4F6F9]"
                  />
                </label>
              </div>
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3">
              <p className="text-[12.5px] text-[#9097A6]">
                Each member gets their own optional account integrations (Google, Steam, presence) with Shared or Private visibility.
              </p>
              <div className="flex flex-wrap gap-2">
                {members.map(m => (
                  <div
                    key={m.id}
                    className="inline-flex items-center gap-2 rounded-xl border border-white/[0.08] bg-[#161921] px-3 py-1.5 text-[12.5px] text-[#F4F6F9]"
                  >
                    <span className="h-2 w-2 rounded-full bg-[#38BDF8]" />
                    <span className="font-medium">{m.name}</span>
                    <span className="text-[10.5px] uppercase text-[#9097A6]">{m.role}</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void removeMember(m)}
                      aria-label={`Remove ${m.name}`}
                      title={`Remove ${m.name}`}
                      className="ml-0.5 rounded-md p-0.5 text-[#9097A6] hover:bg-white/[0.08] hover:text-[#F87171] disabled:opacity-40 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
              <form onSubmit={e => void addMember(e)} className="flex gap-2">
                <input
                  value={newMemberName}
                  onChange={e => setNewMemberName(e.target.value)}
                  placeholder="Add household member name…"
                  className="flex-1 rounded-xl border border-white/[0.09] bg-[#161921] px-3 py-2 text-[13px] text-[#F4F6F9]"
                />
                <button
                  type="submit"
                  disabled={busy || !newMemberName.trim()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#1E222D] border border-white/[0.1] px-3.5 py-2 text-[12.5px] font-medium text-[#F4F6F9] hover:bg-[#272C3A] disabled:opacity-50 cursor-pointer"
                >
                  <UserPlus className="h-3.5 w-3.5" /> Add
                </button>
              </form>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] text-[#9097A6]">Choose a starter floor plan or customize rooms manually</span>
                {onOpenFloorBuilder && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenFloorBuilder();
                    }}
                    className="text-[12px] font-medium text-[#38BDF8] hover:text-[#7DD3FC] cursor-pointer"
                  >
                    Open Full Room Builder →
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {presets.map(p => {
                  const def = defs[p.id];
                  const firstFloor = def?.floors?.[0];
                  const active = selectedPreset === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setSelectedPreset(p.id)}
                      className={`flex items-center gap-3 rounded-xl border p-3 text-left transition-colors cursor-pointer ${
                        active
                          ? 'border-[#38BDF8] bg-[#38BDF8]/10'
                          : 'border-white/[0.07] bg-[#161921] hover:border-white/[0.15]'
                      }`}
                    >
                      <svg viewBox="0 0 60 60" className="h-12 w-12 shrink-0 rounded bg-[#0B0D12]">
                        {(firstFloor?.rooms || []).map((r, ri) => (
                          <rect
                            key={ri}
                            x={4 + r.x * 52}
                            y={4 + r.y * 52}
                            width={r.w * 52}
                            height={r.h * 52}
                            fill="rgba(255,255,255,0.04)"
                            stroke={active ? '#38BDF8' : 'rgba(255,255,255,0.22)'}
                            strokeWidth="1"
                          />
                        ))}
                      </svg>
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold text-[#F4F6F9]">{p.name}</div>
                        <div className="text-[11px] text-[#9097A6] line-clamp-2">{p.description}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3">
              <p className="text-[12.5px] text-[#9097A6]">
                Local bridges detected right now. You can pair or adjust tokens anytime in System → Integrations.
              </p>
              <div className={`grid grid-cols-1 ${unifiOk ? 'sm:grid-cols-2' : 'sm:grid-cols-3'} gap-2.5`}>
                {[
                  { name: 'Home Assistant', ok: haOk, detail: haOk ? `${householdSummary?.home_assistant?.entity_count ?? 0} entities` : 'Not configured' },
                  { name: 'Cloud AI (OpenAI / Gemini / Claude)', ok: cloudAiOk, detail: cloudAiOk ? 'API Key Ready' : 'Optional · Integrations' },
                  { name: 'Ollama Local AI', ok: ollamaOk, detail: ollamaOk ? ((status?.ollama?.models?.length ?? status?.local_models?.length ?? 0) > 0 ? `${status?.ollama?.models?.length ?? status?.local_models?.length ?? 0} models` : 'Connected · Pull model') : 'Optional' },
                  ...(unifiOk ? [{ name: 'UniFi Network', ok: true, detail: `${unifi?.aps?.length ?? 0} APs online` }] : []),
                ].map(item => (
                  <div key={item.name} className="rounded-xl border border-white/[0.07] bg-[#161921] p-3">
                    <div className="flex items-center justify-between">
                      <span className="text-[12.5px] font-semibold text-[#F4F6F9]">{item.name}</span>
                      <span className={`h-2 w-2 rounded-full ${item.ok ? 'bg-[#30D158]' : 'bg-[#64748B]'}`} />
                    </div>
                    <div className="mt-1 text-[11px] text-[#9097A6]">{item.detail}</div>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={() => {
                  apiJson<HomeConfigResponse>('/api/home/config', 'PUT', {
                    profile: { setup_completed: true },
                  })
                    .then(updated => onConfigUpdated(updated))
                    .catch(() => { /* Best-effort completion before opening Integrations. */ });
                  onClose();
                  setActiveTab('system');
                  setSystemSubTab('integrations');
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/[0.1] bg-[#161921] px-3 py-2 text-[12px] font-medium text-[#F4F6F9] hover:bg-[#1E222D] cursor-pointer"
              >
                <Plug className="h-3.5 w-3.5 text-[#38BDF8]" />
                Open Integrations Hub
              </button>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-white/[0.07] bg-[#0B0D12] px-5 py-3">
          <button
            type="button"
            disabled={step === 0 || busy}
            onClick={() => setStep(s => Math.max(0, s - 1))}
            className="rounded-lg border border-white/[0.08] px-3 py-1.5 text-[12px] text-[#9097A6] hover:text-[#F4F6F9] disabled:opacity-35 cursor-pointer"
          >
            Back
          </button>
          <div className="flex items-center gap-2">
            {step === 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void saveIdentityAndNext()}
                className="inline-flex items-center gap-1 rounded-lg bg-[#38BDF8] px-4 py-1.5 text-[12.5px] font-semibold text-[#090A0D] hover:bg-[#7DD3FC] cursor-pointer"
              >
                Next <ChevronRight className="h-3.5 w-3.5" />
              </button>
            )}
            {step === 1 && (
              <button
                type="button"
                onClick={() => setStep(2)}
                className="inline-flex items-center gap-1 rounded-lg bg-[#38BDF8] px-4 py-1.5 text-[12.5px] font-semibold text-[#090A0D] hover:bg-[#7DD3FC] cursor-pointer"
              >
                Next <ChevronRight className="h-3.5 w-3.5" />
              </button>
            )}
            {step === 2 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void applyPresetAndNext()}
                className="inline-flex items-center gap-1 rounded-lg bg-[#38BDF8] px-4 py-1.5 text-[12.5px] font-semibold text-[#090A0D] hover:bg-[#7DD3FC] cursor-pointer"
              >
                Apply &amp; Continue <ChevronRight className="h-3.5 w-3.5" />
              </button>
            )}
            {step === 3 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void finishWizard()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#30D158] px-4 py-1.5 text-[12.5px] font-semibold text-[#090A0D] hover:brightness-110 cursor-pointer"
              >
                <Check className="h-3.5 w-3.5" /> Finish Setup
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

