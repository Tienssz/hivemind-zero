import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Activity, Check, ChevronDown, Gauge, Lightbulb, Search, Sparkles, Sun, Thermometer, UserCheck, X } from 'lucide-react';
import type { Entity } from './model';

function domainIcon(kind: string) {
  if (kind === 'scene') return <Sparkles size={15} strokeWidth={1.5} aria-hidden="true" />;
  if (kind === 'climate') return <Thermometer size={15} strokeWidth={1.5} aria-hidden="true" />;
  if (kind === 'person' || kind === 'device_tracker') return <UserCheck size={15} strokeWidth={1.5} aria-hidden="true" />;
  if (kind === 'binary_sensor') return <Activity size={15} strokeWidth={1.5} aria-hidden="true" />;
  if (kind === 'sensor') return <Gauge size={15} strokeWidth={1.5} aria-hidden="true" />;
  if (kind === 'sun') return <Sun size={15} strokeWidth={1.5} aria-hidden="true" />;
  return <Lightbulb size={15} strokeWidth={1.5} aria-hidden="true" />;
}

function LightSwatch({ entity }: { entity?: Entity }) {
  if (!entity || entity.domain !== 'light') return null;
  if (entity.state !== 'on') {
    return <span className="size-2 shrink-0 rounded-full bg-white/15" aria-hidden="true" />;
  }
  const rgb = entity.rgb;
  const color = rgb && rgb.length === 3 ? `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})` : '#F5A623';
  return (
    <span
      className="size-2.5 shrink-0 rounded-full ring-2 ring-white/10"
      style={{ backgroundColor: color, boxShadow: `0 0 8px ${color}` }}
      aria-hidden="true"
    />
  );
}

export function EntityPicker({
  value,
  onChange,
  label,
  kinds,
  options,
  placeholder,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  kinds: string[];
  options: Entity[];
  placeholder?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState<string>('ALL');
  const [manualMode, setManualMode] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const panelId = useId();
  const labelId = useId();

  const candidates = useMemo(
    () => options.filter(item => kinds.includes((item.domain || item.entity_id.split('.', 1)[0]))),
    [options, kinds],
  );
  const selected = useMemo(
    () => candidates.find(item => item.entity_id === value) ?? options.find(item => item.entity_id === value),
    [candidates, options, value],
  );

  // Build clean filter pills (Room filter for scenes; Group filter for lights)
  const filterKey = kinds.includes('scene') ? 'room' : 'group';
  const filterTabs = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of candidates) {
      const val = filterKey === 'room' ? item.room : item.group;
      if (val && !seen.has(val)) {
        seen.add(val);
        list.push(val);
      }
    }
    return list.length > 1 ? list : [];
  }, [candidates, filterKey]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return candidates.filter(item => {
      if (groupFilter !== 'ALL') {
        const val = filterKey === 'room' ? item.room : item.group;
        if (val !== groupFilter) return false;
      }
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q)
        || item.entity_id.toLowerCase().includes(q)
        || (item.subtitle ?? '').toLowerCase().includes(q)
        || (item.room ?? '').toLowerCase().includes(q)
      );
    });
  }, [candidates, groupFilter, filterKey, query]);

  const grouped = useMemo(() => {
    const map = new Map<string, Entity[]>();
    for (const item of filtered) {
      const key = (filterKey === 'room' ? item.room : item.group) || 'Devices';
      const arr = map.get(key);
      if (arr) arr.push(item);
      else map.set(key, [item]);
    }
    return Array.from(map.entries());
  }, [filtered, filterKey]);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => searchRef.current?.focus());
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const primaryKind = kinds[0] || 'light';

  return (
    <div ref={rootRef} className="relative min-w-0">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span id={labelId} className="text-xs font-medium text-[#C2C7D0]">{label}</span>
        {value && !disabled && (
          <button
            type="button"
            onClick={() => onChange('')}
            className="text-[11px] text-[#9097A6] transition-colors hover:text-[#F4F6F9]"
          >
            Clear
          </button>
        )}
      </div>

      <button
        type="button"
        disabled={disabled}
        aria-labelledby={labelId}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setOpen(prev => !prev);
          setQuery('');
          setGroupFilter('ALL');
        }}
        className="flex min-h-11 w-full items-center justify-between gap-2.5 rounded-xl border border-white/[0.10] bg-[#090A0D] px-3 py-2 text-left text-sm transition-colors hover:border-white/[0.20] disabled:opacity-60"
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-white/[0.05] text-[#C2C7D0]">
            {domainIcon(selected?.domain || primaryKind)}
          </span>
          <span className="min-w-0">
            <span className="flex items-center gap-2 truncate font-medium text-[#F4F6F9]">
              <LightSwatch entity={selected} />
              <span className="truncate">
                {selected ? selected.name : value ? value : (placeholder || 'Select a device…')}
              </span>
            </span>
            {selected?.subtitle && (
              <span className="block truncate text-[11px] text-[#9097A6]">{selected.subtitle}</span>
            )}
          </span>
        </span>
        <ChevronDown
          size={15}
          strokeWidth={1.5}
          aria-hidden="true"
          className={'shrink-0 text-[#9097A6] transition-transform ' + (open ? 'rotate-180' : '')}
        />
      </button>

      {open && !disabled && (
        <div
          id={panelId}
          className="mt-2 overflow-hidden rounded-xl border border-white/[0.12] bg-[#101217] shadow-2xl"
        >
          <div className="border-b border-white/[0.07] p-2.5">
            <div className="relative flex items-center">
              <Search size={14} className="pointer-events-none absolute left-3 text-[#9097A6]" aria-hidden="true" />
              <input
                ref={searchRef}
                type="text"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Search by room, scene, or device name…"
                className="min-h-10 w-full rounded-lg border border-white/[0.09] bg-[#090A0D] pl-8 pr-8 text-sm text-[#F4F6F9] placeholder-[#9097A6]"
              />
              {query && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setQuery('')}
                  className="absolute right-2 rounded p-1 text-[#9097A6] hover:text-[#F4F6F9]"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>

            {filterTabs.length > 0 && (
              <div className="mt-2 flex gap-1.5 overflow-x-auto pb-0.5">
                <button
                  type="button"
                  onClick={() => setGroupFilter('ALL')}
                  className={'shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors '
                    + (groupFilter === 'ALL'
                      ? 'bg-[#F4F6F9] text-[#090A0D]'
                      : 'border border-white/[0.08] bg-[#161921] text-[#C2C7D0] hover:bg-[#1E222D]')}
                >
                  All ({candidates.length})
                </button>
                {filterTabs.map(tab => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setGroupFilter(tab)}
                    className={'shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors '
                      + (groupFilter === tab
                        ? 'bg-[#F4F6F9] text-[#090A0D]'
                        : 'border border-white/[0.08] bg-[#161921] text-[#C2C7D0] hover:bg-[#1E222D]')}
                  >
                    {tab}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="max-h-64 space-y-3 overflow-y-auto p-2">
            {grouped.length === 0 ? (
              <p className="px-2 py-4 text-center text-xs text-[#9097A6]">
                {candidates.length === 0
                  ? 'No devices found in Home Assistant for this type.'
                  : 'No devices match your search.'}
              </p>
            ) : (
              grouped.map(([groupLabel, items]) => (
                <div key={groupLabel} className="space-y-1">
                  <div className="px-2 pt-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#9097A6]">
                    {groupLabel}
                  </div>
                  <div className="grid gap-1">
                    {items.map(item => {
                      const active = item.entity_id === value;
                      return (
                        <button
                          key={item.entity_id}
                          type="button"
                          onClick={() => {
                            onChange(item.entity_id);
                            setOpen(false);
                          }}
                          className={'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors '
                            + (active
                              ? 'bg-white/[0.11] text-[#F4F6F9]'
                              : 'text-[#C2C7D0] hover:bg-white/[0.05] hover:text-[#F4F6F9]')}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <LightSwatch entity={item} />
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-medium">{item.name}</span>
                              {item.subtitle && item.subtitle !== groupLabel && (
                                <span className="block truncate text-[11px] text-[#9097A6]">{item.subtitle}</span>
                              )}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            {active && <Check size={14} className="text-[#F4F6F9]" aria-hidden="true" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="border-t border-white/[0.07] bg-[#090A0D]/70 px-3 py-2">
            {!manualMode ? (
              <button
                type="button"
                onClick={() => setManualMode(true)}
                className="text-[11px] text-[#9097A6] underline-offset-2 hover:text-[#F4F6F9] hover:underline"
              >
                Or enter a custom entity ID manually
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={value}
                  onChange={e => onChange(e.target.value)}
                  placeholder={`${primaryKind}.entity_id`}
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={128}
                  className="min-h-9 flex-1 rounded-lg border border-white/[0.12] bg-[#101217] px-2.5 text-xs text-[#F4F6F9] placeholder-[#9097A6]"
                />
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="rounded-lg border border-white/[0.10] bg-[#161921] px-2.5 py-1.5 text-xs font-medium text-[#F4F6F9]"
                >
                  Done
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
