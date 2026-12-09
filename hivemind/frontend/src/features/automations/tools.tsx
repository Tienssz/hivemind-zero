import { useEffect, useId, useRef, useState } from 'react';
import { ArrowRight, Beaker, CircleCheck, Info, Plus, Trash2 } from 'lucide-react';
import { Sheet } from '../../components/ui';
import { apiFetch, apiJson } from '../../lib/api';
import { actionTitle, entityDisplayName, localMinute, triggerTitle, validation } from './model';
import { Advanced, button, Field, input, muted, primary } from './builder';
import type { Entity, ImportPreview, Rule, Simulation, Trigger } from './model';

const api = '/api/automations';
function message(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

export function SimulationSheet({
  open,
  onClose,
  rule,
  entities,
}: {
  open: boolean;
  onClose: () => void;
  rule: Rule;
  entities: Entity[];
}) {
  const [when, setWhen] = useState(() => {
    const trigger = rule.trigger;
    const now = new Date();
    if (trigger.kind !== 'schedule' || Intl.DateTimeFormat().resolvedOptions().timeZone !== trigger.timezone) {
      return localMinute(now);
    }
    const [hour, minute] = trigger.time.split(':').map(Number);
    const sample = new Date(now);
    sample.setHours(hour, minute, 0, 0);
    for (let offset = 0; offset <= 7; offset++) {
      if (
        sample >= now
        && sample.getHours() === hour
        && sample.getMinutes() === minute
        && trigger.days.includes((sample.getDay() + 6) % 7)
      ) {
        return localMinute(sample);
      }
      sample.setDate(sample.getDate() + 1);
      sample.setHours(hour, minute, 0, 0);
    }
    return localMinute(now);
  });
  const [kind, setKind] = useState<Trigger['kind']>(rule.trigger.kind);
  const [tracker, setTracker] = useState(
    rule.trigger.kind === 'arrival' || rule.trigger.kind === 'departure' ? rule.trigger.entity : '',
  );
  const [sunEvent, setSunEvent] = useState<'sunset' | 'sunrise'>(
    rule.trigger.kind === 'sun' ? rule.trigger.event : 'sunset',
  );
  const [motionEntity, setMotionEntity] = useState(
    rule.trigger.kind === 'motion' ? rule.trigger.entity : (entities.find(e => e.domain === 'binary_sensor')?.entity_id ?? ''),
  );
  const [motionState, setMotionState] = useState<'on' | 'off'>(
    rule.trigger.kind === 'motion' ? rule.trigger.state : 'on',
  );
  const [sensorEntity, setSensorEntity] = useState(
    rule.trigger.kind === 'sensor' ? rule.trigger.entity : (entities.find(e => e.domain === 'sensor')?.entity_id ?? ''),
  );
  const [sensorValue, setSensorValue] = useState<string>(
    rule.trigger.kind === 'sensor' ? String(rule.trigger.threshold - 1) : '19',
  );
  const arrivals = rule.trigger.kind === 'arrival' || rule.trigger.kind === 'departure'
    ? [rule.trigger.entity, ...(rule.trigger.or_entities ?? [])]
    : [];
  const arrivalOptions = useId();
  const [error, setError] = useState('');
  const [result, setResult] = useState<Simulation | null>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);

  async function simulate(event: React.FormEvent) {
    event.preventDefault();
    if (working.current) return;
    if ((kind === 'arrival' || kind === 'departure') && !/^(?:person|device_tracker)\.[a-z0-9_]+$/.test(tracker.trim())) {
      setError('Enter an entity for the simulated presence event, such as person.alex.');
      return;
    }
    if (kind === 'motion' && !/^binary_sensor\.[a-z0-9_]+$/.test(motionEntity.trim())) {
      setError('Enter a valid binary_sensor entity for the simulated motion event.');
      return;
    }
    const parsedSensor = Number(sensorValue);
    if (kind === 'sensor') {
      if (!/^sensor\.[a-z0-9_]+$/.test(sensorEntity.trim())) {
        setError('Enter a valid sensor entity.');
        return;
      }
      if (!Number.isFinite(parsedSensor)) {
        setError('Enter a numeric sample reading.');
        return;
      }
    }
    const at = new Date(when);
    if (!Number.isFinite(at.getTime())) {
      setError('Choose a valid simulation date and time.');
      return;
    }
    const invalid = validation(rule);
    if (invalid) {
      setError(invalid);
      return;
    }
    const payloadEvent =
      kind === 'arrival' || kind === 'departure'
        ? { kind, entity: tracker.trim() }
        : kind === 'sun'
          ? { kind, event: sunEvent }
          : kind === 'motion'
            ? { kind, entity: motionEntity.trim(), state: motionState }
            : kind === 'sensor'
              ? { kind, entity: sensorEntity.trim(), value: parsedSensor }
              : { kind };
    working.current = true;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      setResult(
        await apiJson<Simulation>(api + '/preview', 'POST', {
          rule,
          at: at.toISOString(),
          event: payloadEvent,
        }),
      );
    } catch (err) {
      setError(message(err, 'Couldn’t simulate this draft.'));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} onClose={onClose} title="Dry run simulation" subtitle="No commands are sent to your home">
      <form onSubmit={simulate} className="space-y-4">
        <p className={muted}>Test whether this automation matches at a sample time or arrival event.</p>
        <Field label="Simulated event">
          <select
            className={input}
            value={kind}
            onChange={event => {
              setKind(event.target.value as Trigger['kind']);
              setResult(null);
            }}
          >
            <option value="schedule">Scheduled time</option>
            <option value="sun">Sunset / Sunrise</option>
            <option value="motion">Motion / Presence</option>
            <option value="sensor">Sensor threshold</option>
            <option value="arrival">Arrival</option>
            <option value="departure">Departure</option>
            <option value="manual">One-tap manual</option>
          </select>
        </Field>
        {(kind === 'arrival' || kind === 'departure') && (
          <>
            <Field label={kind === 'departure' ? 'Simulated departure entity' : 'Simulated arrival entity'}>
              <input
                className={input}
                value={tracker}
                onChange={event => {
                  setTracker(event.target.value);
                  setResult(null);
                }}
                placeholder="person.owner"
                list={arrivals.length ? arrivalOptions : undefined}
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            {arrivals.length > 0 && (
              <datalist id={arrivalOptions}>
                {arrivals.map(entity => (
                  <option key={entity} value={entity} />
                ))}
              </datalist>
            )}
          </>
        )}
        {kind === 'sun' && (
          <Field label="Simulated solar event">
            <select
              className={input}
              value={sunEvent}
              onChange={event => {
                setSunEvent(event.target.value as 'sunset' | 'sunrise');
                setResult(null);
              }}
            >
              <option value="sunset">Sunset</option>
              <option value="sunrise">Sunrise</option>
            </select>
          </Field>
        )}
        {kind === 'motion' && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Simulated motion sensor">
              <input
                className={input}
                value={motionEntity}
                onChange={event => {
                  setMotionEntity(event.target.value);
                  setResult(null);
                }}
                placeholder="binary_sensor.backyard_guardian_motion"
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            <Field label="Simulated state">
              <select
                className={input}
                value={motionState}
                onChange={event => {
                  setMotionState(event.target.value as 'on' | 'off');
                  setResult(null);
                }}
              >
                <option value="on">Motion detected (on)</option>
                <option value="off">Cleared (off)</option>
              </select>
            </Field>
          </div>
        )}
        {kind === 'sensor' && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Simulated sensor entity">
              <input
                className={input}
                value={sensorEntity}
                onChange={event => {
                  setSensorEntity(event.target.value);
                  setResult(null);
                }}
                placeholder="sensor.wireless_temperature_sensor_x_temperature"
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            <Field label="Sample numeric reading">
              <input
                type="number"
                step="0.1"
                className={input + ' tabular-nums'}
                value={sensorValue}
                onChange={event => {
                  setSensorValue(event.target.value);
                  setResult(null);
                }}
              />
            </Field>
          </div>
        )}
        <Field label="Sample date & time">
          <input
            type="datetime-local"
            className={input}
            value={when}
            onChange={event => {
              setWhen(event.target.value);
              setResult(null);
            }}
          />
        </Field>
        <button type="submit" className={primary} aria-disabled={busy}>
          <Beaker size={15} strokeWidth={1.5} aria-hidden="true" /> {busy ? 'Simulating…' : 'Run dry run'}
        </button>
        {error && (
          <p role="alert" className="break-words text-sm text-rose-300">
            {error}
          </p>
        )}
        {result && (
          <section aria-label="Dry run trace" className="space-y-3 rounded-xl border border-white/[0.08] bg-[#161921] p-4">
            <h3 role="status" className="flex items-center gap-2 text-sm font-semibold text-[#F4F6F9]">
              {result.matched ? (
                <CircleCheck size={16} className="text-emerald-400" aria-hidden="true" />
              ) : (
                <Info size={16} className="text-[#9097A6]" aria-hidden="true" />
              )}
              {result.matched ? 'This event matches' : 'This event does not match'}
            </h3>
            <ol className="divide-y divide-white/[0.07]">
              {result.steps.map((step, index) => (
                <li key={index} className="flex flex-wrap justify-between gap-1 py-2 text-xs">
                  <strong className="break-words font-medium text-[#F4F6F9]">{step.label}</strong>
                  <span className="text-[#9097A6]">{step.status.replace(/_/g, ' ')}</span>
                </li>
              ))}
            </ol>
            {result.actions.length > 0 && (
              <div>
                <p className="mb-1 text-xs font-medium text-[#C2C7D0]">Planned actions</p>
                <ol className="list-inside list-decimal space-y-1 break-words text-xs text-[#9097A6]">
                  {result.actions.map((action, index) => (
                    <li key={index}>{actionTitle(action, entityDisplayName(action.entity, entities))}</li>
                  ))}
                </ol>
              </div>
            )}
          </section>
        )}
      </form>
    </Sheet>
  );
}

let mappingKey = 0;
export function ImportSheet({
  open,
  onClose,
  onStage,
}: {
  open: boolean;
  onClose: () => void;
  onStage: (rule: Rule) => void;
}) {
  const [source, setSource] = useState<'google' | 'hue'>('google');
  const [text, setText] = useState('');
  const [entries, setEntries] = useState<{ key: number; from: string; to: string }[]>([]);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const patch = (key: number, field: 'from' | 'to', value: string) => {
    setEntries(rows => rows.map(row => (row.key === key ? { ...row, [field]: value } : row)));
    setPreview(null);
  };

  async function readImport(event: React.FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    if (!text.trim()) {
      setError('Paste an export first.');
      return;
    }
    const mappings = entries.filter(row => row.from.trim() || row.to.trim());
    if (
      mappings.some(row => !row.from.trim() || !row.to.trim())
      || new Set(mappings.map(row => row.from.trim())).size !== mappings.length
    ) {
      setError('Fill in both sides of each mapping and use each exported name only once.');
      return;
    }
    pending.current = true;
    setBusy(true);
    setError('');
    setPreview(null);
    try {
      setPreview(
        await apiJson<ImportPreview>(api + '/import', 'POST', {
          source,
          text: text.trim(),
          mapping: Object.fromEntries(mappings.map(row => [row.from.trim(), row.to.trim()])),
        }),
      );
    } catch (err) {
      setError(message(err, 'Couldn’t preview this import.'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} onClose={onClose} title="Import automations" subtitle="Preview only · nothing runs">
      <form onSubmit={readImport} className="space-y-4">
        <p className={muted}>Translate Google Home Script Editor YAML/JSON or Philips Hue schedule JSON into editable drafts.</p>
        <Field label="Import source">
          <select
            className={input}
            value={source}
            onChange={event => {
              setSource(event.target.value as 'google' | 'hue');
              setPreview(null);
            }}
          >
            <option value="google">Google Home</option>
            <option value="hue">Philips Hue</option>
          </select>
        </Field>
        <Field label="Export data">
          <textarea
            className={input + ' min-h-28 resize-y font-mono'}
            rows={6}
            value={text}
            maxLength={32768}
            onChange={event => {
              setText(event.target.value);
              setPreview(null);
            }}
          />
        </Field>
        <fieldset className="space-y-2" aria-label="Device mappings">
          <p className="text-xs text-[#9097A6]">Map exported device names or IDs to Home Assistant entities.</p>
          {entries.map((row, index) => (
            <div key={row.key} className="grid gap-2 rounded-lg border border-white/[0.08] p-2 min-[450px]:grid-cols-[1fr_1fr_auto]">
              <Field label={'Exported name ' + (index + 1)}>
                <input maxLength={160} className={input} value={row.from} onChange={e => patch(row.key, 'from', e.target.value)} />
              </Field>
              <Field label={'HA entity ' + (index + 1)}>
                <input
                  maxLength={128}
                  className={input}
                  value={row.to}
                  placeholder="light.living_room_living_room"
                  onChange={e => patch(row.key, 'to', e.target.value)}
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </Field>
              <button
                type="button"
                className={button + ' self-end'}
                aria-label={'Remove mapping ' + (index + 1)}
                onClick={() => {
                  setEntries(rows => rows.filter(item => item.key !== row.key));
                  setPreview(null);
                }}
              >
                <Trash2 size={15} aria-hidden="true" />
              </button>
            </div>
          ))}
          <button
            type="button"
            className={button}
            disabled={entries.length >= 24}
            onClick={() => setEntries(rows => [...rows, { key: ++mappingKey, from: '', to: '' }])}
          >
            <Plus size={15} aria-hidden="true" />
            Add mapping
          </button>
        </fieldset>
        <button type="submit" className={primary} aria-disabled={busy}>
          {busy ? 'Reading export…' : 'Preview import'}
        </button>
        {error && (
          <p role="alert" className="break-words text-sm text-rose-300">
            {error}
          </p>
        )}
        {preview && (
          <section aria-label="Import preview" className="space-y-3 border-t border-white/[0.07] pt-4">
            <h3 role="status" className="text-sm font-semibold">
              {preview.rules.length} {preview.rules.length === 1 ? 'draft' : 'drafts'} ready to review
            </h3>
            {preview.warnings.length > 0 && (
              <ul aria-label="Import warnings" className="list-inside list-disc space-y-1.5 break-words rounded-xl bg-[#161921] p-3 text-xs text-[#C2C7D0]">
                {preview.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            )}
            {preview.rules.map((rule, index) => (
              <div className="space-y-2 rounded-xl border border-white/[0.08] bg-[#161921] p-3" key={index}>
                <p className="break-words text-sm font-semibold">{rule.name}</p>
                <p className="break-words text-xs text-[#9097A6]">
                  {triggerTitle(rule.trigger)} · {rule.actions.length} {rule.actions.length === 1 ? 'action' : 'actions'}
                </p>
                <button type="button" className={button} onClick={() => onStage(rule)} aria-label={'Open draft: ' + rule.name}>
                  Open draft <ArrowRight size={14} aria-hidden="true" />
                </button>
              </div>
            ))}
          </section>
        )}
      </form>
    </Sheet>
  );
}

type HistoryItem = {
  id: string;
  rule_id: string;
  revision: number;
  started_at: string;
  outcome: 'claimed' | 'completed' | 'failed' | 'cancelled';
};

export function RunHistory({ ruleId, version = 0 }: { ruleId: string; version?: number }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [items, setItems] = useState<HistoryItem[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!historyOpen) return;
    const controller = new AbortController();
    setFailed(false);
    setItems(null);
    void apiFetch<{ runs: HistoryItem[] }>(api + '/' + encodeURIComponent(ruleId) + '/history', {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(({ runs }) => {
        if (!controller.signal.aborted) setItems(runs);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [historyOpen, ruleId, refresh, version]);

  return (
    <Advanced title="Recent run history" onToggle={setHistoryOpen}>
      {failed ? (
        <>
          <p role="status" className={muted}>
            Run history unavailable.
          </p>
          <button type="button" className={button} onClick={() => setRefresh(v => v + 1)}>
            Retry history
          </button>
        </>
      ) : items === null ? (
        <p role="status" className={muted}>
          Loading run history…
        </p>
      ) : items.length === 0 ? (
        <p className={muted}>No live runs recorded yet. Dry runs never appear here.</p>
      ) : (
        <ol className="divide-y divide-white/[0.08]">
          {items.slice(0, 12).map(item => {
            const date = new Date(item.started_at);
            const when = Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Time unavailable';
            const outcome = { claimed: 'In progress', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled' }[item.outcome];
            const color = item.outcome === 'completed'
              ? 'text-emerald-300'
              : item.outcome === 'failed'
                ? 'text-rose-300'
                : 'text-[#C2C7D0]';
            return (
              <li key={item.id} className="flex flex-wrap justify-between gap-1 py-2 text-xs">
                <strong className={color}>{outcome ?? 'Unknown result'}</strong>
                <time className="tabular-nums text-[#9097A6]" dateTime={item.started_at}>
                  {when}
                </time>
              </li>
            );
          })}
        </ol>
      )}
    </Advanced>
  );
}
