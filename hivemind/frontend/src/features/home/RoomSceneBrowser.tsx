import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, RefreshCw, Search, Sparkles } from 'lucide-react';
import type { HueRoom } from '../../lib/types';

function inferSceneAccent(name: string): string {
  const n = name.toLowerCase();
  if (/nightlight|sleep|dim/i.test(n)) return '#6366F1';
  if (/relax|savanna|amber|warm|candle|ember|osaka/i.test(n)) return '#F5A623';
  if (/sunset|tropical|pink|rose|romantic|crimson|coral/i.test(n)) return '#FB7185';
  if (/arctic|aurora|lagoon|ocean|forest|mint|emerald/i.test(n)) return '#34D399';
  if (/concentrate|energize|bright|read|spring|sky|blue/i.test(n)) return '#38BDF8';
  return '#E2E8F0';
}

export function RoomSceneBrowser({
  room,
  onClose,
  apply,
  refresh,
  activeScene,
}: {
  room: HueRoom;
  onClose: () => void;
  apply: (roomId: string, sceneId: string, name: string) => Promise<boolean | void>;
  refresh: () => Promise<unknown>;
  activeScene?: string;
}) {
  const panelId = useId();
  const search = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    search.current?.focus();
  }, [room.entity_id]);

  const scenes = useMemo(() => {
    const entries = (room.scenes ?? []).filter(item => item.room_verified === true);
    return new Map(entries.map(item => [item.entity_id, item]));
  }, [room.scenes]);

  const matches = useMemo(() => {
    const term = query.trim().toLowerCase();
    const list = Array.from(scenes.values());
    return term ? list.filter(item => item.name.toLowerCase().includes(term)) : list;
  }, [scenes, query]);

  const selected = scenes.get(chosen);

  async function send() {
    if (sending.current || !selected) return;
    sending.current = true;
    setBusy(true);
    setNotice('');
    try {
      const res = await apply(room.entity_id, selected.entity_id, selected.name);
      if (res === false) {
        setNotice('Could not reach Home Assistant right now. Check the room and try again.');
      } else {
        setNotice(`Applied “${selected.name}” to ${room.name}.`);
      }
    } catch {
      setNotice('Could not reach Home Assistant right now. Check the room and try again.');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby={panelId}
      className="space-y-4"
      onKeyDown={event => {
        if (event.key === 'Escape' && !sending.current) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 id={panelId} className="text-sm font-semibold text-[#F4F6F9]">
            Hue Bridge scenes · {room.name}
          </h3>
          <p className="text-xs text-[#9097A6]">
            {scenes.size} synced scene{scenes.size === 1 ? '' : 's'} — tap any card to select, or double-click to activate.
          </p>
        </div>
        <button
          type="button"
          className="inline-flex min-h-9 items-center gap-1.5 rounded-xl border border-white/[0.09] bg-[#161921] px-3 text-xs font-medium text-[#C2C7D0] hover:bg-[#1E222D] hover:text-white disabled:opacity-45 cursor-pointer"
          disabled={refreshing || busy}
          onClick={async () => {
            setRefreshing(true);
            try {
              await refresh();
              setNotice('Synced latest Bridge scenes.');
            } finally {
              setRefreshing(false);
            }
          }}
        >
          <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} aria-hidden="true" />
          {refreshing ? 'Syncing…' : 'Refresh'}
        </button>
      </div>

      <label className="flex min-h-11 items-center gap-2.5 rounded-xl border border-white/[0.10] bg-[#090A0D] px-3">
        <Search size={15} strokeWidth={1.5} className="shrink-0 text-[#9097A6]" aria-hidden="true" />
        <span className="sr-only">Search saved scenes</span>
        <input
          ref={search}
          type="search"
          value={query}
          onChange={event => {
            setQuery(event.target.value);
            setChosen('');
            setNotice('');
          }}
          autoComplete="off"
          placeholder={`Search ${scenes.size} scenes in ${room.name}…`}
          maxLength={120}
          className="min-h-10 min-w-0 flex-1 bg-transparent text-sm text-[#F4F6F9] placeholder-[#9097A6] focus:outline-none"
        />
      </label>

      {matches.length ? (
        <div className="grid max-h-72 grid-cols-2 gap-2 overflow-y-auto pr-0.5">
          {matches.map(scene => {
            const accent = inferSceneAccent(scene.name);
            const isSelected = chosen === scene.entity_id;
            const isLiveActive = activeScene === scene.name;
            return (
              <button
                key={scene.entity_id}
                type="button"
                disabled={busy}
                aria-pressed={isSelected}
                onClick={() => {
                  setChosen(scene.entity_id);
                  setNotice('');
                }}
                onDoubleClick={() => {
                  setChosen(scene.entity_id);
                  if (!sending.current) {
                    sending.current = true;
                    setBusy(true);
                    void apply(room.entity_id, scene.entity_id, scene.name)
                      .then(() => setNotice(`Applied “${scene.name}” to ${room.name}.`))
                      .catch(() => setNotice('Could not reach Home Assistant right now.'))
                      .finally(() => {
                        sending.current = false;
                        setBusy(false);
                      });
                  }
                }}
                className={'relative flex min-h-14 items-center gap-2.5 overflow-hidden rounded-xl border px-3 py-2.5 text-left transition-all cursor-pointer '
                  + (isSelected
                    ? 'border-white/45 bg-[#1B1F2A] text-[#F4F6F9] shadow-lg'
                    : isLiveActive
                      ? 'border-amber-400/45 bg-[#161921] text-[#F4F6F9]'
                      : 'border-white/[0.07] bg-[#161921] text-[#C2C7D0] hover:border-white/20 hover:bg-[#1E222D] hover:text-white')}
              >
                <span
                  className="size-3 shrink-0 rounded-full"
                  style={{ backgroundColor: accent, boxShadow: `0 0 10px ${accent}99` }}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-semibold">{scene.name}</span>
                  {isLiveActive && (
                    <span className="block text-[10px] text-amber-300">Active</span>
                  )}
                </span>
                {isSelected && <Check size={13} className="shrink-0 text-white" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      ) : (
        <p role="status" className="rounded-xl border border-white/[0.07] bg-[#161921] px-3.5 py-3 text-xs text-[#9097A6]">
          {scenes.size ? 'No saved scenes match your search.' : 'No scenes verified for this room yet.'}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-[#161921] p-3">
        <span className="text-xs text-[#9097A6]">
          {selected ? `Selected: ${selected.name}` : 'Select a scene card above'}
        </span>
        <button
          type="button"
          disabled={!selected || busy || refreshing}
          onClick={() => void send()}
          className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-[#F4F6F9] px-4 text-xs font-semibold text-[#090A0D] hover:bg-white disabled:opacity-45 cursor-pointer"
        >
          <Sparkles size={13} aria-hidden="true" />
          {busy ? 'Applying…' : 'Apply scene'}
        </button>
      </div>

      {notice && (
        <p role="status" className="rounded-xl border border-white/[0.08] bg-[#101217] px-3 py-2 text-xs text-[#F4F6F9]">
          {notice}
        </p>
      )}

      <details className="rounded-xl border border-white/[0.07] bg-[#161921]">
        <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-xl px-3 text-xs font-medium text-[#C2C7D0] [&::-webkit-details-marker]:hidden">
          <ChevronRight size={14} strokeWidth={1.5} aria-hidden="true" /> How to add Hue Gallery scenes
        </summary>
        <div className="space-y-1.5 border-t border-white/[0.07] p-3 text-xs leading-relaxed text-[#9097A6]">
          <p>Save a scene to this room in the Philips Hue app (+ → Scene Gallery), then tap Refresh above to recall it from Hivemind.</p>
        </div>
      </details>
    </section>
  );
}
