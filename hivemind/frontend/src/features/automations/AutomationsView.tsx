import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Beaker,
  CirclePause,
  GitBranch,
  Layers,
  Play,
  Plus,
  Save,
  Sparkles,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { StatusDot, useModalFocus } from '../../components/ui';
import { apiFetch, apiJson } from '../../lib/api';
import { Advanced, Builder, button, input, muted, primary } from './builder';
import { LightSweep } from './LightSweep';
import {
  actionTitle,
  asWorking,
  buildStarterTemplates,
  compile,
  entityDisplayName,
  equivalent,
  isBlankDraft,
  summarizeRule,
  triggerTitle,
  validation,
} from './model';
import { ImportSheet, RunHistory, SimulationSheet } from './tools';
import type { Collection, SavedRule, Working } from './model';

const api = '/api/automations';
let sessionDraft: Working | null = null;
type Decision = { title: string; note: string; next: string; action: () => void };
type Loading = 'loading' | 'ready' | 'offline';

function ruleStatus(rule: SavedRule, collection: Collection | null): string {
  if (rule.trigger.kind === 'manual') return 'One-tap ready';
  if (!rule.enabled) return 'Paused';
  return collection?.runner_enabled === true ? 'Live' : 'Runner offline';
}

function Confirm({
  decision,
  onClose,
  message,
  busy,
}: {
  decision: Decision | null;
  onClose: () => void;
  message: string;
  busy: boolean;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const ref = useModalFocus(Boolean(decision), cancel);
  if (!decision) return null;
  return (
    <dialog
      ref={ref}
      aria-labelledby="automation-confirm-title"
      aria-describedby="automation-confirm-note"
      onCancel={event => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-white/[0.12] bg-[#101217] p-5 text-[#F4F6F9] shadow-2xl backdrop:bg-black/65"
    >
      <h2 className="text-[16px] font-semibold" id="automation-confirm-title">
        {decision.title}
      </h2>
      <p className={muted + ' mt-2'} id="automation-confirm-note">
        {decision.note}
      </p>
      {message && (
        <p role="status" className="mt-2 text-sm text-rose-300">
          {message}
        </p>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button
          ref={cancel}
          type="button"
          className={button}
          aria-disabled={busy}
          onClick={() => {
            if (!busy) onClose();
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          className={primary}
          aria-disabled={busy}
          onClick={() => {
            if (!busy) decision.action();
          }}
        >
          {busy ? 'Working…' : decision.next}
        </button>
      </div>
    </dialog>
  );
}

export function AutomationsView() {
  const [collection, setCollection] = useState<Collection | null>(null);
  const [loading, setLoading] = useState<Loading>('loading');
  const [draft, updateDraft] = useState<Working | null>(() => sessionDraft);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [decision, setDecision] = useState<Decision | null>(null);
  const [tool, setTool] = useState<'simulation' | 'import' | null>(null);
  const [restoreImport, setRestoreImport] = useState(false);
  const [busy, setBusy] = useState(false);
  const [manualRunning, setManualRunning] = useState(false);
  const manualPending = useRef(false);
  const [historyVersion, setHistoryVersion] = useState(0);

  const loadRequest = useRef<AbortController | null>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  const editor = useRef<HTMLHeadingElement>(null);
  const newButton = useRef<HTMLButtonElement>(null);

  const rules = collection?.rules ?? [];
  const enabledCount = rules.filter(rule => rule.enabled).length;
  const entities = collection?.entities ?? [];
  const source = draft?.source;
  const compiled = draft ? compile(draft) : null;
  const dirty = Boolean(draft && (!source || (compiled && !equivalent(compiled, source))));
  const canMakeLive = collection?.live_available === true && collection?.runner_enabled === true;
  const manual = compiled?.trigger.kind === 'manual';
  const revisionConflict = Boolean(source && rules.some(rule => rule.id === source.id && rule.revision !== source.revision));
  const templates = useMemo(() => buildStarterTemplates(entities), [entities]);
  const liveSummary = compiled ? summarizeRule(compiled, entities) : '';

  function setDraft(next: Working | null) {
    sessionDraft = next;
    updateDraft(next);
  }

  async function load() {
    loadRequest.current?.abort();
    const controller = new AbortController();
    loadRequest.current = controller;
    setLoading('loading');
    try {
      const result = await apiFetch<Collection>(api, { cache: 'no-store', signal: controller.signal });
      if (!controller.signal.aborted) {
        setCollection(result);
        setLoading('ready');
        return result;
      }
    } catch {
      if (!controller.signal.aborted) setLoading('offline');
    } finally {
      if (loadRequest.current === controller) loadRequest.current = null;
    }
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      loadRequest.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  function focusEditor() {
    requestAnimationFrame(() => {
      editor.current?.focus();
    });
  }

  function switchDraft(next: Working, fromImport = false) {
    if (busy) return;
    if (fromImport) setTool(null);
    const apply = () => {
      setDecision(null);
      setRestoreImport(false);
      setError('');
      setNotice(fromImport ? 'Imported draft opened. Review before saving.' : '');
      setDraft(next);
      focusEditor();
    };
    if (!dirty) {
      apply();
      return;
    }
    setError('');
    setRestoreImport(fromImport);
    setDecision({
      title: 'Discard unsaved edits?',
      note: 'Your current unsaved changes won’t be kept. Any saved automations remain intact.',
      next: 'Switch automation',
      action: apply,
    });
  }

  function closeDecision() {
    setDecision(null);
    setError('');
    if (restoreImport) setTool('import');
    setRestoreImport(false);
  }

  function closeEditor() {
    if (busy || !draft) return;
    const reset = () => {
      setDecision(null);
      setRestoreImport(false);
      setError('');
      setNotice('');
      setDraft(null);
    };
    const needsConfirm = source ? dirty : !isBlankDraft(draft);
    if (!needsConfirm) {
      reset();
      return;
    }
    setError('');
    setDecision({
      title: 'Discard unsaved edits?',
      note: 'Your current unsaved changes won’t be kept. Any saved automations remain intact.',
      next: 'Discard',
      action: reset,
    });
  }

  function publish(saved: SavedRule) {
    setCollection(previous => {
      if (!previous) return { rules: [saved], live_available: false };
      const found = previous.rules.some(rule => rule.id === saved.id);
      return {
        ...previous,
        rules: found ? previous.rules.map(rule => (rule.id === saved.id ? saved : rule)) : [...previous.rules, saved],
      };
    });
    setDraft(asWorking(saved, saved));
  }

  async function request(operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await operation();
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : 'This request couldn’t be confirmed.');
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function save() {
    if (!compiled || source?.enabled || revisionConflict) return;
    const invalid = validation(compiled);
    if (invalid) {
      setError(invalid);
      return;
    }
    void request(async () => {
      const saved = await apiJson<SavedRule>(
        api,
        'POST',
        source ? { rule: compiled, id: source.id, revision: source.revision } : { rule: compiled },
      );
      if (!mounted.current) {
        if (sessionDraft === draft) sessionDraft = asWorking(saved, saved);
        return;
      }
      publish(saved);
      setNotice('Saved.');
    });
  }

  function toggleEnabled(targetRule: SavedRule, desired: boolean) {
    if (desired && (!canMakeLive || targetRule.trigger.kind === 'manual')) return;
    setError('');
    setDecision({
      title: desired ? `Enable “${targetRule.name}”?` : `Pause “${targetRule.name}”?`,
      note: desired
        ? `Future triggers (${triggerTitle(targetRule.trigger, entities)}) will automatically control your household devices. Nothing is triggered immediately.`
        : 'Scheduled and arrival runs will stop for this automation. Currently active lights or climate won’t change.',
      next: desired ? 'Enable automation' : 'Pause automation',
      action: () =>
        void request(async () => {
          const saved = await apiJson<SavedRule>(api + '/' + encodeURIComponent(targetRule.id) + '/enabled', 'POST', {
            enabled: desired,
            revision: targetRule.revision,
          });
          if (!mounted.current) return;
          if (source?.id === saved.id) {
            publish(saved);
          } else {
            setCollection(previous =>
              previous
                ? { ...previous, rules: previous.rules.map(r => (r.id === saved.id ? saved : r)) }
                : previous,
            );
          }
          setDecision(null);
          setNotice(saved.enabled ? `“${saved.name}” is now live.` : `“${saved.name}” paused.`);
        }),
    });
  }

  function runRuleNow(targetRule: SavedRule) {
    if (!canMakeLive || manualPending.current) return;
    const actionsPreview = targetRule.actions
      .map(a => actionTitle(a, entityDisplayName(a.entity, entities)))
      .join(', ');
    setError('');
    setDecision({
      title: 'Run “' + targetRule.name + '” now?',
      note: 'This sends commands now, without waiting for the trigger or checking the time window: ' + actionsPreview + '.',
      next: 'Run now',
      action: () => void dispatchOnce(targetRule),
    });
  }

  async function dispatchOnce(targetRule: SavedRule) {
    if (manualPending.current) return;
    manualPending.current = true;
    setManualRunning(true);
    setDecision(null);
    setNotice('Sending commands for “' + targetRule.name + '”…');
    try {
      const result = await apiJson<{ok: boolean; outcome: string; executed: number; total: number}>(
        api + '/' + encodeURIComponent(targetRule.id) + '/run', 'POST',
        {confirm: true, revision: targetRule.revision},
      );
      if (!mounted.current) return;
      setNotice(result.ok ? 'Run completed (' + result.executed + '/' + result.total + ' actions).'
        : 'Run ' + (result.outcome === 'cancelled' ? 'stopped' : 'could not be confirmed') + ' after ' + result.executed + '/' + result.total + ' actions. Check device state.');
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : 'This run couldn’t be confirmed.');
    } finally {
      manualPending.current = false;
      if (mounted.current) {
        setManualRunning(false);
        setHistoryVersion(v => v + 1);
      }
    }
  }

  function pauseAll() {
    if (!enabledCount && !manualPending.current) return;
    setError('');
    setDecision({
      title: 'Pause all live automations?',
      note: 'Pauses future triggers and asks active rule runs to stop before the next step. Commands already sent cannot be undone. Light Sweep is separate.',
      next: 'Pause all',
      action: () =>
        void request(async () => {
          const { paused } = await apiJson<{ paused: number }>(api + '/pause-all', 'POST', { confirm: true });
          if (!mounted.current) return;
          setCollection(previous =>
            previous ? { ...previous, rules: previous.rules.map(rule => ({ ...rule, enabled: false })) } : previous,
          );
          setDecision(null);
          setNotice((paused ? paused + (paused === 1 ? ' automation paused. ' : ' automations paused. ') : '') + 'Stop requested for active runs.');
          const fresh = await load();
          const refreshed = source?.enabled ? fresh?.rules.find(rule => rule.id === source.id) : undefined;
          if (refreshed && mounted.current && sessionDraft === draft) setDraft(asWorking(refreshed, refreshed));
        }),
    });
  }

  function remove() {
    if (!source || source.enabled) return;
    setError('');
    setDecision({
      title: `Delete “${source.name}”?`,
      note: 'This automation will be removed permanently. No household devices will change.',
      next: 'Delete automation',
      action: () =>
        void request(async () => {
          await apiJson(api + '/' + encodeURIComponent(source.id), 'DELETE', { revision: source.revision });
          if (!mounted.current) return;
          setCollection(previous =>
            previous ? { ...previous, rules: previous.rules.filter(rule => rule.id !== source.id) } : previous,
          );
          setDraft(null);
          setDecision(null);
          setNotice('Automation deleted.');
          requestAnimationFrame(() => newButton.current?.focus());
        }),
    });
  }

  function openSimulation() {
    if (!compiled) return;
    const invalid = validation(compiled);
    if (invalid) {
      setError(invalid);
      return;
    }
    setError('');
    setTool('simulation');
  }

  const roomCount = entities.filter(e => e.group === 'Rooms').length;
  const sceneCount = entities.filter(e => e.domain === 'scene').length;
  const climateCount = entities.filter(e => e.domain === 'climate').length;

  return (
    <div className="mx-auto max-w-6xl space-y-5 px-4 py-6 text-[#F4F6F9] sm:px-6 sm:py-8">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-white/[0.08] pb-5">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Automations</h1>
            <span className="inline-flex items-center gap-2 rounded-full border border-white/[0.08] bg-[#101217] px-3 py-1 text-xs font-medium text-[#C2C7D0]">
              <StatusDot ok={canMakeLive} />
              {canMakeLive
                ? `Engine Live · ${roomCount} rooms · ${sceneCount} scenes · ${climateCount} climate`
                : loading === 'loading'
                  ? 'Connecting to Hivemind…'
                  : 'Engine offline or draft-only'}
            </span>
          </div>
          <p className={muted}>
            Visual schedules, one-tap household scenes, and local device triggers connected directly to Home Assistant.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={primary}
            ref={newButton}
            disabled={busy}
            onClick={() => switchDraft(asWorking())}
          >
            <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
            New automation
          </button>
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => {
              setError('');
              setTool('import');
            }}
          >
            <Upload size={14} strokeWidth={1.5} aria-hidden="true" />
            Import
          </button>
          {(enabledCount > 0 || manualRunning) && (
            <button type="button" className={button} disabled={busy} onClick={pauseAll}>
              <CirclePause size={15} strokeWidth={1.5} aria-hidden="true" />
              {enabledCount ? 'Pause all (' + enabledCount + ')' : 'Stop active runs'}
            </button>
          )}
        </div>
      </header>

      {(notice || (error && !decision)) && (
        <div
          role={error ? 'alert' : 'status'}
          className={'rounded-xl border px-4 py-2.5 text-sm '
            + (error
              ? 'border-rose-400/30 bg-rose-400/[0.08] text-rose-200'
              : 'border-emerald-400/25 bg-emerald-400/[0.07] text-emerald-200')}
        >
          {error || notice}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[310px_minmax(0,1fr)]">
        <aside className="min-w-0 space-y-2.5" aria-label="Saved automations">
          <div className="flex items-center justify-between px-1">
            <h2 className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#9097A6]">
              Saved ({rules.length})
            </h2>
            {draft && (
              <button
                type="button"
                className="text-xs text-[#9097A6] hover:text-[#F4F6F9]"
                onClick={() => setDraft(null)}
              >
                Templates
              </button>
            )}
          </div>

          {loading === 'offline' ? (
            <div className="space-y-2 rounded-2xl border border-white/[0.08] bg-[#101217] p-4">
              <p className={muted}>Could not reach Director right now.</p>
              <button type="button" className={button} onClick={() => void load()}>
                Retry
              </button>
            </div>
          ) : loading === 'loading' && !rules.length ? (
            <p className="rounded-2xl border border-white/[0.08] bg-[#101217] p-4 text-sm text-[#9097A6]">
              Loading saved automations…
            </p>
          ) : rules.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/[0.10] bg-[#101217] p-4 text-xs leading-relaxed text-[#9097A6]">
              No saved automations yet. Pick a starter blueprint on the right or tap <strong className="text-[#C2C7D0]">New automation</strong>.
            </div>
          ) : (
            <div className="space-y-2">
              {rules.map(rule => {
                const selected = source?.id === rule.id;
                const isManual = rule.trigger.kind === 'manual';
                return (
                  <div
                    key={rule.id}
                    className={'rounded-2xl border p-3.5 transition-colors '
                      + (selected
                        ? 'border-white/25 bg-[#161921]'
                        : 'border-white/[0.08] bg-[#101217] hover:border-white/[0.15]')}
                  >
                    <button
                      type="button"
                      className="w-full text-left"
                      onClick={() => switchDraft(asWorking(rule, rule))}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="break-words text-sm font-semibold text-[#F4F6F9]">{rule.name}</span>
                        <span
                          className={'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium '
                            + (rule.enabled
                              ? 'bg-emerald-400/15 text-emerald-300'
                              : isManual
                                ? 'bg-sky-400/15 text-sky-200'
                                : 'bg-white/[0.06] text-[#9097A6]')}
                        >
                          {ruleStatus(rule, collection)}
                        </span>
                      </div>
                      <p className="mt-1.5 break-words text-xs text-[#9097A6]">
                        {triggerTitle(rule.trigger, entities)} · {rule.actions.length}{' '}
                        {rule.actions.length === 1 ? 'action' : 'actions'}
                      </p>
                    </button>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2.5">
                      {!isManual ? (
                        <button
                          type="button"
                          disabled={busy || (!rule.enabled && !canMakeLive)}
                          onClick={() => toggleEnabled(rule, !rule.enabled)}
                          className={'inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors '
                            + (rule.enabled
                              ? 'bg-emerald-400/15 text-emerald-200 hover:bg-emerald-400/25'
                              : 'border border-white/[0.09] bg-[#090A0D] text-[#C2C7D0] hover:text-[#F4F6F9]')}
                        >
                          <Zap size={12} aria-hidden="true" />
                          {rule.enabled ? 'Enabled' : 'Enable'}
                        </button>
                      ) : (
                        <span className="text-[11px] text-[#9097A6]">Manual trigger</span>
                      )}

                      <button
                        type="button"
                        disabled={busy || manualRunning || !canMakeLive}
                        onClick={() => runRuleNow(rule)}
                        className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-white/[0.09] bg-[#090A0D] px-2.5 text-xs font-medium text-[#F4F6F9] transition-colors hover:bg-[#1E222D] disabled:opacity-45"
                      >
                        <Play size={11} aria-hidden="true" />
                        Run now
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </aside>

        {draft ? (
          <section className="min-w-0 space-y-4" aria-label="Automation editor">
            <div className="space-y-4 rounded-2xl border border-white/[0.08] bg-[#101217] p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <h2 tabIndex={-1} ref={editor} className="text-lg font-semibold tracking-tight">
                    {source ? 'Edit automation' : 'New automation'}
                  </h2>
                  <span className="rounded-full bg-[#1E222D] px-2.5 py-0.5 text-xs font-medium text-[#C2C7D0]">
                    {dirty ? 'Unsaved edits' : source ? ruleStatus(source, collection) : 'Draft'}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {source && (
                    <>
                      <button
                        type="button"
                        className={button}
                        disabled={busy || manualRunning || !canMakeLive || dirty || revisionConflict}
                        onClick={() => runRuleNow(source)}
                      >
                        <Play size={14} strokeWidth={1.5} aria-hidden="true" />
                        Run now
                      </button>

                      {!manual && (
                        source.enabled ? (
                          <button
                            type="button"
                            className={button}
                            disabled={busy || revisionConflict}
                            onClick={() => toggleEnabled(source, false)}
                          >
                            <CirclePause size={14} strokeWidth={1.5} aria-hidden="true" />
                            Pause to edit
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-emerald-400/35 bg-emerald-400/15 px-3.5 text-sm font-semibold text-emerald-200 transition-colors hover:bg-emerald-400/25 disabled:opacity-45"
                            disabled={busy || !canMakeLive || dirty || revisionConflict}
                            onClick={() => toggleEnabled(source, true)}
                          >
                            <Zap size={14} strokeWidth={1.6} aria-hidden="true" />
                            Enable live
                          </button>
                        )
                      )}
                    </>
                  )}
                  <button
                    type="button"
                    className={button}
                    disabled={busy}
                    onClick={closeEditor}
                  >
                    <X size={14} strokeWidth={1.5} aria-hidden="true" />
                    {source ? 'Close' : 'Cancel'}
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-[#C2C7D0]">Automation name</span>
                  <input
                    maxLength={72}
                    className={input + ' text-base font-medium'}
                    value={draft.rule.name}
                    placeholder="e.g. Evening Wind-Down"
                    disabled={source?.enabled || busy}
                    onChange={event => setDraft({ ...draft, rule: { ...draft.rule, name: event.target.value } })}
                  />
                </label>

                <p className="rounded-xl border border-white/[0.06] bg-[#090A0D] px-3.5 py-2.5 text-xs leading-relaxed text-[#C2C7D0]">
                  <span className="mr-1.5 font-semibold uppercase tracking-[0.12em] text-[#9097A6]">Summary</span>
                  {liveSummary}
                </p>
              </div>

              {source?.enabled && (
                <p className="rounded-xl border border-emerald-400/25 bg-emerald-400/[0.06] px-3.5 py-2.5 text-xs text-emerald-200">
                  This automation is currently active in the background runner. Click <strong className="font-semibold">Pause to edit</strong> before changing its trigger or actions.
                </p>
              )}

              {revisionConflict && (
                <p role="status" className="text-xs text-amber-200">
                  This rule was modified elsewhere. Reopen it from the sidebar before saving.
                </p>
              )}
            </div>

            <Builder draft={draft} setDraft={setDraft} entities={entities} locked={Boolean(source?.enabled || busy)} />

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/[0.08] bg-[#101217] p-3.5 sm:p-4">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={event => {
                    event.currentTarget.focus();
                    openSimulation();
                  }}
                >
                  <Beaker size={15} strokeWidth={1.5} aria-hidden="true" />
                  Dry run
                </button>
                {source && !source.enabled && (
                  <button
                    type="button"
                    className={button}
                    disabled={busy || revisionConflict}
                    onClick={remove}
                  >
                    <Trash2 size={14} strokeWidth={1.5} aria-hidden="true" />
                    Delete
                  </button>
                )}
              </div>

              {!source?.enabled && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={button}
                    disabled={busy}
                    onClick={closeEditor}
                  >
                    {source ? 'Discard' : 'Cancel'}
                  </button>
                  <button
                    type="button"
                    className={primary}
                    disabled={!dirty || busy || revisionConflict}
                    onClick={save}
                  >
                    <Save size={15} strokeWidth={1.75} aria-hidden="true" />
                    {busy ? 'Saving…' : source ? 'Save changes' : 'Save automation'}
                  </button>
                </div>
              )}
            </div>

            {source && <RunHistory key={source.id} ruleId={source.id} version={historyVersion} />}
          </section>
        ) : (
          <section className="min-w-0 space-y-4" aria-label="Automation templates">
            <div className="rounded-2xl border border-white/[0.08] bg-[#101217] p-5 sm:p-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.16em] text-sky-300">
                    <Sparkles size={13} aria-hidden="true" />
                    Starter Blueprints
                  </div>
                  <h2 className="text-lg font-semibold tracking-tight text-[#F4F6F9]">
                    Start from a household preset
                  </h2>
                  <p className={muted}>
                    Pre-wired to your Philips Hue rooms, scenes, and climate devices. Customize every step before saving or enabling.
                  </p>
                </div>
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={() => switchDraft(asWorking())}
                >
                  <GitBranch size={14} aria-hidden="true" />
                  Blank flow
                </button>
              </div>

              <div className="mt-5 grid gap-3 sm:grid-cols-2">
                {templates.map(tpl => (
                  <button
                    key={tpl.id}
                    type="button"
                    disabled={busy}
                    onClick={() => switchDraft(asWorking(tpl.rule))}
                    className="group flex flex-col justify-between gap-3 rounded-2xl border border-white/[0.08] bg-[#090A0D] p-4 text-left transition-all hover:border-white/[0.22] hover:bg-[#141720]"
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-[#F4F6F9] group-hover:text-white">
                          {tpl.title}
                        </span>
                        <span className="rounded-full border border-white/[0.08] bg-[#161921] px-2.5 py-0.5 text-[11px] font-medium text-[#C2C7D0]">
                          {tpl.tag}
                        </span>
                      </div>
                      <p className="text-xs leading-relaxed text-[#9097A6]">{tpl.description}</p>
                    </div>
                    <p className="truncate border-t border-white/[0.06] pt-2.5 text-[11px] text-[#C2C7D0]">
                      {tpl.rule.actions.map(a => actionTitle(a, entityDisplayName(a.entity, entities))).join(' · ')}
                    </p>
                  </button>
                ))}
              </div>
            </div>

            <Advanced title="Hardware diagnostic: Guarded Light Sweep">
              <div className="flex items-center gap-2 text-xs text-[#9097A6] mb-2">
                <Layers size={14} aria-hidden="true" />
                <span>Floor-by-floor verification sweep (requires HTTPS & operator approval code)</span>
              </div>
              <LightSweep />
            </Advanced>
          </section>
        )}
      </div>

      {tool === 'simulation' && compiled && (
        <SimulationSheet open onClose={() => setTool(null)} rule={compiled} entities={entities} />
      )}
      <ImportSheet
        open={tool === 'import'}
        onClose={() => setTool(null)}
        onStage={rule => switchDraft(asWorking(rule), true)}
      />
      <Confirm decision={decision} message={error} busy={busy} onClose={closeDecision} />
    </div>
  );
}
