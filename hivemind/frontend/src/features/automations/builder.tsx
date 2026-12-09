import { useId, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Activity,
  Clock3,
  Gauge,
  GripVertical,
  Lightbulb,
  ListFilter,
  LogOut,
  Minus,
  Play,
  Plus,
  Sparkles,
  Sun,
  Thermometer,
  Trash2,
  UserCheck,
  Zap,
} from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import { EntityPicker } from './EntityPicker';
import {
  actionRow,
  actionTitle,
  allDays,
  dayNames,
  entityDisplayName,
  makeAction,
  maxActions,
  shortDays,
  timezone,
  triggerTitle,
} from './model';
import type { Action, Entity, Trigger, Working } from './model';

export const muted = 'text-sm leading-relaxed text-[#9097A6]';
export const button =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-white/[0.09] bg-[#161921] px-3.5 text-sm font-medium text-[#F4F6F9] transition-colors hover:bg-[#1E222D] disabled:opacity-50 aria-disabled:opacity-50';
export const primary =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#F4F6F9] px-4 text-sm font-semibold text-[#090A0D] transition-colors hover:bg-white disabled:opacity-50 aria-disabled:opacity-50';
export const input =
  'block min-h-11 w-full min-w-0 rounded-xl border border-white/[0.12] bg-[#090A0D] px-3 py-2 text-sm text-[#F4F6F9] placeholder-[#9097A6] disabled:opacity-70';

export function Field({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <label className="block min-w-0 space-y-1.5">
      <span className="block text-xs font-medium text-[#C2C7D0]">{label}</span>
      {children}
      {help && <span className="block text-xs text-[#9097A6]">{help}</span>}
    </label>
  );
}

export function EntityInput({
  value,
  onChange,
  label,
  kinds,
  options,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  kinds: string[];
  options: Entity[];
}) {
  return <EntityPicker value={value} onChange={onChange} label={label} kinds={kinds} options={options} />;
}

function NodeCard({
  tag,
  title,
  note,
  icon,
  accentClass,
  children,
}: {
  tag: string;
  title: string;
  note?: string;
  icon: ReactNode;
  accentClass: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="relative min-w-0 rounded-2xl border border-white/[0.08] bg-[#101217] transition-colors"
    >
      <span
        aria-hidden="true"
        className={'absolute -left-[2.55rem] top-[1.05rem] z-10 hidden size-[2.2rem] place-items-center rounded-full border sm:grid ' + accentClass}
      >
        {icon}
      </span>
      <div className="border-b border-white/[0.07] px-4 py-3.5 sm:px-5">
        <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-[0.18em] text-[#9097A6]">{tag}</div>
        <h2 id={id} className="text-[15px] font-semibold tracking-tight text-[#F4F6F9]">
          {title}
        </h2>
        {note && <p className="mt-0.5 break-words text-xs text-[#9097A6]">{note}</p>}
      </div>
      <div className="p-4 sm:p-5">{children}</div>
    </section>
  );
}

export function Advanced({
  title = 'Advanced options',
  children,
  onToggle,
}: {
  title?: string;
  children: ReactNode;
  onToggle?: (open: boolean) => void;
}) {
  return (
    <details
      onToggle={event => onToggle?.(event.currentTarget.open)}
      className="group min-w-0 rounded-xl border border-white/[0.07] bg-[#101217]"
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-xl px-4 text-xs font-medium text-[#C2C7D0] [&::-webkit-details-marker]:hidden">
        {title}
        <ChevronDown
          size={14}
          strokeWidth={1.5}
          className="shrink-0 transition-transform group-open:rotate-180 motion-reduce:transition-none"
          aria-hidden="true"
        />
      </summary>
      <div className="space-y-3 border-t border-white/[0.07] p-4">{children}</div>
    </details>
  );
}

const triggerCards: { kind: Trigger['kind']; label: string; hint: string; icon: ReactNode }[] = [
  { kind: 'schedule', label: 'Schedule', hint: 'At a set time & day', icon: <Clock3 size={15} strokeWidth={1.5} aria-hidden="true" /> },
  { kind: 'sun', label: 'Sunset / Sunrise', hint: 'Follows solar horizon', icon: <Sun size={15} strokeWidth={1.5} aria-hidden="true" /> },
  { kind: 'motion', label: 'Motion / Presence', hint: 'Sensor active or clear', icon: <Activity size={15} strokeWidth={1.5} aria-hidden="true" /> },
  { kind: 'sensor', label: 'Sensor threshold', hint: 'Temp, humidity, or lux', icon: <Gauge size={15} strokeWidth={1.5} aria-hidden="true" /> },
  { kind: 'arrival', label: 'Arrival', hint: 'When someone arrives', icon: <UserCheck size={15} strokeWidth={1.5} aria-hidden="true" /> },
  { kind: 'departure', label: 'Departure', hint: 'When someone leaves', icon: <LogOut size={15} strokeWidth={1.5} aria-hidden="true" /> },
  { kind: 'manual', label: 'One-tap manual', hint: 'Run from Hivemind', icon: <Play size={15} strokeWidth={1.5} aria-hidden="true" /> },
];

const quickTimes = ['07:30', '18:00', '20:30', '21:30', '23:00'];
const brightnessPresets = [20, 40, 70, 100];
const climatePresets = [18, 20, 21, 23];

export function Builder({
  draft,
  setDraft,
  entities,
  locked,
}: {
  draft: Working;
  setDraft: (value: Working) => void;
  entities: Entity[];
  locked: boolean;
}) {
  const [picked, setPicked] = useState<number | null>(null);
  const [hovering, setHovering] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const drag = useRef<{ key: number; x: number; y: number; started: boolean } | null>(null);

  const when = draft.rule.trigger;
  const condition = draft.rule.condition;
  const change = (patch: Partial<Working['rule']>) => setDraft({ ...draft, rule: { ...draft.rule, ...patch } });

  const switchTrigger = (kind: Trigger['kind']) => {
    const firstPerson = entities.find(e => e.domain === 'person' || e.domain === 'device_tracker')?.entity_id ?? '';
    const firstMotion = entities.find(e => e.domain === 'binary_sensor')?.entity_id ?? '';
    const firstSensor = entities.find(e => e.domain === 'sensor')?.entity_id ?? '';
    const nextTrigger: Trigger =
      kind === 'schedule'
        ? { kind, time: '21:30', days: allDays.slice(), timezone }
        : kind === 'arrival'
          ? { kind: 'arrival', entity: firstPerson }
          : kind === 'departure'
            ? { kind: 'departure', entity: firstPerson }
            : kind === 'sun'
              ? { kind: 'sun', event: 'sunset' }
              : kind === 'motion'
                ? { kind: 'motion', entity: firstMotion, state: 'on' }
                : kind === 'sensor'
                  ? { kind: 'sensor', entity: firstSensor, direction: 'below', threshold: 19.5 }
                  : { kind: 'manual' };
    change({ trigger: nextTrigger });
  };

  const updateAction = (index: number, action: Action) => {
    setDraft({
      ...draft,
      rows: draft.rows.map((row, i) => (i === index ? { ...row, action } : row)),
    });
  };

  const move = (from: number, to: number) => {
    if (locked || from < 0 || from >= draft.rows.length || to < 0 || to >= draft.rows.length || from === to) return;
    const rows = [...draft.rows];
    const [row] = rows.splice(from, 1);
    rows.splice(to, 0, row);
    setDraft({ ...draft, rows });
    setAnnouncement('Moved step ' + (from + 1) + ' to position ' + (to + 1) + '.');
  };

  const moveWithFocus = (from: number, to: number, control: HTMLButtonElement) => {
    move(from, to);
    requestAnimationFrame(() => {
      if (control.isConnected && document.activeElement === document.body) control.focus({ preventScroll: true });
    });
  };

  const rowAt = (x: number, y: number) => document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-action-row]');
  const dragEnd = () => {
    drag.current = null;
    setPicked(null);
    setHovering(null);
  };

  const selectedArrivals = (when.kind === 'arrival' || when.kind === 'departure') ? [when.entity, ...(when.or_entities ?? [])].filter(Boolean) : [];
  const hasUntrackedArrival = selectedArrivals.some(eid => {
    const e = entities.find(item => item.entity_id === eid);
    return e && e.state !== 'home' && e.state !== 'not_home';
  });

  return (
    <fieldset disabled={locked} className="relative min-w-0 space-y-4 sm:pl-11">
      <legend className="sr-only">Automation flow</legend>
      <span
        className="pointer-events-none absolute bottom-20 left-[1.08rem] top-9 hidden w-px bg-gradient-to-b from-sky-400/35 via-white/[0.12] to-amber-400/35 sm:block"
        aria-hidden="true"
      />

      <NodeCard
        tag="01 · When"
        title="Trigger"
        note={triggerTitle(when, entities)}
        icon={<Clock3 size={15} strokeWidth={1.5} />}
        accentClass="border-sky-400/30 bg-[#131924] text-sky-300"
      >
        <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Trigger type">
          {triggerCards.map(card => {
            const active = when.kind === card.kind;
            return (
              <button
                key={card.kind}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={locked}
                onClick={() => switchTrigger(card.kind)}
                className={'flex items-start gap-2.5 rounded-xl border p-3 text-left transition-all '
                  + (active
                    ? 'border-sky-400/45 bg-sky-400/[0.08] text-[#F4F6F9]'
                    : 'border-white/[0.08] bg-[#090A0D] text-[#C2C7D0] hover:border-white/[0.16] hover:bg-[#161921]')}
              >
                <span className={'mt-0.5 shrink-0 ' + (active ? 'text-sky-300' : 'text-[#9097A6]')}>{card.icon}</span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold">{card.label}</span>
                  <span className="block text-[11px] text-[#9097A6]">{card.hint}</span>
                </span>
              </button>
            );
          })}
        </div>

        {when.kind === 'schedule' && (
          <div className="mt-4 space-y-4 border-t border-white/[0.07] pt-4">
            <div className="flex flex-wrap items-end gap-3">
              <div className="w-36">
                <Field label="Time">
                  <input
                    type="time"
                    className={input + ' tabular-nums'}
                    value={when.time}
                    onChange={event => change({ trigger: { ...when, time: event.target.value } })}
                  />
                </Field>
              </div>
              <div className="flex flex-wrap gap-1.5 pb-1">
                {quickTimes.map(preset => (
                  <button
                    key={preset}
                    type="button"
                    disabled={locked}
                    onClick={() => change({ trigger: { ...when, time: preset } })}
                    className={'rounded-full px-3 py-1.5 text-xs font-medium tabular-nums transition-colors '
                      + (when.time === preset
                        ? 'bg-[#F4F6F9] text-[#090A0D]'
                        : 'border border-white/[0.08] bg-[#161921] text-[#C2C7D0] hover:bg-[#1E222D]')}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-[#C2C7D0]">Repeat on</span>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { label: 'Every day', days: allDays },
                    { label: 'Weekdays', days: [0, 1, 2, 3, 4] },
                    { label: 'Weekends', days: [5, 6] },
                  ].map(group => {
                    const same = when.days.length === group.days.length && group.days.every(d => when.days.includes(d));
                    return (
                      <button
                        key={group.label}
                        type="button"
                        disabled={locked}
                        onClick={() => change({ trigger: { ...when, days: group.days } })}
                        className={'rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors '
                          + (same
                            ? 'border border-sky-400/40 bg-sky-400/15 text-sky-200'
                            : 'border border-white/[0.08] bg-[#090A0D] text-[#9097A6] hover:text-[#F4F6F9]')}
                      >
                        {group.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="grid grid-cols-7 gap-1.5">
                {dayNames.map((dayName, day) => {
                  const selected = when.days.includes(day);
                  const next = selected ? when.days.filter(d => d !== day) : [...when.days, day].sort((a, b) => a - b);
                  return (
                    <button
                      key={dayName}
                      type="button"
                      disabled={locked}
                      aria-pressed={selected}
                      aria-label={dayName}
                      onClick={() => change({ trigger: { ...when, days: next } })}
                      className={'min-h-11 rounded-xl border text-xs font-medium transition-colors '
                        + (selected
                          ? 'border-sky-400/50 bg-sky-400/15 text-[#F4F6F9]'
                          : 'border-white/[0.08] bg-[#090A0D] text-[#9097A6] hover:bg-[#161921]')}
                    >
                      {shortDays[day]}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {when.kind === 'manual' && (
          <div className="mt-4 rounded-xl border border-white/[0.07] bg-[#090A0D] px-3.5 py-3 text-xs text-[#9097A6]">
            Save this automation to run all its steps on demand from the toolbar or sidebar using <strong className="text-[#C2C7D0]">Run Now</strong>.
          </div>
        )}

        {(when.kind === 'arrival' || when.kind === 'departure') && (
          <div className="mt-4 space-y-3 border-t border-white/[0.07] pt-4">
            <EntityPicker
              label="Person or device tracker"
              kinds={['person', 'device_tracker']}
              options={entities}
              value={when.entity}
              disabled={locked}
              placeholder="Choose a person or phone tracker…"
              onChange={value => change({ trigger: { ...when, entity: value } })}
            />
            {(when.or_entities ?? []).map((extra, index) => (
              <div key={index} className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <EntityPicker
                    label={(when.kind === 'departure' ? 'Or leaves ' : 'Or arrives ') + (index + 2)}
                    kinds={['person', 'device_tracker']}
                    options={entities}
                    value={extra}
                    disabled={locked}
                    placeholder="Choose another tracker…"
                    onChange={value => {
                      const next = (when.or_entities ?? []).map((row, i) => (i === index ? value : row));
                      change({ trigger: { ...when, or_entities: next } });
                    }}
                  />
                </div>
                <button
                  type="button"
                  disabled={locked}
                  className={button}
                  aria-label={'Remove ' + when.kind + ' device ' + (index + 2)}
                  onClick={() => {
                    const next = (when.or_entities ?? []).filter((_, i) => i !== index);
                    change({ trigger: { kind: when.kind, entity: when.entity, ...(next.length ? { or_entities: next } : {}) } });
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </div>
            ))}
            {(when.or_entities?.length ?? 0) < 3 && (
              <button
                type="button"
                disabled={locked}
                className={button}
                onClick={() => change({ trigger: { ...when, or_entities: [...(when.or_entities ?? []), ''] } })}
              >
                <Plus size={14} aria-hidden="true" /> Add another person
              </button>
            )}
            {hasUntrackedArrival && (
              <p className="rounded-xl border border-amber-400/20 bg-amber-400/[0.06] px-3 py-2 text-xs text-amber-200">
                No active phone tracker is linked in Home Assistant yet (<code className="text-[11px]">unknown</code>). Connect Home Assistant Companion on your phone so arrivals/departures can trigger automatically.
              </p>
            )}
          </div>
        )}

        {when.kind === 'sun' && (
          <div className="mt-4 space-y-3 border-t border-white/[0.07] pt-4">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Solar event">
              {[
                { event: 'sunset' as const, label: 'Sunset' },
                { event: 'sunrise' as const, label: 'Sunrise' },
              ].map(opt => {
                const active = when.event === opt.event;
                return (
                  <button
                    key={opt.event}
                    type="button"
                    disabled={locked}
                    aria-pressed={active}
                    onClick={() => change({ trigger: { kind: 'sun', event: opt.event } })}
                    className={'min-h-11 rounded-xl border px-4 text-sm font-medium transition-colors '
                      + (active
                        ? 'border-sky-400/50 bg-sky-400/15 text-[#F4F6F9]'
                        : 'border-white/[0.08] bg-[#090A0D] text-[#9097A6] hover:bg-[#161921]')}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            {(() => {
              const sunEntity = entities.find(e => e.entity_id === 'sun.sun');
              const builtIn = !sunEntity || sunEntity.source === 'hivemind_weather';
              return (
                <p className="text-xs text-[#9097A6]">
                  {builtIn ? (
                    <>
                      Fires once at your local solar horizon via Hivemind’s built-in Weather &amp; Sun tracker
                      {sunEntity?.subtitle ? ` (${sunEntity.subtitle})` : ' (set your city in System → Home Identity)'}.
                    </>
                  ) : (
                    <>
                      Fires once when Home Assistant’s <code className="text-[11px]">sun.sun</code> crosses the horizon
                      {sunEntity?.subtitle ? ` (${sunEntity.subtitle})` : ''}.
                    </>
                  )}
                </p>
              );
            })()}
          </div>
        )}

        {when.kind === 'motion' && (
          <div className="mt-4 space-y-3 border-t border-white/[0.07] pt-4">
            <EntityPicker
              label="Motion or presence sensor"
              kinds={['binary_sensor']}
              options={entities}
              value={when.entity}
              disabled={locked}
              placeholder="Choose a motion or occupancy sensor…"
              onChange={value => change({ trigger: { ...when, entity: value } })}
            />
            <div className="flex flex-wrap gap-2" role="group" aria-label="Sensor transition">
              {[
                { state: 'on' as const, label: 'Motion detected' },
                { state: 'off' as const, label: 'Cleared' },
              ].map(opt => {
                const active = when.state === opt.state;
                return (
                  <button
                    key={opt.state}
                    type="button"
                    disabled={locked}
                    aria-pressed={active}
                    onClick={() => change({ trigger: { ...when, state: opt.state } })}
                    className={'min-h-11 rounded-xl border px-4 text-sm font-medium transition-colors '
                      + (active
                        ? 'border-sky-400/50 bg-sky-400/15 text-[#F4F6F9]'
                        : 'border-white/[0.08] bg-[#090A0D] text-[#9097A6] hover:bg-[#161921]')}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            {!entities.some(e => e.domain === 'binary_sensor') && (
              <p className="rounded-xl border border-amber-400/20 bg-amber-400/[0.06] px-3 py-2 text-xs text-amber-200">
                No Home Assistant motion sensor (<code className="text-[11px]">binary_sensor</code>) is connected yet. Connect Home Assistant to trigger on physical motion, or use Schedule / Sunset / Weather Temperature standalone.
              </p>
            )}
          </div>
        )}

        {when.kind === 'sensor' && (() => {
          const pickedSensor = entities.find(e => e.entity_id === when.entity);
          return (
            <div className="mt-4 space-y-3 border-t border-white/[0.07] pt-4">
              <EntityPicker
                label="Measurement sensor"
                kinds={['sensor']}
                options={entities}
                value={when.entity}
                disabled={locked}
                placeholder="Choose a temperature, humidity, or lux sensor…"
                onChange={value => change({ trigger: { ...when, entity: value } })}
              />
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex gap-2" role="group" aria-label="Threshold direction">
                  {[
                    { dir: 'below' as const, label: 'Drops below' },
                    { dir: 'above' as const, label: 'Rises above' },
                  ].map(opt => {
                    const active = when.direction === opt.dir;
                    return (
                      <button
                        key={opt.dir}
                        type="button"
                        disabled={locked}
                        aria-pressed={active}
                        onClick={() => change({ trigger: { ...when, direction: opt.dir } })}
                        className={'min-h-11 rounded-xl border px-3.5 text-sm font-medium transition-colors '
                          + (active
                            ? 'border-sky-400/50 bg-sky-400/15 text-[#F4F6F9]'
                            : 'border-white/[0.08] bg-[#090A0D] text-[#9097A6] hover:bg-[#161921]')}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                <div className="w-36">
                  <Field label={'Threshold' + (pickedSensor?.unit ? ` (${pickedSensor.unit})` : '')}>
                    <input
                      type="number"
                      step="0.5"
                      className={input + ' tabular-nums'}
                      value={Number.isFinite(when.threshold) ? when.threshold : ''}
                      disabled={locked}
                      onChange={event => {
                        const val = Number(event.target.value);
                        if (Number.isFinite(val)) change({ trigger: { ...when, threshold: val } });
                      }}
                    />
                  </Field>
                </div>
              </div>
              {pickedSensor?.subtitle && (
                <p className="text-xs text-[#9097A6]">
                  Current reading: <strong className="text-[#C2C7D0]">{pickedSensor.subtitle}</strong>
                </p>
              )}
            </div>
          );
        })()}
      </NodeCard>

      <NodeCard
        tag="02 · If (Optional)"
        title="Time condition"
        note={condition ? `Only allow between ${condition.start} and ${condition.end}` : 'Run any time the trigger fires'}
        icon={<ListFilter size={15} strokeWidth={1.5} />}
        accentClass="border-white/[0.15] bg-[#161921] text-[#C2C7D0]"
      >
        {!condition ? (
          <button
            type="button"
            disabled={locked}
            className={button}
            onClick={() => change({ condition: { start: '18:00', end: '23:30', timezone } })}
          >
            <Plus size={14} aria-hidden="true" /> Only run inside a time window
          </button>
        ) : (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Earliest start">
                <input
                  type="time"
                  className={input + ' tabular-nums'}
                  value={condition.start}
                  onChange={e => change({ condition: { ...condition, start: e.target.value } })}
                />
              </Field>
              <Field label="Latest end">
                <input
                  type="time"
                  className={input + ' tabular-nums'}
                  value={condition.end}
                  onChange={e => change({ condition: { ...condition, end: e.target.value } })}
                />
              </Field>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-[#9097A6]">
                {condition.start > condition.end ? 'Crosses midnight automatically' : 'Same-day time window'} · {condition.timezone}
              </span>
              <button
                type="button"
                disabled={locked}
                className="text-xs font-medium text-[#C2C7D0] underline-offset-2 hover:text-[#F4F6F9] hover:underline"
                onClick={() => change({ condition: null })}
              >
                Remove time condition
              </button>
            </div>
          </div>
        )}
      </NodeCard>

      <NodeCard
        tag="03 · Then"
        title="Actions in sequence"
        note={`${draft.rows.length} of ${maxActions} steps · executed top to bottom`}
        icon={<Zap size={15} strokeWidth={1.5} />}
        accentClass="border-amber-400/35 bg-[#201A10] text-amber-300"
      >
        <p className="sr-only" role="status" aria-live="polite">
          {announcement}
        </p>

        <div className="space-y-3">
          {draft.rows.map(({ key, action }, index) => {
            const pickedEntity = entities.find(item => item.entity_id === action.entity);
            const titleLabel = actionTitle(action, entityDisplayName(action.entity, entities) || undefined);
            const dragging = picked === index;
            const dropTarget = hovering === index && picked !== null && picked !== index;

            return (
              <div
                key={key}
                data-action-row={index}
                className={'relative rounded-2xl border p-4 transition-colors '
                  + (dragging
                    ? 'border-white/30 bg-[#191D28]'
                    : dropTarget
                      ? 'border-amber-400/40 bg-[#161921]'
                      : 'border-white/[0.08] bg-[#141720]')}
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="grid size-6 shrink-0 place-items-center rounded-full bg-white/[0.08] text-xs font-semibold tabular-nums text-[#F4F6F9]">
                      {index + 1}
                    </span>
                    <strong className="truncate text-sm font-semibold text-[#F4F6F9]">{titleLabel}</strong>
                  </div>

                  <div className="flex items-center gap-1">
                    {!locked && draft.rows.length > 1 && (
                      <span
                        aria-hidden="true"
                        onPointerDown={event => {
                          if (event.button > 0) return;
                          event.currentTarget.setPointerCapture(event.pointerId);
                          drag.current = { key, x: event.clientX, y: event.clientY, started: false };
                        }}
                        onPointerMove={event => {
                          const current = drag.current;
                          if (!current || current.key !== key) return;
                          if (!current.started && Math.hypot(event.clientX - current.x, event.clientY - current.y) < 12) return;
                          current.started = true;
                          setPicked(index);
                          const over = Number(rowAt(event.clientX, event.clientY)?.dataset.actionRow);
                          setHovering(Number.isInteger(over) ? over : null);
                        }}
                        onPointerUp={event => {
                          const current = drag.current;
                          if (current?.started && current.key === key) {
                            const target = Number(rowAt(event.clientX, event.clientY)?.dataset.actionRow);
                            if (Number.isInteger(target) && target !== index) move(index, target);
                          }
                          dragEnd();
                        }}
                        onPointerCancel={dragEnd}
                        className="hidden size-9 cursor-grab touch-none place-items-center rounded-lg text-[#9097A6] hover:bg-white/[0.06] sm:grid"
                        title="Drag to reorder"
                      >
                        <GripVertical size={15} />
                      </span>
                    )}
                    <button
                      type="button"
                      className="grid size-9 place-items-center rounded-lg border border-white/[0.08] bg-[#090A0D] text-[#C2C7D0] hover:bg-[#1E222D] disabled:opacity-35"
                      aria-label={'Move step ' + (index + 1) + ' up'}
                      disabled={locked || index === 0}
                      onClick={e => moveWithFocus(index, index - 1, e.currentTarget)}
                    >
                      <ArrowUp size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="grid size-9 place-items-center rounded-lg border border-white/[0.08] bg-[#090A0D] text-[#C2C7D0] hover:bg-[#1E222D] disabled:opacity-35"
                      aria-label={'Move step ' + (index + 1) + ' down'}
                      disabled={locked || index === draft.rows.length - 1}
                      onClick={e => moveWithFocus(index, index + 1, e.currentTarget)}
                    >
                      <ArrowDown size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="grid size-9 place-items-center rounded-lg border border-white/[0.08] bg-[#090A0D] text-[#9097A6] hover:border-rose-400/35 hover:text-rose-300 disabled:opacity-35"
                      aria-label={'Delete step ' + (index + 1)}
                      disabled={locked || draft.rows.length <= 1}
                      onClick={() => setDraft({ ...draft, rows: draft.rows.filter(item => item.key !== key) })}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="mb-3 grid grid-cols-3 gap-1.5 rounded-xl border border-white/[0.07] bg-[#090A0D] p-1">
                  {([
                    { kind: 'light', label: 'Lights', icon: <Lightbulb size={13} aria-hidden="true" /> },
                    { kind: 'scene', label: 'Scene', icon: <Sparkles size={13} aria-hidden="true" /> },
                    { kind: 'climate', label: 'Climate', icon: <Thermometer size={13} aria-hidden="true" /> },
                  ] as const).map(tab => {
                    const active = action.kind === tab.kind;
                    return (
                      <button
                        key={tab.kind}
                        type="button"
                        disabled={locked}
                        onClick={() => {
                          if (tab.kind !== action.kind) updateAction(index, makeAction(tab.kind));
                        }}
                        className={'flex min-h-9 items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition-colors '
                          + (active ? 'bg-[#1E222D] text-[#F4F6F9]' : 'text-[#9097A6] hover:text-[#F4F6F9]')}
                      >
                        {tab.icon}
                        <span>{tab.label}</span>
                      </button>
                    );
                  })}
                </div>

                <EntityPicker
                  label={action.kind === 'light' ? 'Room or light' : action.kind === 'scene' ? 'Hue scene' : 'Climate device'}
                  kinds={[action.kind]}
                  options={entities}
                  value={action.entity}
                  disabled={locked}
                  placeholder={
                    action.kind === 'light'
                      ? 'Choose a room or light…'
                      : action.kind === 'scene'
                        ? 'Choose a scene…'
                        : 'Choose an Airco / thermostat…'
                  }
                  onChange={entity => updateAction(index, { ...action, entity })}
                />

                {action.kind === 'light' && (
                  <div className="mt-3 space-y-3 rounded-xl border border-white/[0.06] bg-[#090A0D]/70 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#C2C7D0]">Power state</span>
                      <div className="inline-flex rounded-lg border border-white/[0.08] bg-[#101217] p-0.5">
                        {(['on', 'off'] as const).map(st => {
                          const selected = action.state === st;
                          return (
                            <button
                              key={st}
                              type="button"
                              disabled={locked}
                              onClick={() =>
                                updateAction(
                                  index,
                                  st === 'on'
                                    ? { kind: 'light', entity: action.entity, state: 'on', brightness: action.brightness ?? 70 }
                                    : { kind: 'light', entity: action.entity, state: 'off' },
                                )
                              }
                              className={'rounded-md px-3 py-1 text-xs font-semibold transition-colors '
                                + (selected
                                  ? st === 'on'
                                    ? 'bg-amber-400/20 text-amber-200'
                                    : 'bg-white/[0.12] text-[#F4F6F9]'
                                  : 'text-[#9097A6] hover:text-[#F4F6F9]')}
                            >
                              {st === 'on' ? 'Turn On' : 'Turn Off'}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {action.state === 'on' && (
                      <div className="space-y-2 border-t border-white/[0.06] pt-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs text-[#C2C7D0]">Brightness</span>
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-semibold tabular-nums text-[#F4F6F9]">
                              {action.brightness !== undefined ? `${action.brightness}%` : 'Unchanged'}
                            </span>
                            <button
                              type="button"
                              disabled={locked}
                              onClick={() =>
                                updateAction(index, {
                                  ...action,
                                  brightness: action.brightness === undefined ? 60 : undefined,
                                })
                              }
                              className={'rounded-md px-2 py-0.5 text-[11px] transition-colors '
                                + (action.brightness === undefined
                                  ? 'border border-white/[0.16] bg-[#1E222D] text-[#F4F6F9]'
                                  : 'text-[#9097A6] hover:text-[#F4F6F9]')}
                            >
                              {action.brightness === undefined ? 'Customise %' : 'Keep current'}
                            </button>
                          </div>
                        </div>

                        {action.brightness !== undefined && (
                          <>
                            <input
                              type="range"
                              min={1}
                              max={100}
                              step={1}
                              disabled={locked}
                              aria-label={'Brightness for step ' + (index + 1)}
                              value={action.brightness}
                              style={{ '--slider-fill': 'rgba(245, 166, 35, 0.9)' } as CSSProperties}
                              onChange={e => updateAction(index, { ...action, brightness: Number(e.target.value) })}
                              className="hivemind-slider"
                            />
                            <div className="flex flex-wrap gap-1.5">
                              {brightnessPresets.map(pct => (
                                <button
                                  key={pct}
                                  type="button"
                                  disabled={locked}
                                  onClick={() => updateAction(index, { ...action, brightness: pct })}
                                  className={'rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums transition-colors '
                                    + (action.brightness === pct
                                      ? 'bg-amber-400/20 text-amber-200 ring-1 ring-amber-400/40'
                                      : 'border border-white/[0.07] bg-[#101217] text-[#9097A6] hover:text-[#F4F6F9]')}
                                >
                                  {pct}%
                                </button>
                              ))}
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {action.kind === 'climate' && (
                  <div className="mt-3 space-y-2.5 rounded-xl border border-white/[0.06] bg-[#090A0D]/70 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#C2C7D0]">Target temperature</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={locked || action.temperature <= 16}
                          aria-label="Decrease target temperature"
                          onClick={() =>
                            updateAction(index, {
                              ...action,
                              temperature: Math.max(16, Math.round((action.temperature - 0.5) * 2) / 2),
                            })
                          }
                          className="grid size-9 place-items-center rounded-lg border border-white/[0.09] bg-[#101217] text-[#F4F6F9] hover:bg-[#1E222D] disabled:opacity-40"
                        >
                          <Minus size={14} aria-hidden="true" />
                        </button>
                        <span className="min-w-[4.5rem] text-center text-base font-semibold tabular-nums text-[#F4F6F9]">
                          {action.temperature.toFixed(1)}°C
                        </span>
                        <button
                          type="button"
                          disabled={locked || action.temperature >= 24}
                          aria-label="Increase target temperature"
                          onClick={() =>
                            updateAction(index, {
                              ...action,
                              temperature: Math.min(24, Math.round((action.temperature + 0.5) * 2) / 2),
                            })
                          }
                          className="grid size-9 place-items-center rounded-lg border border-white/[0.09] bg-[#101217] text-[#F4F6F9] hover:bg-[#1E222D] disabled:opacity-40"
                        >
                          <Plus size={14} aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {climatePresets.map(temp => (
                        <button
                          key={temp}
                          type="button"
                          disabled={locked}
                          onClick={() => updateAction(index, { ...action, temperature: temp })}
                          className={'rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums transition-colors '
                            + (action.temperature === temp
                              ? 'bg-sky-400/20 text-sky-200 ring-1 ring-sky-400/40'
                              : 'border border-white/[0.07] bg-[#101217] text-[#9097A6] hover:text-[#F4F6F9]')}
                        >
                          {temp}°C
                        </button>
                      ))}
                    </div>

                    {pickedEntity && pickedEntity.hvac_mode === 'off' && (
                      <p className="text-[11px] text-amber-200/90">
                        Currently Off in Home Assistant (indoor {pickedEntity.current_temperature ?? '—'}°C). Turn Heat or Cool on before expecting setpoint writes to apply.
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          {([
            { kind: 'light', label: 'Add light / room' },
            { kind: 'scene', label: 'Add Hue scene' },
            { kind: 'climate', label: 'Add climate' },
          ] as const).map(item => (
            <button
              key={item.kind}
              type="button"
              className={button}
              disabled={locked || draft.rows.length >= maxActions}
              onClick={() => setDraft({ ...draft, rows: [...draft.rows, actionRow(makeAction(item.kind))] })}
            >
              <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
              {item.label}
            </button>
          ))}
        </div>
      </NodeCard>

      <Advanced title="Safety cooldown & time zone">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Cooldown between scheduled runs (minutes, 0–1440)">
            <input
              type="number"
              min={0}
              max={1440}
              className={input + ' tabular-nums'}
              value={draft.rule.cooldown_minutes}
              onChange={e => change({ cooldown_minutes: Number.parseInt(e.target.value || '0', 10) })}
            />
          </Field>
          <Field label="Rule time zone">
            <input
              className={input}
              value={when.kind === 'schedule' ? when.timezone : condition?.timezone ?? timezone}
              onChange={e => {
                const tz = e.target.value;
                change({
                  ...(when.kind === 'schedule' ? { trigger: { ...when, timezone: tz } } : {}),
                  ...(condition ? { condition: { ...condition, timezone: tz } } : {}),
                });
              }}
            />
          </Field>
        </div>
      </Advanced>
    </fieldset>
  );
}
