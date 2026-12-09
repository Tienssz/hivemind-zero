import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Calendar,
  Download,
  ExternalLink,
  Gamepad2,
  Globe,
  HeartPulse,
  Home,
  Lock,
  Music2,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  Tv,
  UserPlus,
  Volume2,
  Wifi,
} from 'lucide-react';
import { apiFetch, apiJson } from '../../lib/api';
import { useHivemind } from '../../lib/store';
import { Sheet, StatusDot } from '../../components/ui';
import type {
  CinemindSummary,
  HouseholdSummary,
  Layer2Provider,
  SystemStatus,
  UnifiOverview,
} from '../../lib/types';

export interface MemberIntegrationState {
  provider: string;
  enabled: boolean;
  shared: boolean;
  config: Record<string, string>;
  has_secret: boolean;
  last_status: string;
  last_checked: string;
  updated_at: string;
}

export interface HouseholdMember {
  id: string;
  name: string;
  role: string;
  accent: string;
  ha_person: string;
  cinemind_profile: string;
  sort_order: number;
  created_at: string;
  integrations: Record<string, MemberIntegrationState>;
}

export interface ProviderFieldSpec {
  key: string;
  label: string;
  placeholder: string;
  type: string;
}

export interface ProviderSpec {
  id: string;
  name: string;
  tagline: string;
  default_shared: boolean;
  fields: ProviderFieldSpec[];
  secret_field: {
    key: string;
    label: string;
    placeholder: string;
    help: string;
  } | null;
  help: string;
}

interface MembersResponse {
  members: HouseholdMember[];
  providers: ProviderSpec[];
}

interface VoicePreset {
  id: string;
  label: string;
}

interface PiperVoiceOption {
  id: string;
  label: string;
  size_mb: number;
  installed: boolean;
}

interface VoiceSettingsState {
  provider: 'piper' | 'elevenlabs';
  active_provider: 'piper' | 'elevenlabs';
  elevenlabs_configured: boolean;
  voice_id: string;
  model_id: string;
  presets: VoicePreset[];
  models: VoicePreset[];
  piper_engine_installed?: boolean;
  piper_model_installed?: boolean;
  piper_embedded_ready?: boolean;
  piper_voice?: string;
  piper_voices?: PiperVoiceOption[];
}

const ACCENTS = ['#38BDF8', '#F472B6', '#34D399', '#F59E0B', '#A78BFA', '#FB7185'];

const btn =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-white/[0.09] bg-[#161921] px-3 py-1.5 text-[12px] font-medium text-[#F4F6F9] transition-colors hover:bg-[#1E222D] disabled:opacity-45 cursor-pointer';
const primaryBtn =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg bg-[#38BDF8] px-3.5 py-1.5 text-[12px] font-semibold text-[#090A0D] transition-colors hover:bg-[#7DD3FC] disabled:opacity-45 cursor-pointer';
const fieldCls =
  'w-full rounded-lg bg-[#161921] border border-white/[0.09] px-3 py-2 text-[13px] text-[#F4F6F9] placeholder-[#64748B] focus:outline-none focus:border-[#38BDF8]/60';

function providerIcon(id: string) {
  switch (id) {
    case 'google':
      return <Calendar className="w-4 h-4 text-sky-400" />;
    case 'steam':
      return <Gamepad2 className="w-4 h-4 text-indigo-400" />;
    case 'withings':
      return <HeartPulse className="w-4 h-4 text-rose-400" />;
    case 'spotify':
      return <Music2 className="w-4 h-4 text-emerald-400" />;
    case 'ha_tracker':
      return <Home className="w-4 h-4 text-amber-400" />;
    case 'cinemind':
      return <Tv className="w-4 h-4 text-purple-400" />;
    default:
      return <Sparkles className="w-4 h-4 text-[#9097A6]" />;
  }
}

function authMethodLabel(method?: string | null): string {
  if (method === 'oauth') return 'OAuth connected';
  if (method === 'api_key') return 'API key configured';
  return 'Not signed in';
}

export const IntegrationsHub: React.FC<{
  status: SystemStatus | null;
  householdSummary: HouseholdSummary | null;
  unifi: UnifiOverview | null;
  cinemind: CinemindSummary | null;
  hostIp: string;
  tsReady: boolean;
  tsLabel: string;
  l2: Record<string, Layer2Provider | undefined>;
  startOAuth: (provider: string) => Promise<void>;
  onOpenAuthModal: (modal: { kind: 'oauth' | 'apikey' | 'ha' | 'tg' | 'ollama'; provider: string }) => void;
  showToast: (msg: string, tone: 'ok' | 'warn' | 'bad' | 'info') => void;
}> = ({
  status,
  householdSummary,
  unifi,
  cinemind,
  hostIp,
  tsReady,
  tsLabel,
  l2,
  startOAuth,
  onOpenAuthModal,
  showToast,
}) => {
  const { homeConfig, refreshStatus } = useHivemind();
  const blankSlate = Boolean(homeConfig?.blank_slate_mode);
  const voiceSvc = status?.services?.find(s => s.name === 'Voice Engine');
  const voiceSvcOk = Boolean(voiceSvc?.ok);
  const piperSidecarOk = Boolean(voiceSvc?.ok && voiceSvc?.url);
  const [members, setMembers] = useState<HouseholdMember[]>([]);
  const [providers, setProviders] = useState<ProviderSpec[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Voice Engine (Piper / ElevenLabs) Sheet
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettingsState | null>(null);
  const [voiceModalOpen, setVoiceModalOpen] = useState(false);
  const [vProvider, setVProvider] = useState<'piper' | 'elevenlabs'>('piper');
  const [vApiKey, setVApiKey] = useState('');
  const [vVoiceId, setVVoiceId] = useState('JBFqnCBsd6RMkjVDRZzb');
  const [vModelId, setVModelId] = useState('eleven_flash_v2_5');
  const [vPiperVoice, setVPiperVoice] = useState('en_US-lessac-medium');
  const [piperPullPct, setPiperPullPct] = useState<number | null>(null);
  const [ollamaPullPct, setOllamaPullPct] = useState<number | null>(null);
  const piperReady = voiceSvcOk || Boolean(voiceSettings?.piper_embedded_ready);

  // Add/Edit Member Sheet
  const [memberModal, setMemberModal] = useState<{ mode: 'add' | 'edit'; member?: HouseholdMember } | null>(null);
  const [mName, setMName] = useState('');
  const [mRole, setMRole] = useState('Member');
  const [mAccent, setMAccent] = useState('#38BDF8');
  const [mHaPerson, setMHaPerson] = useState('');
  const [mCinemind, setMCinemind] = useState('');

  // Confirm Delete Member
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Configure Integration Sheet
  const [integModal, setIntegModal] = useState<{ member: HouseholdMember; spec: ProviderSpec } | null>(null);
  const [iConfig, setIConfig] = useState<Record<string, string>>({});
  const [iSecret, setISecret] = useState('');
  const [iClearSecret, setIClearSecret] = useState(false);
  const [iShared, setIShared] = useState(true);
  const [iEnabled, setIEnabled] = useState(true);

  const loadMembers = useCallback(async () => {
    try {
      const data = await apiFetch<MembersResponse>('/api/members', { cache: 'no-store' });
      setMembers(data.members || []);
      setProviders(data.providers || []);
      setSelectedId(prev => {
        if (prev && (data.members || []).some(m => m.id === prev)) return prev;
        return data.members?.[0]?.id || '';
      });
    } catch {
      showToast('Failed to load family members', 'bad');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  const loadVoiceSettings = useCallback(async () => {
    try {
      const data = await apiFetch<VoiceSettingsState>('/api/voice/settings', { cache: 'no-store' });
      setVoiceSettings(data);
    } catch {
      // keep silent if voice endpoint unavailable
    }
  }, []);

  useEffect(() => {
    void loadMembers();
    void loadVoiceSettings();
  }, [loadMembers, loadVoiceSettings]);

  const openVoiceModal = () => {
    setVProvider(voiceSettings?.provider || 'piper');
    setVApiKey('');
    setVVoiceId(voiceSettings?.voice_id || 'JBFqnCBsd6RMkjVDRZzb');
    setVModelId(voiceSettings?.model_id || 'eleven_flash_v2_5');
    setVPiperVoice(voiceSettings?.piper_voice || 'en_US-lessac-medium');
    setVoiceModalOpen(true);
  };

  const pullPiperVoice = async (voiceId?: string) => {
    const targetVoice = voiceId || vPiperVoice || voiceSettings?.piper_voice || 'en_US-lessac-medium';
    setBusyKey('voice-pull-piper');
    setPiperPullPct(0);
    const poll = window.setInterval(async () => {
      try {
        const p = await apiFetch<{ active: boolean; percent: number }>('/api/integrations/voice/pull-piper/status', { cache: 'no-store' });
        if (typeof p.percent === 'number') setPiperPullPct(p.percent);
      } catch {
        // ignore transient poll errors while pulling
      }
    }, 450);
    try {
      const data = await apiJson<VoiceSettingsState>('/api/integrations/voice/pull-piper', 'POST', {
        voice: targetVoice,
      });
      setPiperPullPct(100);
      setVoiceSettings(data);
      if (data.piper_voice) setVPiperVoice(data.piper_voice);
      await refreshStatus(true);
      showToast(`Piper voice "${data.piper_voice || targetVoice}" downloaded & ready`, 'ok');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to download Piper voice', 'bad');
    } finally {
      window.clearInterval(poll);
      setBusyKey(null);
      setPiperPullPct(null);
    }
  };

  const saveVoiceSettings = async (closeAfter = true) => {
    setBusyKey('voice-save');
    try {
      const saved = await apiJson<VoiceSettingsState>('/api/integrations/voice', 'POST', {
        provider: vProvider,
        api_key: vApiKey.trim(),
        voice_id: vVoiceId.trim(),
        model_id: vModelId.trim(),
        piper_voice: vPiperVoice,
      });
      setVoiceSettings(saved);
      setVApiKey('');
      if (closeAfter) setVoiceModalOpen(false);
      showToast(
        saved.active_provider === 'elevenlabs'
          ? 'Voice Engine set to ElevenLabs Studio'
          : 'Voice Engine set to Local Piper (Offline Free)',
        'ok',
      );
      return saved;
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save voice settings', 'bad');
      return null;
    } finally {
      setBusyKey(null);
    }
  };

  const testVoicePlayback = async () => {
    setBusyKey('voice-test');
    try {
      const saved = await apiJson<VoiceSettingsState>('/api/integrations/voice', 'POST', {
        provider: vProvider,
        api_key: vApiKey.trim(),
        voice_id: vVoiceId.trim(),
        model_id: vModelId.trim(),
        piper_voice: vPiperVoice,
      });
      setVoiceSettings(saved);
      setVApiKey('');
      const res = await fetch('/api/voice/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hivemind': '1' },
        body: JSON.stringify({
          text: vProvider === 'elevenlabs' ? 'Hivemind studio voice online.' : 'Hivemind local voice online.',
          provider: vProvider,
        }),
      });
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || `TTS returned ${res.status}`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      audio.onerror = () => URL.revokeObjectURL(url);
      await audio.play();
      showToast(`Played ${vProvider === 'elevenlabs' ? 'ElevenLabs' : 'Local Piper'} sample`, 'ok');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Voice test failed', 'bad');
    } finally {
      setBusyKey(null);
    }
  };

  const clearVoiceKey = async () => {
    setBusyKey('voice-clear');
    try {
      await apiJson('/api/integrations/clear', 'POST', { integration: 'voice' });
      await loadVoiceSettings();
      setVProvider('piper');
      setVApiKey('');
      showToast('Cleared ElevenLabs API key; reverted to Local Piper', 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Clear failed', 'bad');
    } finally {
      setBusyKey(null);
    }
  };

  const activeMember = members.find(m => m.id === selectedId) ?? members[0] ?? null;

  const openAddMember = () => {
    setMName('');
    setMRole('Member');
    setMAccent(ACCENTS[members.length % ACCENTS.length]);
    setMHaPerson('');
    setMCinemind('');
    setMemberModal({ mode: 'add' });
  };

  const openEditMember = (m: HouseholdMember) => {
    setMName(m.name);
    setMRole(m.role);
    setMAccent(m.accent || '#38BDF8');
    setMHaPerson(m.ha_person || '');
    setMCinemind(m.cinemind_profile || '');
    setMemberModal({ mode: 'edit', member: m });
  };

  const saveMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memberModal) return;
    setBusyKey('member-save');
    try {
      if (memberModal.mode === 'add') {
        const created = await apiJson<HouseholdMember>('/api/members', 'POST', {
          name: mName,
          role: mRole,
          accent: mAccent,
          ha_person: mHaPerson,
          cinemind_profile: mCinemind,
        });
        setSelectedId(created.id);
        showToast(`Added ${created.name}`, 'ok');
      } else if (memberModal.member) {
        const updated = await apiJson<HouseholdMember>(
          `/api/members/${encodeURIComponent(memberModal.member.id)}`,
          'PUT',
          {
            name: mName,
            role: mRole,
            accent: mAccent,
            ha_person: mHaPerson,
            cinemind_profile: mCinemind,
          },
        );
        showToast(`Updated ${updated.name}`, 'ok');
      }
      setMemberModal(null);
      await loadMembers();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not save member', 'bad');
    } finally {
      setBusyKey(null);
    }
  };

  const deleteMember = async (member: HouseholdMember) => {
    setBusyKey(`del:${member.id}`);
    try {
      await apiJson(`/api/members/${encodeURIComponent(member.id)}`, 'DELETE', {});
      setConfirmDeleteId(null);
      showToast(`Removed ${member.name}`, 'info');
      await loadMembers();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Delete failed', 'bad');
    } finally {
      setBusyKey(null);
    }
  };

  const openConfigureInteg = (member: HouseholdMember, spec: ProviderSpec) => {
    const existing = member.integrations?.[spec.id];
    const cfg: Record<string, string> = {};
    for (const f of spec.fields) {
      cfg[f.key] = existing?.config?.[f.key] || '';
    }
    if (!existing) {
      if (spec.id === 'ha_tracker' && member.ha_person) cfg.entity_id = member.ha_person;
      if (spec.id === 'cinemind' && member.cinemind_profile) cfg.profile_name = member.cinemind_profile;
      if (spec.id === 'withings') cfg.health_profile = member.id;
    }
    setIConfig(cfg);
    setISecret('');
    setIClearSecret(false);
    setIShared(existing ? existing.shared : spec.default_shared);
    setIEnabled(existing ? existing.enabled : true);
    setIntegModal({ member, spec });
  };

  const saveIntegration = async (andTest = false) => {
    if (!integModal) return;
    const { member, spec } = integModal;
    setBusyKey(`save:${spec.id}`);
    try {
      await apiJson(
        `/api/members/${encodeURIComponent(member.id)}/integrations/${encodeURIComponent(spec.id)}`,
        'PUT',
        {
          enabled: iEnabled,
          shared: iShared,
          config: iConfig,
          secret: iSecret.trim() ? iSecret.trim() : null,
          clear_secret: iClearSecret,
        },
      );
      if (andTest) {
        const res = await apiJson<{ ok: boolean; summary: string }>(
          `/api/members/${encodeURIComponent(member.id)}/integrations/${encodeURIComponent(spec.id)}/test`,
          'POST',
          {},
        );
        showToast(res.summary || `${spec.name} connected`, 'ok');
      } else {
        showToast(`Saved ${spec.name} for ${member.name}`, 'ok');
      }
      setIntegModal(null);
      await loadMembers();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Save failed', 'bad');
    } finally {
      setBusyKey(null);
    }
  };

  const toggleShared = async (member: HouseholdMember, spec: ProviderSpec, existing: MemberIntegrationState) => {
    setBusyKey(`share:${spec.id}`);
    try {
      await apiJson(
        `/api/members/${encodeURIComponent(member.id)}/integrations/${encodeURIComponent(spec.id)}`,
        'PUT',
        {
          enabled: existing.enabled,
          shared: !existing.shared,
          config: existing.config || {},
        },
      );
      showToast(
        !existing.shared ? `${spec.name} is now shared in Smart Home` : `${spec.name} is now private to ${member.name}`,
        'ok',
      );
      await loadMembers();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Update failed', 'bad');
    } finally {
      setBusyKey(null);
    }
  };

  const testIntegration = async (member: HouseholdMember, spec: ProviderSpec) => {
    setBusyKey(`test:${spec.id}`);
    try {
      const res = await apiJson<{ ok: boolean; summary: string }>(
        `/api/members/${encodeURIComponent(member.id)}/integrations/${encodeURIComponent(spec.id)}/test`,
        'POST',
        {},
      );
      showToast(res.summary || `${spec.name} healthy`, 'ok');
      await loadMembers();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Connection test failed', 'bad');
    } finally {
      setBusyKey(null);
    }
  };

  const disconnectIntegration = async (member: HouseholdMember, spec: ProviderSpec) => {
    setBusyKey(`del:${spec.id}`);
    try {
      await apiJson(
        `/api/members/${encodeURIComponent(member.id)}/integrations/${encodeURIComponent(spec.id)}`,
        'DELETE',
        {},
      );
      showToast(`Disconnected ${spec.name} from ${member.name}`, 'info');
      await loadMembers();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Disconnect failed', 'bad');
    } finally {
      setBusyKey(null);
    }
  };

  const haInfo = householdSummary?.home_assistant;
  const tgInfo = householdSummary?.telegram;
  const matterCont = (status?.docker || []).find(c => c.name === 'matter-server');
  const matterOk = matterCont?.state === 'running';
  const hueRooms = unifi?.hue?.rooms || [];
  const hueLightsCount = hueRooms.reduce((sum, r) => sum + (r.lights_total || 0), 0);

  return (
    <div className="space-y-8">
      {/* TIER 1: GENERAL / HOUSEHOLD INTEGRATIONS */}
      <div className="space-y-4">
        <div>
          <h2 className="text-[12px] font-semibold uppercase tracking-wider text-[#9097A6]">
            General Household Integrations
          </h2>
          <p className="text-[12.5px] text-[#9097A6] mt-0.5">
            Shared home infrastructure, smart bridges, and AI engines available across Hivemind.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-[#F4F6F9]">Home Assistant</h3>
                <StatusDot ok={Boolean(haInfo?.reachable)} label={haInfo?.reachable ? `${haInfo.entity_count} entities` : 'Offline'} />
              </div>
              <p className="text-[12px] text-[#9097A6] mt-1">Core device bus · Hue, Matter, sensors &amp; automations</p>
            </div>
            <button type="button" onClick={() => onOpenAuthModal({ kind: 'ha', provider: 'Home Assistant' })} className={btn + ' self-start'}>
              Update Token
            </button>
          </div>

          <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-[#F4F6F9]">Philips Hue Bridge</h3>
                <StatusDot ok={Boolean(unifi?.hue?.available)} label={unifi?.hue?.available ? `${hueRooms.length} rooms · ${hueLightsCount} bulbs` : 'Offline'} />
              </div>
              <p className="text-[12px] text-[#9097A6] mt-1">Room lighting, scenes, stair indicators &amp; Backyard Guardian</p>
            </div>
            <span className="text-[11.5px] text-[#9097A6]">Bridged via Home Assistant</span>
          </div>

          <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-[#F4F6F9]">Matter / Thread (Tado X)</h3>
                <StatusDot ok={matterOk} label={matterOk ? 'Running' : 'Stopped'} />
              </div>
              <p className="text-[12px] text-[#9097A6] mt-1">Local <code className="text-[11px]">python-matter-server</code> over IPv6 LAN</p>
            </div>
            <span className="text-[11.5px] text-[#9097A6]">{matterCont?.status || 'Port 5580'}</span>
          </div>

          <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-[#F4F6F9]">UniFi Network</h3>
                <StatusDot
                  ok={Boolean(unifi?.connected)}
                  label={unifi?.connected ? `${unifi.aps?.length ?? 0} APs · ${unifi.clients?.length ?? 0} Wi-Fi` : 'Not configured'}
                />
              </div>
              <p className="text-[12px] text-[#9097A6] mt-1">Wi-Fi client telemetry &amp; AP radio management</p>
            </div>
            {unifi?.connected ? (
              <a
                href={`https://${hostIp}:8443`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[12px] text-[#38BDF8] hover:underline self-start"
              >
                <Wifi className="w-3.5 h-3.5" /> Open UniFi Console <ExternalLink className="w-3 h-3" />
              </a>
            ) : (
              <span className="text-[11.5px] text-[#9097A6]">Configure UNIFI_HOST &amp; UNIFI_API_KEY in .env</span>
            )}
          </div>

          {(!blankSlate || Boolean(cinemind?.available)) && (
          <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-[#F4F6F9]">CineMind Cinema</h3>
                <StatusDot ok={Boolean(cinemind?.available)} label={cinemind?.available ? 'Connected' : 'Offline'} />
              </div>
              <p className="text-[12px] text-[#9097A6] mt-1">Shared household movie nights &amp; Samsung TV streaming</p>
            </div>
            <a
              href={`http://${hostIp}:7314`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[12px] text-[#38BDF8] hover:underline self-start"
            >
              <Tv className="w-3.5 h-3.5" /> Open CineMind <ExternalLink className="w-3 h-3" />
            </a>
          </div>
          )}

          <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-[#F4F6F9]">Telegram &amp; Tailscale</h3>
                <StatusDot ok={Boolean(tgInfo?.configured) && tsReady} label={tgInfo?.configured ? (tsReady ? 'Both Active' : 'Bot Active') : 'Setup'} />
              </div>
              <p className="text-[12px] text-[#9097A6] mt-1">Mobile bot alerts &amp; encrypted remote mesh</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => onOpenAuthModal({ kind: 'tg', provider: 'Telegram' })} className={btn}>
                Telegram Bot
              </button>
              <button type="button" onClick={() => void startOAuth('tailscale')} className={btn}>
                {tsReady ? 'Tailscale OK' : `Tailscale (${tsLabel})`}
              </button>
            </div>
          </div>

          <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-[#F4F6F9]">Voice Engine (TTS)</h3>
                <StatusDot
                  ok={Boolean(voiceSettings?.elevenlabs_configured) || piperReady}
                  label={
                    voiceSettings?.active_provider === 'elevenlabs' && voiceSettings?.elevenlabs_configured
                      ? 'ElevenLabs Studio'
                      : piperReady
                        ? 'Local Piper (Free)'
                        : 'Not Configured'
                  }
                />
              </div>
              <p className="text-[12px] text-[#9097A6] mt-1">
                Offline CPU Piper voice by default, or optional ElevenLabs Studio TTS
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {!piperReady && voiceSettings?.piper_engine_installed !== false && (
                <button
                  type="button"
                  onClick={() => void pullPiperVoice()}
                  disabled={Boolean(busyKey)}
                  className={primaryBtn}
                >
                  <Download className="w-3.5 h-3.5" />
                  {busyKey === 'voice-pull-piper' ? `Downloading… ${piperPullPct ?? 0}%` : 'Pull Piper Voice (~63 MB)'}
                </button>
              )}
              <button type="button" onClick={openVoiceModal} className={btn}>
                <Volume2 className="w-3.5 h-3.5 text-[#38BDF8]" /> Configure Voice
              </button>
            </div>
          </div>
        </div>

        {/* AI Engines compact row */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 pt-1">
          {([
            { id: 'codex', label: 'OpenAI / Codex' },
            { id: 'gemini', label: 'Google Gemini' },
            { id: 'claude', label: 'Anthropic Claude' },
            { id: 'antigravity', label: 'Antigravity' },
          ] as const).map(({ id: p, label }) => {
            const info = l2[p];
            const showOAuth = p !== 'antigravity' && p !== 'claude' && Boolean(info?.installed);
            return (
              <div key={p} className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-col justify-between gap-4">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[14px] font-semibold text-[#F4F6F9]">{label}</h3>
                    <StatusDot ok={Boolean(info?.ready)} label={info?.ready ? 'Ready' : 'Add Key'} />
                  </div>
                  <p className="text-[12px] text-[#9097A6] mt-1">
                    {info?.account || authMethodLabel(info?.auth_method)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {showOAuth && (
                    <button type="button" onClick={() => void startOAuth(p)} className={btn}>
                      OAuth Login
                    </button>
                  )}
                  <button type="button" onClick={() => onOpenAuthModal({ kind: 'apikey', provider: p })} className={btn}>
                    API Key
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {/* Local Ollama AI card */}
        {(() => {
          const ollamaOk = Boolean(status?.ollama?.ok);
          const ollamaModels = status?.ollama?.models || [];
          const ollamaUrl = status?.ollama?.url || '';
          const pullModel = async () => {
            setBusyKey('ollama-pull');
            setOllamaPullPct(0);
            const poll = window.setInterval(async () => {
              try {
                const p = await apiFetch<{ active: boolean; percent: number }>('/api/integrations/ollama/pull/status', { cache: 'no-store' });
                if (typeof p.percent === 'number') setOllamaPullPct(p.percent);
              } catch {
                // ignore transient poll errors while pulling
              }
            }, 500);
            try {
              const res = await apiJson<{ ok: boolean; model: string }>('/api/integrations/ollama/pull', 'POST', {});
              setOllamaPullPct(100);
              showToast(`Pulled ${res.model} for local AI`, 'ok');
              await refreshStatus(true);
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Failed to pull model', 'bad');
            } finally {
              window.clearInterval(poll);
              setBusyKey(null);
              setOllamaPullPct(null);
            }
          };
          return (
            <div className="rounded-2xl bg-[#101217] border border-white/[0.07] p-5 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2.5">
                  <h3 className="text-[14px] font-semibold text-[#F4F6F9]">Local Ollama AI</h3>
                  <StatusDot
                    ok={ollamaOk && ollamaModels.length > 0}
                    label={
                      ollamaOk && ollamaModels.length > 0
                        ? `Online · ${ollamaModels.length} model${ollamaModels.length === 1 ? '' : 's'}`
                        : ollamaOk
                          ? 'Connected · Pull model'
                          : 'Not connected'
                    }
                  />
                </div>
                <p className="text-[12px] text-[#9097A6]">
                  {ollamaOk
                    ? `${ollamaUrl || 'http://ollama:11434'} · ${ollamaModels.length ? ollamaModels.slice(0, 4).join(', ') : 'No local models downloaded yet'}`
                    : 'Run docker compose --profile local-ai up -d or connect an external Ollama URL'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {ollamaOk && ollamaModels.length === 0 && (
                  <button
                    type="button"
                    disabled={Boolean(busyKey)}
                    onClick={() => void pullModel()}
                    className={primaryBtn}
                  >
                    {busyKey === 'ollama-pull' ? `Downloading… ${ollamaPullPct ?? 0}%` : 'Pull qwen2.5:3b'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenAuthModal({ kind: 'ollama', provider: 'Ollama Local AI' })}
                  className={btn}
                >
                  Configure URL
                </button>
              </div>
            </div>
          );
        })()}
      </div>

      {/* TIER 2: FAMILY MEMBERS & PERSONAL INTEGRATIONS */}
      <div className="space-y-4 border-t border-white/[0.07] pt-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-[12px] font-semibold uppercase tracking-wider text-[#9097A6]">
              Family Members &amp; Personal Accounts
            </h2>
            <p className="text-[12.5px] text-[#9097A6] mt-0.5">
              Link personal accounts per person (Google Calendar, Steam, Withings, Spotify) and choose what to share on Home.
            </p>
          </div>
          <button type="button" onClick={openAddMember} className={primaryBtn}>
            <UserPlus className="w-3.5 h-3.5" /> Add Member
          </button>
        </div>

        {/* Member selector strip */}
        <div className="flex flex-wrap items-center gap-2">
          {members.map(m => {
            const active = activeMember?.id === m.id;
            const linkedCount = Object.values(m.integrations || {}).filter(i => i.enabled).length;
            return (
              <button
                key={m.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setSelectedId(m.id);
                  setConfirmDeleteId(null);
                }}
                className={`inline-flex items-center gap-2.5 rounded-xl border px-3.5 py-2 text-left transition-colors cursor-pointer ${
                  active
                    ? 'border-[#38BDF8]/50 bg-[#1E222D] text-[#F4F6F9]'
                    : 'border-white/[0.07] bg-[#101217] text-[#9097A6] hover:text-[#F4F6F9] hover:bg-[#161921]'
                }`}
              >
                <span
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[11px] font-bold text-[#090A0D]"
                  style={{ backgroundColor: m.accent || '#38BDF8' }}
                >
                  {m.name.slice(0, 2).toUpperCase()}
                </span>
                <span>
                  <span className="block text-[13px] font-semibold leading-tight text-[#F4F6F9]">{m.name}</span>
                  <span className="block text-[11px] text-[#9097A6]">
                    {m.role} · {linkedCount} linked
                  </span>
                </span>
              </button>
            );
          })}
          {loading && <span className="text-[12px] text-[#9097A6]">Loading members…</span>}
        </div>

        {/* Active member profile & personal integration cards */}
        {activeMember && (
          <div className="rounded-2xl border border-white/[0.08] bg-[#101217] p-5 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-4">
              <div className="flex items-center gap-3">
                <span
                  className="grid h-10 w-10 place-items-center rounded-full text-sm font-bold text-[#090A0D]"
                  style={{ backgroundColor: activeMember.accent || '#38BDF8' }}
                >
                  {activeMember.name.slice(0, 2).toUpperCase()}
                </span>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-[16px] font-semibold text-[#F4F6F9]">{activeMember.name}</h3>
                    <span className="rounded-full bg-[#161921] border border-white/[0.08] px-2.5 py-0.5 text-[11px] text-[#C2C7D0]">
                      {activeMember.role}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2 mt-1 text-[11.5px] text-[#9097A6]">
                    <span>HA Person: {activeMember.ha_person || 'Not linked'}</span>
                    {(!blankSlate || Boolean(cinemind?.available)) && (
                      <>
                        <span>·</span>
                        <span>CineMind: {activeMember.cinemind_profile || 'Not linked'}</span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => openEditMember(activeMember)} className={btn}>
                  <Pencil className="w-3.5 h-3.5" /> Edit Member
                </button>
                {confirmDeleteId === activeMember.id ? (
                  <div className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1">
                    <span className="text-[12px] text-rose-200">Remove {activeMember.name}?</span>
                    <button
                      type="button"
                      disabled={busyKey === `del:${activeMember.id}`}
                      onClick={() => void deleteMember(activeMember)}
                      className="rounded bg-rose-500 px-2 py-0.5 text-[11px] font-semibold text-white cursor-pointer"
                    >
                      Confirm
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(null)}
                      className="rounded px-1.5 py-0.5 text-[11px] text-[#C2C7D0] hover:text-white cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(activeMember.id)}
                    className={btn + ' hover:border-rose-400/40 hover:text-rose-200'}
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Delete
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {providers.filter(spec => !blankSlate || Boolean(cinemind?.available) || spec.id !== 'cinemind').map(spec => {
                const state = activeMember.integrations?.[spec.id];
                const connected = Boolean(state && state.enabled);
                return (
                  <div
                    key={spec.id}
                    className="rounded-xl border border-white/[0.07] bg-[#161921]/75 p-4 flex flex-col justify-between gap-3"
                  >
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2">
                          {providerIcon(spec.id)}
                          <h4 className="text-[13.5px] font-semibold text-[#F4F6F9]">{spec.name}</h4>
                        </div>
                        <StatusDot ok={connected} label={connected ? 'Linked' : 'Off'} />
                      </div>
                      <p className="text-[12px] text-[#9097A6] leading-relaxed">{spec.tagline}</p>

                      {state && (
                        <div className="rounded-lg bg-[#0B0D12] border border-white/[0.06] px-2.5 py-2 text-[11.5px] space-y-1">
                          {Object.entries(state.config || {}).map(([k, v]) => (
                            <div key={k} className="truncate text-[#C2C7D0]">
                              <span className="text-[#64748B]">{k}: </span>
                              <span className="font-mono">{v}</span>
                            </div>
                          ))}
                          {state.has_secret && <div className="text-emerald-300/90">Secret stored cleanly in vault</div>}
                          {state.last_status && (
                            <div className="text-[#9097A6] flex items-center gap-1 pt-0.5">
                              <Activity className="w-3 h-3 text-sky-400 shrink-0" />
                              <span className="truncate">{state.last_status}</span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="space-y-2 pt-1">
                      {state && (
                        <button
                          type="button"
                          disabled={busyKey === `share:${spec.id}`}
                          onClick={() => void toggleShared(activeMember, spec, state)}
                          className={`w-full inline-flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition-colors cursor-pointer ${
                            state.shared
                              ? 'border-emerald-400/35 bg-emerald-400/10 text-emerald-200'
                              : 'border-white/[0.08] bg-[#101217] text-[#9097A6] hover:text-[#F4F6F9]'
                          }`}
                        >
                          <span className="inline-flex items-center gap-1.5">
                            {state.shared ? <Globe className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                            {state.shared ? 'Shared on Home' : `Private to ${activeMember.name}`}
                          </span>
                          <span className="text-[10.5px] uppercase tracking-wider opacity-80">Toggle</span>
                        </button>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => openConfigureInteg(activeMember, spec)}
                          className={btn + ' flex-1'}
                        >
                          {state ? 'Configure' : <><Plus className="w-3.5 h-3.5" /> Connect</>}
                        </button>
                        {state && (
                          <>
                            <button
                              type="button"
                              disabled={busyKey === `test:${spec.id}`}
                              onClick={() => void testIntegration(activeMember, spec)}
                              className={btn}
                            >
                              {busyKey === `test:${spec.id}` ? '…' : 'Test'}
                            </button>
                            <button
                              type="button"
                              aria-label={`Disconnect ${spec.name}`}
                              disabled={busyKey === `del:${spec.id}`}
                              onClick={() => void disconnectIntegration(activeMember, spec)}
                              className={btn + ' px-2.5 text-[#9097A6] hover:text-rose-200'}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Add / Edit Member Sheet */}
      <Sheet
        open={Boolean(memberModal)}
        onClose={() => setMemberModal(null)}
        title={memberModal?.mode === 'edit' ? `Edit ${memberModal.member?.name}` : 'Add Family Member'}
        subtitle="Household profiles keep personal accounts separate while letting you share selected feeds."
      >
        <form onSubmit={e => void saveMember(e)} className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-[12px] font-medium text-[#C2C7D0]">Name</span>
            <input
              required
              maxLength={40}
              value={mName}
              onChange={e => setMName(e.target.value)}
              placeholder="e.g. Owner, Partner, Guest"
              className={fieldCls}
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-[12px] font-medium text-[#C2C7D0]">Role</span>
            <input
              maxLength={24}
              value={mRole}
              onChange={e => setMRole(e.target.value)}
              placeholder="Owner / Member / Guest"
              className={fieldCls}
            />
          </label>
          <div className="space-y-1.5">
            <span className="block text-[12px] font-medium text-[#C2C7D0]">Accent Color</span>
            <div className="flex flex-wrap gap-2">
              {ACCENTS.map(c => (
                <button
                  key={c}
                  type="button"
                  aria-label={`Color ${c}`}
                  onClick={() => setMAccent(c)}
                  className={`h-8 w-8 rounded-full border-2 cursor-pointer ${
                    mAccent === c ? 'border-white scale-110' : 'border-transparent opacity-75'
                  }`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </div>
          </div>
          <label className="block space-y-1.5">
            <span className="text-[12px] font-medium text-[#C2C7D0]">HA Person Entity (optional)</span>
            <input
              value={mHaPerson}
              onChange={e => setMHaPerson(e.target.value)}
              placeholder="person.owner"
              className={fieldCls}
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-[12px] font-medium text-[#C2C7D0]">CineMind Profile (optional)</span>
            <input
              value={mCinemind}
              onChange={e => setMCinemind(e.target.value)}
              placeholder="Owner or Partner"
              className={fieldCls}
            />
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setMemberModal(null)} className={btn}>
              Cancel
            </button>
            <button type="submit" disabled={busyKey === 'member-save'} className={primaryBtn}>
              {memberModal?.mode === 'edit' ? 'Save Changes' : 'Add Member'}
            </button>
          </div>
        </form>
      </Sheet>

      {/* Configure Integration Sheet */}
      <Sheet
        open={Boolean(integModal)}
        onClose={() => setIntegModal(null)}
        title={integModal ? `${integModal.spec.name} · ${integModal.member.name}` : 'Configure'}
        subtitle={integModal?.spec.help}
      >
        {integModal && (
          <form
            onSubmit={e => {
              e.preventDefault();
              void saveIntegration(true);
            }}
            className="space-y-4"
          >
            {integModal.spec.fields.map(f => (
              <label key={f.key} className="block space-y-1.5">
                <span className="text-[12px] font-medium text-[#C2C7D0]">{f.label}</span>
                <input
                  type={f.type || 'text'}
                  value={iConfig[f.key] || ''}
                  onChange={e => setIConfig(prev => ({ ...prev, [f.key]: e.target.value }))}
                  placeholder={f.placeholder}
                  className={fieldCls}
                />
              </label>
            ))}

            {integModal.spec.secret_field && (
              <div className="space-y-1.5">
                <label className="block space-y-1.5">
                  <span className="text-[12px] font-medium text-[#C2C7D0]">
                    {integModal.spec.secret_field.label}
                  </span>
                  <input
                    type="password"
                    value={iSecret}
                    onChange={e => setISecret(e.target.value)}
                    placeholder={
                      integModal.member.integrations?.[integModal.spec.id]?.has_secret
                        ? '•••••• (saved — enter new value to replace)'
                        : integModal.spec.secret_field.placeholder
                    }
                    className={fieldCls}
                  />
                </label>
                <p className="text-[11.5px] text-[#9097A6]">{integModal.spec.secret_field.help}</p>
                {integModal.member.integrations?.[integModal.spec.id]?.has_secret && (
                  <label className="inline-flex items-center gap-2 text-[12px] text-[#9097A6] cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      checked={iClearSecret}
                      onChange={e => setIClearSecret(e.target.checked)}
                    />
                    <span>Clear existing stored secret</span>
                  </label>
                )}
              </div>
            )}

            <div className="rounded-xl border border-white/[0.08] bg-[#161921] p-3 space-y-2">
              <label className="flex items-center justify-between gap-2 text-[13px] text-[#F4F6F9] cursor-pointer">
                <span>Enable integration</span>
                <input type="checkbox" checked={iEnabled} onChange={e => setIEnabled(e.target.checked)} />
              </label>
              <label className="flex items-center justify-between gap-2 text-[13px] text-[#F4F6F9] cursor-pointer">
                <span>Share status on Smart Home dashboard</span>
                <input type="checkbox" checked={iShared} onChange={e => setIShared(e.target.checked)} />
              </label>
            </div>

            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <button type="button" onClick={() => setIntegModal(null)} className={btn}>
                Cancel
              </button>
              <button type="button" onClick={() => void saveIntegration(false)} disabled={Boolean(busyKey)} className={btn}>
                Save
              </button>
              <button type="submit" disabled={Boolean(busyKey)} className={primaryBtn}>
                Save &amp; Test
              </button>
            </div>
          </form>
        )}
      </Sheet>

      {/* Voice Engine (Piper / ElevenLabs) Sheet */}
      <Sheet
        open={voiceModalOpen}
        onClose={() => setVoiceModalOpen(false)}
        title="Voice Engine (TTS)"
        subtitle="Use zero-cost local Piper CPU voice or switch to ElevenLabs Studio TTS."
      >
        <form
          onSubmit={e => {
            e.preventDefault();
            void saveVoiceSettings(true);
          }}
          className="space-y-4"
        >
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setVProvider('piper')}
              className={`rounded-xl border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                vProvider === 'piper'
                  ? 'border-[#38BDF8]/60 bg-[#1E222D] text-[#F4F6F9]'
                  : 'border-white/[0.08] bg-[#161921] text-[#9097A6] hover:text-[#F4F6F9]'
              }`}
            >
              <span className="block text-[13px] font-semibold">Local Piper</span>
              <span className="block text-[11px] text-[#9097A6]">Offline CPU · Free</span>
            </button>
            <button
              type="button"
              onClick={() => setVProvider('elevenlabs')}
              className={`rounded-xl border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                vProvider === 'elevenlabs'
                  ? 'border-[#38BDF8]/60 bg-[#1E222D] text-[#F4F6F9]'
                  : 'border-white/[0.08] bg-[#161921] text-[#9097A6] hover:text-[#F4F6F9]'
              }`}
            >
              <span className="block text-[13px] font-semibold">ElevenLabs</span>
              <span className="block text-[11px] text-[#9097A6]">Studio TTS · Auto-fallback</span>
            </button>
          </div>

          {vProvider === 'piper' && (() => {
            const selectedVoiceMeta = voiceSettings?.piper_voices?.find(v => v.id === vPiperVoice);
            const selectedInstalled = Boolean(selectedVoiceMeta?.installed);
            const selectedIsActive = vPiperVoice === (voiceSettings?.piper_voice || 'en_US-lessac-medium');
            return (
              <div className="space-y-3 rounded-xl border border-white/[0.08] bg-[#161921] p-3.5">
                {piperSidecarOk ? (
                  <p className="text-[12px] text-emerald-300 leading-relaxed">
                    Local Piper HTTP sidecar is online and ready for zero-cost offline voice output.
                  </p>
                ) : (
                  <>
                    <p className="text-[12px] text-[#9097A6] leading-relaxed">
                      {voiceSettings?.piper_embedded_ready
                        ? `Embedded CPU Piper voice (${voiceSettings.piper_voice}) is active — switch voices or download another below.`
                        : 'Download an offline CPU Piper voice model directly into Hivemind (~63 MB, runs in-process with zero extra containers).'}
                    </p>
                    {voiceSettings?.piper_engine_installed !== false && (
                      <div className="flex flex-wrap items-end gap-2">
                        <label className="flex-1 min-w-[200px] space-y-1">
                          <span className="text-[11.5px] font-medium text-[#C2C7D0]">Piper Voice Model</span>
                          <select
                            value={vPiperVoice}
                            onChange={e => setVPiperVoice(e.target.value)}
                            className={fieldCls}
                          >
                            {(voiceSettings?.piper_voices || [
                              { id: 'en_US-lessac-medium', label: 'Lessac (US English · Medium · ~63 MB)', size_mb: 63, installed: false },
                              { id: 'en_GB-alba-medium', label: 'Alba (UK English · Medium · ~63 MB)', size_mb: 63, installed: false },
                            ]).map(v => (
                              <option key={v.id} value={v.id}>
                                {v.label}{v.installed ? ' · Installed' : ''}
                              </option>
                            ))}
                          </select>
                        </label>
                        {!selectedInstalled ? (
                          <button
                            type="button"
                            onClick={() => void pullPiperVoice(vPiperVoice)}
                            disabled={Boolean(busyKey)}
                            className={primaryBtn}
                          >
                            <Download className="w-3.5 h-3.5" />
                            {busyKey === 'voice-pull-piper' ? `Downloading… ${piperPullPct ?? 0}%` : 'Pull Piper Voice'}
                          </button>
                        ) : !selectedIsActive ? (
                          <button
                            type="button"
                            onClick={() => void saveVoiceSettings(false)}
                            disabled={Boolean(busyKey)}
                            className={primaryBtn}
                          >
                            Switch Voice
                          </button>
                        ) : null}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })()}

          {vProvider === 'elevenlabs' && (
            <div className="space-y-3 rounded-xl border border-white/[0.08] bg-[#161921] p-3.5">
              <label className="block space-y-1.5">
                <span className="text-[12px] font-medium text-[#C2C7D0]">ElevenLabs API Key</span>
                <input
                  type="password"
                  value={vApiKey}
                  onChange={e => setVApiKey(e.target.value)}
                  placeholder={
                    voiceSettings?.elevenlabs_configured
                      ? '•••••• (saved — enter new key to replace)'
                      : 'xi-api-key...'
                  }
                  className={fieldCls}
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-[12px] font-medium text-[#C2C7D0]">Voice Preset</span>
                <select
                  value={
                    (voiceSettings?.presets || []).some(pr => pr.id === vVoiceId) ? vVoiceId : 'custom'
                  }
                  onChange={e => {
                    if (e.target.value !== 'custom') setVVoiceId(e.target.value);
                  }}
                  className={fieldCls}
                >
                  {(voiceSettings?.presets || [
                    { id: 'JBFqnCBsd6RMkjVDRZzb', label: 'George (Warm British Narrator)' },
                    { id: '21m00Tcm4TlvDq8ikWAM', label: 'Rachel (Calm & Clear)' },
                  ]).map(pr => (
                    <option key={pr.id} value={pr.id}>
                      {pr.label}
                    </option>
                  ))}
                  <option value="custom">Custom Voice ID...</option>
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="text-[12px] font-medium text-[#C2C7D0]">Voice ID</span>
                <input
                  type="text"
                  value={vVoiceId}
                  onChange={e => setVVoiceId(e.target.value)}
                  placeholder="JBFqnCBsd6RMkjVDRZzb"
                  className={fieldCls}
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-[12px] font-medium text-[#C2C7D0]">Model</span>
                <select
                  value={vModelId}
                  onChange={e => setVModelId(e.target.value)}
                  className={fieldCls}
                >
                  {(voiceSettings?.models || [
                    { id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5 (Fast / Low Latency)' },
                    { id: 'eleven_multilingual_v2', label: 'Eleven Multilingual v2 (Expressive)' },
                  ]).map(m => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <div>
              {voiceSettings?.elevenlabs_configured && (
                <button
                  type="button"
                  onClick={() => void clearVoiceKey()}
                  disabled={Boolean(busyKey)}
                  className={btn + ' text-rose-300 border-rose-500/30'}
                >
                  Clear Key
                </button>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => setVoiceModalOpen(false)} className={btn}>
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void testVoicePlayback()}
                disabled={Boolean(busyKey) || (vProvider === 'piper' && !piperReady)}
                title={vProvider === 'piper' && !piperReady ? 'Click Pull Piper Voice (~63 MB) or switch to ElevenLabs to test voice' : undefined}
                className={btn}
              >
                <Volume2 className="w-3.5 h-3.5" /> Test Voice
              </button>
              <button type="submit" disabled={Boolean(busyKey)} className={primaryBtn}>
                Save
              </button>
            </div>
          </div>
        </form>
      </Sheet>
    </div>
  );
};
