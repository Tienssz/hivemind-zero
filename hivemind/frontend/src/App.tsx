import React, { useEffect } from 'react';
import { Brain, Command, Download, HeartPulse, Home, MessageSquare, Moon, Search, Settings, Workflow, X } from 'lucide-react';
import { apiFetch, apiJson } from './lib/api';
import { HivemindProvider, useHivemind } from './lib/store';
import type { NavTab } from './lib/types';
import { TriadMark } from './components/TriadMark';
import { CommandPalette } from './components/CommandPalette';
import { AmbientOverlay } from './components/AmbientOverlay';
import { ToastStack } from './components/ui';
import { HomeView } from './features/home/HomeView';
import { FloorPlanBuilderSheet } from './features/home/FloorPlanBuilderSheet';
import { SetupWizardModal } from './features/home/SetupWizardModal';
import { DEFAULT_TOWNHOUSE_ARCHITECTURE } from './features/home/architecture';
import { attemptStaleChunkReload, isChunkLoadError, reportIncident } from './lib/incidents';

function RouteUnavailable({ name, error }: { name: string; error: unknown }) {
  const { setActiveTab } = useHivemind();
  const [incident, setIncident] = React.useState('');
  useEffect(() => {
    let observing = true;
    void reportIncident('unhandled_error', error).then(code => { if (observing) setIncident(code); });
    return () => { observing = false; };
  }, [error]);
  return (
    <section className="rounded-2xl border border-white/[0.07] bg-[#101217] p-5">
      <h1 className="text-xl font-semibold">Couldn’t load {name}</h1>
      <p className="mt-2 text-sm text-[#9097A6]">Reload the portal to try again, or continue from Home.</p>
      <p role="status" className="mt-2 text-sm text-[#9097A6]">{incident ? 'Ref: ' + incident : ''}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" className="min-h-11 rounded-lg bg-[#161921] px-3 text-sm"
          onClick={() => location.reload()}>Reload portal</button>
        <button type="button" className="min-h-11 rounded-lg bg-[#161921] px-3 text-sm"
          onClick={() => {
            setActiveTab('home');
            for (const home of document.querySelectorAll<HTMLButtonElement>('[data-home-nav]')) {
              if (home.getClientRects().length) { home.focus(); break; }
            }
          }}>Back to Home</button>
      </div>
    </section>
  );
}

// Split at explicit navigation, not on initial Home load. Only chunk import failures
// stay in the shell; exceptions while rendering still use the app's ErrorBoundary.
function loadRoute(name: string, load: () => Promise<{ default: React.ComponentType }>) {
  return React.lazy(() =>
    load().catch(error => {
      if (isChunkLoadError(error) && attemptStaleChunkReload()) {
        return { default: () => <div className="p-6 text-sm text-[#9097A6]">Updating portal…</div> };
      }
      return { default: () => <RouteUnavailable name={name} error={error} /> };
    }),
  );
}
const AskView = loadRoute('Ask', () => import('./features/ask/AskView').then(module => ({ default: module.AskView })));
const MemoryView = loadRoute('Memory', () => import('./features/memory/MemoryView').then(module => ({ default: module.MemoryView })));
const SystemView = loadRoute('System', () => import('./features/system/SystemView').then(module => ({ default: module.SystemView })));
const AutomationsView = loadRoute('Automations', () => import('./features/automations/AutomationsView').then(module => ({ default: module.AutomationsView })));
const HealthView = loadRoute('Health', () => import('./features/health/HealthEntry').then(module => ({ default: module.HealthEntry })));

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: React.ReactNode }> = [
  { id: 'home', label: 'Home', icon: <Home className="w-[18px] h-[18px]" strokeWidth={1.6} /> },
  { id: 'ask', label: 'Ask', icon: <MessageSquare className="w-[18px] h-[18px]" strokeWidth={1.6} /> },
  { id: 'automations', label: 'Automations', icon: <Workflow className="w-[18px] h-[18px]" strokeWidth={1.6} /> },
  { id: 'memory', label: 'Memory', icon: <Brain className="w-[18px] h-[18px]" strokeWidth={1.6} /> },
  { id: 'health', label: 'Health', icon: <HeartPulse className="w-[18px] h-[18px]" strokeWidth={1.6} /> },
  { id: 'system', label: 'System', icon: <Settings className="w-[18px] h-[18px]" strokeWidth={1.6} /> },
];

const Shell: React.FC = () => {
  const {
    activeTab,
    setActiveTab,
    setCommandPaletteOpen,
    setAmbientOpen,
    status,
    refreshStatus,
    toasts,
    homeConfig,
    setHomeConfig,
    floorBuilderOpen,
    setFloorBuilderOpen,
    setupWizardOpen,
    setSetupWizardOpen,
    showToast,
  } = useHivemind();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(true);
        return;
      }
      // Single-character shortcuts only apply while focus is in navigation.
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
          !document.activeElement?.closest('[data-shortcut-nav]')) return;
      if (e.key === '1') setActiveTab('home');
      else if (e.key === '2') setActiveTab('ask');
      else if (e.key === '3') setActiveTab('memory');
      else if (e.key === '4') setActiveTab('system');
      else if (e.key === '5') setActiveTab('automations');
      else if (e.key === '6') setActiveTab('health');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setActiveTab, setCommandPaletteOpen]);

  const [dismissedOllamaPrompt, setDismissedOllamaPrompt] = React.useState(false);
  const [pullingOllama, setPullingOllama] = React.useState(false);
  const [ollamaPullPct, setOllamaPullPct] = React.useState<number | null>(null);
  const needsOllamaModel = Boolean(status?.ollama?.ok) && (status?.ollama?.models || []).length === 0 && !dismissedOllamaPrompt;

  const pullOllamaModel = async () => {
    setPullingOllama(true);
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
      showToast(`Pulled ${res.model} for offline AI chat`, 'ok');
      await refreshStatus(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to pull model', 'bad');
    } finally {
      window.clearInterval(poll);
      setPullingOllama(false);
      setOllamaPullPct(null);
    }
  };

  const services = status?.services || [];
  const okCount = services.filter(s => s.ok).length;

  return (
    <div className="min-h-screen flex bg-[#090A0D] text-[#F4F6F9] overflow-x-clip">
      {/* Sticky Desktop Matte Left Rail */}
      <aside className="hidden md:flex flex-col justify-between w-[216px] shrink-0 border-r border-white/[0.06] bg-[#0B0C10] px-3.5 py-5 sticky top-0 h-screen">
        <div>
          <div className="flex items-center gap-2.5 px-2.5 mb-7">
            <TriadMark size={22} className="text-[#F4F6F9] shrink-0" />
            <span className="text-[14px] font-semibold tracking-[0.14em] uppercase text-[#F4F6F9]">
              Hivemind
            </span>
          </div>

          <nav className="space-y-1" aria-label="Primary" data-shortcut-nav>
            {NAV_ITEMS.map(item => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  data-home-nav={item.id === 'home' ? '' : undefined}
                  onClick={() => setActiveTab(item.id)}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-[13.5px] font-medium transition-colors duration-150 cursor-pointer ${
                    active
                      ? 'bg-[#161921] text-[#F4F6F9]'
                      : 'text-[#9097A6] hover:text-[#F4F6F9] hover:bg-white/[0.03]'
                  }`}
                >
                  <span className={active ? 'text-[#F4F6F9]' : 'text-[#9097A6]'}>{item.icon}</span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {(() => {
            const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
            return (
              <button
                type="button"
                onClick={() => setCommandPaletteOpen(true)}
                className="mt-6 w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#101217] border border-white/[0.07] text-[12.5px] text-[#9097A6] hover:text-[#F4F6F9] transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center gap-2">
                  {isMac ? <Command className="w-3.5 h-3.5" /> : <Search className="w-3.5 h-3.5" />}
                  <span>Quick Find</span>
                </span>
                <kbd className="text-[10.5px] text-[#9097A6]">{isMac ? '⌘K' : 'Ctrl+K'}</kbd>
              </button>
            );
          })()}
        </div>

        <div className="space-y-2 pt-4 border-t border-white/[0.06]">
          <button
            type="button"
            data-standby-trigger
            onClick={() => setAmbientOpen(true)}
            className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-[12.5px] text-[#9097A6] hover:text-[#F4F6F9] hover:bg-white/[0.03] transition-colors cursor-pointer"
          >
            <Moon className="w-4 h-4 text-[#9097A6]" />
            <span>StandBy</span>
          </button>
          <div className="px-3 flex items-center gap-2 text-[11.5px] text-[#9097A6] tabular-nums">
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                okCount === services.length && services.length > 0 ? 'bg-[#30D158]' : 'bg-[#FF9F0A]'
              }`}
            />
            <span>{services.length ? `${okCount}/${services.length} online` : 'Connecting'}</span>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="md:hidden sticky top-0 z-30 flex items-center justify-between px-4 py-3 bg-[#090A0D]/95 backdrop-blur-sm border-b border-white/[0.06]">
          <div className="flex items-center gap-2.5">
            <TriadMark size={20} className="text-[#F4F6F9]" />
            <span className="text-[13px] font-semibold tracking-[0.14em] uppercase">Hivemind</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCommandPaletteOpen(true)}
              className="w-11 h-11 rounded-lg bg-[#161921] border border-white/[0.07] flex items-center justify-center text-[#9097A6]"
              aria-label="Quick Find"
            >
              <Command className="w-4 h-4" />
            </button>
            <button
              type="button"
              data-standby-trigger
              onClick={() => setAmbientOpen(true)}
              className="w-11 h-11 rounded-lg bg-[#161921] border border-white/[0.07] flex items-center justify-center text-[#9097A6]"
              aria-label="StandBy"
            >
              <Moon className="w-4 h-4" />
            </button>
          </div>
        </header>

        <main className="flex-1 max-w-[1320px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-5 sm:py-7 pb-24 md:pb-8">
          {needsOllamaModel && (
            <div className="mb-5 rounded-2xl border border-[#38BDF8]/30 bg-[#101622] px-4 py-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5 min-w-0">
                <p className="text-[13px] font-semibold text-[#F4F6F9]">
                  Ollama detected <span className="font-mono text-[11.5px] font-normal text-[#9097A6]">({status?.ollama?.url || 'http://ollama:11434'})</span>
                </p>
                <p className="text-[12px] text-[#C2C7D0]">
                  No local chat model is downloaded yet. Pull <code className="text-[#38BDF8]">qwen2.5:3b</code> (~1.9 GB) to enable offline AI chat.
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={pullingOllama}
                  onClick={() => void pullOllamaModel()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#38BDF8] px-3.5 py-1.5 text-[12px] font-semibold text-[#090A0D] hover:bg-[#7DD3FC] disabled:opacity-55 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{pullingOllama ? `Downloading qwen2.5:3b… ${ollamaPullPct ?? 0}%` : 'Pull qwen2.5:3b'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setDismissedOllamaPrompt(true)}
                  aria-label="Dismiss Ollama prompt"
                  className="rounded-lg p-1.5 text-[#9097A6] hover:bg-white/[0.08] hover:text-[#F4F6F9] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
          {activeTab === 'home' && <HomeView />}
          {activeTab !== 'home' && (
            <React.Suspense fallback={<p role="status" className="rounded-xl bg-[#101217] p-5 text-sm text-[#9097A6]">Opening {NAV_ITEMS.find(item => item.id === activeTab)?.label}…</p>}>
              {activeTab === 'ask' && <AskView />}
              {activeTab === 'memory' && <MemoryView />}
              {activeTab === 'system' && <SystemView />}
              {activeTab === 'automations' && <AutomationsView />}
              {activeTab === 'health' && <HealthView />}
            </React.Suspense>
          )}
        </main>
      </div>

      {/* Native Mobile Bottom Bar */}
      <nav
        aria-label="Mobile Navigation"
        data-shortcut-nav
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-[#0B0C10]/95 backdrop-blur-md border-t border-white/[0.08] grid grid-cols-6"
        style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)', transform: 'translateZ(0)' }}
      >
        {NAV_ITEMS.map(item => {
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={active ? 'page' : undefined}
              data-home-nav={item.id === 'home' ? '' : undefined}
              onClick={() => setActiveTab(item.id)}
              className={`flex flex-col items-center justify-center gap-1 py-2.5 text-[clamp(9px,2.54vw,11px)] font-medium cursor-pointer ${
                active ? 'text-[#F4F6F9]' : 'text-[#9097A6]'
              }`}
            >
              {item.icon}
              {item.id === 'automations' ? (
                <><span className="sr-only">Automations</span><span aria-hidden="true">Routines</span></>
              ) : <span>{item.label}</span>}
            </button>
          );
        })}
      </nav>

      <CommandPalette />
      <FloorPlanBuilderSheet
        open={floorBuilderOpen}
        onClose={() => setFloorBuilderOpen(false)}
        architecture={homeConfig?.architecture ?? DEFAULT_TOWNHOUSE_ARCHITECTURE}
        presets={homeConfig?.presets ?? []}
        presetDefinitions={homeConfig?.preset_definitions}
        onSaved={cfg => setHomeConfig(cfg)}
        onOpenWizard={() => setSetupWizardOpen(true)}
        showToast={showToast}
      />
      <SetupWizardModal
        open={setupWizardOpen}
        onClose={() => setSetupWizardOpen(false)}
        config={homeConfig}
        onConfigUpdated={cfg => setHomeConfig(cfg)}
        onOpenFloorBuilder={() => setFloorBuilderOpen(true)}
        showToast={showToast}
      />
      <AmbientOverlay />
      <ToastStack toasts={toasts} />
    </div>
  );
};

export const App: React.FC = () => (
  <HivemindProvider>
    <Shell />
  </HivemindProvider>
);
