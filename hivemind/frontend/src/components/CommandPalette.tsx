import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Brain,
  Film,
  HeartPulse,
  Home,
  Lightbulb,
  MessageSquare,
  Moon,
  PencilRuler,
  Search,
  Settings,
  Sparkles,
  Wifi,
  Workflow,
  X,
} from 'lucide-react';
import { useHivemind } from '../lib/store';
import { apiJson } from '../lib/api';
import { useModalFocus } from './ui';

interface PaletteAction {
  id: string;
  label: string;
  hint: string;
  icon: React.ReactNode;
  run: () => void | Promise<void>;
}

export const CommandPalette: React.FC = () => {
  const {
    commandPaletteOpen,
    setCommandPaletteOpen,
    setActiveTab,
    setSystemSubTab,
    setMemorySubTab,
    unifi,
    setInspectedRoomId,
    setEditLayout,
    editLayout,
    setAmbientOpen,
    setAskPrefill,
    showToast,
  } = useHivemind();

  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (commandPaletteOpen) {
      setQuery('');
      setSelectedIdx(0);
    }
  }, [commandPaletteOpen]);
  const dialogRef = useModalFocus(commandPaletteOpen, inputRef);

  const actions = useMemo<PaletteAction[]>(() => {
    const base: PaletteAction[] = [
      {
        id: 'nav-home',
        label: 'Go to Home',
        hint: 'Spatial map & lights',
        icon: <Home className="w-4 h-4" strokeWidth={1.6} />,
        run: () => setActiveTab('home'),
      },
      {
        id: 'nav-ask',
        label: 'Go to Ask',
        hint: 'Hivemind AI workspace',
        icon: <MessageSquare className="w-4 h-4" strokeWidth={1.6} />,
        run: () => setActiveTab('ask'),
      },
      {
        id: 'nav-automations',
        label: 'Go to Automations',
        hint: 'Drafts, simulator & imports',
        icon: <Workflow className="w-4 h-4" strokeWidth={1.6} />,
        run: () => setActiveTab('automations'),
      },
      {
        id: 'nav-memory',
        label: 'Go to Memory',
        hint: 'Vault, Graph & Identity',
        icon: <Brain className="w-4 h-4" strokeWidth={1.6} />,
        run: () => setActiveTab('memory'),
      },
      {
        id: 'nav-network',
        label: 'System · Network & Wi-Fi',
        hint: 'UniFi APs, radios & clients',
        icon: <Wifi className="w-4 h-4" strokeWidth={1.6} />,
        run: () => {
          setSystemSubTab('network');
          setActiveTab('system');
        },
      },
      {
        id: 'nav-personal-health',
        label: 'Go to Health',
        hint: 'Private readings and trends',
        icon: <HeartPulse className="w-4 h-4" strokeWidth={1.6} />,
        run: () => setActiveTab('health'),
      },
      {
        id: 'nav-health',
        label: 'System · Health & Telemetry',
        hint: 'Services, Docker & GPU',
        icon: <Activity className="w-4 h-4" strokeWidth={1.6} />,
        run: () => {
          setSystemSubTab('health');
          setActiveTab('system');
        },
      },
      {
        id: 'nav-settings',
        label: 'System · Integrations & Settings',
        hint: 'Auth, HA, Tailscale & MCP',
        icon: <Settings className="w-4 h-4" strokeWidth={1.6} />,
        run: () => {
          setSystemSubTab('integrations');
          setActiveTab('system');
        },
      },
      {
        id: 'act-preview-movie',
        label: 'Movie Night Preview (Dry Run)',
        hint: 'Tonight recommendations without altering lights',
        icon: <Film className="w-4 h-4" strokeWidth={1.6} />,
        run: async () => {
          setActiveTab('home');
          try {
            const d = await apiJson<{ picks?: Array<{ title: string }> }>('/api/household/movie-night', 'POST', { dry_run: true });
            showToast(`Movie Night picks ready (${(d.picks || []).length} titles)`, 'ok');
          } catch (e) {
            showToast(e instanceof Error ? e.message : 'Preview failed', 'bad');
          }
        },
      },
      {
        id: 'act-edit-layout',
        label: editLayout ? 'Lock Floor Blueprint' : 'Edit Floor Blueprint Layout',
        hint: 'Drag light & AP pins',
        icon: <PencilRuler className="w-4 h-4" strokeWidth={1.6} />,
        run: () => {
          setActiveTab('home');
          setEditLayout(!editLayout);
        },
      },
      {
        id: 'act-ambient',
        label: 'Open Ambient StandBy Mode',
        hint: 'Full-screen calm clock & status',
        icon: <Moon className="w-4 h-4" strokeWidth={1.6} />,
        run: () => setAmbientOpen(true),
      },
      {
        id: 'act-sleep',
        label: 'Run Sleep Consolidation Cycle',
        hint: 'Extract graph facts & review memories',
        icon: <Sparkles className="w-4 h-4" strokeWidth={1.6} />,
        run: async () => {
          setMemorySubTab('identity');
          setActiveTab('memory');
          await apiJson('/api/sleep/run', 'POST');
          showToast('Sleep cycle complete', 'ok');
        },
      },
    ];

    const roomActions: PaletteAction[] = (unifi?.hue?.rooms || []).map(rm => ({
      id: `room-${rm.entity_id}`,
      label: `Inspect Room · ${rm.name}`,
      hint: rm.state === 'on' ? `On · ${rm.brightness_pct}%` : 'Off',
      icon: <Lightbulb className="w-4 h-4" strokeWidth={1.6} />,
      run: () => {
        setActiveTab('home');
        setInspectedRoomId(rm.entity_id);
      },
    }));

    return [...roomActions, ...base];
  }, [
    editLayout,
    setActiveTab,
    setAmbientOpen,
    setEditLayout,
    setInspectedRoomId,
    setMemorySubTab,
    setSystemSubTab,
    showToast,
    unifi?.hue?.rooms,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? actions.filter(a => a.label.toLowerCase().includes(q) || a.hint.toLowerCase().includes(q))
      : actions.slice(0, 10);
    if (q) {
      return [
        ...list.slice(0, 8),
        {
          id: 'ask-query',
          label: `Ask Hivemind: "${query.trim()}"`,
          hint: 'Send directly to Ask workspace',
          icon: <MessageSquare className="w-4 h-4" strokeWidth={1.6} />,
          run: () => {
            setAskPrefill(query.trim());
            setActiveTab('ask');
          },
        },
      ];
    }
    return list;
  }, [actions, query, setActiveTab, setAskPrefill]);

  if (!commandPaletteOpen) return null;

  const close = () => setCommandPaletteOpen(false);
  const exec = async (item: PaletteAction) => {
    close();
    try {
      await item.run();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Command failed', 'bad');
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-label="Quick Find"
      onCancel={e => { e.preventDefault(); close(); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || !filtered.length) return;
        const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-command-result]'));
        const current = buttons.findIndex(button => button === document.activeElement);
        const next = e.key === 'ArrowDown'
          ? (current + 1) % buttons.length
          : current <= 0 ? buttons.length - 1 : current - 1;
        e.preventDefault();
        buttons[next]?.focus();
      }}
      className="fixed inset-0 m-0 h-dvh w-screen max-h-none max-w-none overflow-hidden bg-transparent p-0 text-inherit backdrop:bg-black/70 backdrop:backdrop-blur-[2px]"
    >
      <div className="flex h-full items-start justify-center pt-[12vh] px-4" onClick={e => {
        if (e.target === e.currentTarget) close();
      }}>
        <div className="w-full max-w-xl rounded-2xl bg-[#101217] border border-white/[0.11] shadow-2xl overflow-hidden">
          <div className="flex items-center gap-3 px-4 py-3.5 border-b border-white/[0.07]">
            <Search className="w-4 h-4 text-[#9097A6] shrink-0" strokeWidth={1.75} />
            <input
              ref={inputRef}
              value={query}
              aria-label="Search commands"
              onChange={e => { setQuery(e.target.value); setSelectedIdx(0); }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && filtered[selectedIdx]) {
                  e.preventDefault();
                  void exec(filtered[selectedIdx]);
                }
              }}
              placeholder="Jump to room, view, network control, or ask Hivemind..."
              className="w-full bg-transparent text-[14px] text-[#F4F6F9] placeholder-[#9097A6] rounded-sm"
            />
            <button type="button" onClick={close} aria-label="Close Quick Find"
              className="grid size-10 shrink-0 place-items-center rounded-lg text-[#9097A6] hover:bg-white/[0.06] focus-visible:outline-2 focus-visible:outline-[#38BDF8]">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="max-h-[55vh] overflow-y-auto p-1.5">
            {filtered.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                data-command-result
                onFocus={() => setSelectedIdx(idx)}
                onMouseEnter={() => setSelectedIdx(idx)}
                onClick={() => void exec(item)}
                className={`w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl text-left transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-[#38BDF8] ${
                  idx === selectedIdx ? 'bg-[#1E222D] text-[#F4F6F9]' : 'text-[#9097A6] hover:text-[#F4F6F9]'
                }`}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <span className="text-[#9097A6] shrink-0">{item.icon}</span>
                  <span className="text-[13.5px] font-medium truncate">{item.label}</span>
                </span>
                <span className="text-[12px] text-[#9097A6] shrink-0 hidden sm:inline">{item.hint}</span>
              </button>
            ))}
          </div>
      </div>
      </div>
    </dialog>
  );
};
