import { useState } from 'react';
import { ArrowDown, Lightbulb, Play, ShieldCheck } from 'lucide-react';
import { apiFetch, apiJson } from '../../lib/api';

type Floor = {label: string; count?: number};
type Plan = {available: boolean; floors: Floor[]};
const initialFloors = ['Ground floor', 'First floor', 'Top floor'].map(label => ({label}));

export function LightSweep() {
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState<Plan>({available: false, floors: initialFloors});
  const [code, setCode] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const secure = window.location.protocol === 'https:';
  async function preview() {
    setOpen(true); setNote('This is a plan only. No lights were changed.'); setError('');
    try {
      const current = await apiFetch<Plan>('/api/automations/light-sweep');
      if (current && Array.isArray(current.floors)) setPlan(current);
    } catch {
      setPlan({available: false, floors: initialFloors});
      setError('Could not check the live setup. Close the preview and try again.');
    }
  }
  async function run() {
    if (!plan.available || !secure || !ready || !code.trim() || busy) return;
    setBusy(true); setError(''); setNote('Sending the sweep in floor order…');
    try {
      const result = await apiJson<{completed: number}>('/api/automations/light-sweep', 'POST', {code: code.trim(), ready: true});
      setNote('Commands sent to ' + result.completed + ' floors. Check the lights in person.');
    } catch (e) {
      setNote(''); setError(e instanceof Error ? e.message : 'Could not verify the sweep. Check before trying again.');
    } finally { setCode(''); setReady(false); setBusy(false); }
  }
  const button = 'inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-sm font-medium hover:bg-white/10 disabled:opacity-50';
  return <section aria-labelledby="light-sweep-heading" className="rounded-2xl border border-white/10 bg-[#101217] p-4 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-start gap-3">
        <span className="rounded-xl bg-amber-400/10 p-2 text-amber-300"><Lightbulb size={19} aria-hidden="true" /></span>
        <div><h2 id="light-sweep-heading" className="text-sm font-semibold">Light Sweep</h2>
          <p className="mt-1 text-sm text-[#9EA6B7]">One pass. Ground floor to top floor.</p></div>
      </div>
      <button type="button" className={button} aria-expanded={open} aria-controls="light-sweep-plan" disabled={busy}
        onClick={() => open ? (setOpen(false),setReady(false),setCode('')) : void preview()}>
        <Play size={15} aria-hidden="true" />{open ? 'Close preview' : 'Preview sweep'}</button>
    </div>
    {open && <div id="light-sweep-plan" className="mt-4 border-t border-white/10 pt-4">
      <ol aria-label="Sweep order" className="flex flex-col gap-2 sm:flex-row">
        {plan.floors.map((floor,i) => <li key={floor.label} className="flex items-center gap-2 rounded-lg bg-white/5 p-2.5 text-sm">
          <span className="text-amber-300 tabular-nums">{i+1}.</span> {floor.label}
          {floor.count !== undefined && <span className="text-[#9EA6B7]">({floor.count} lights)</span>}
          {i < plan.floors.length - 1 && <ArrowDown size={14} className="text-[#9EA6B7] sm:-rotate-90" aria-hidden="true" />}
        </li>)}
      </ol>
      <p className="mt-3 text-sm text-[#9EA6B7]" role="status">{note}</p>
      {error && <p className="mt-2 text-sm text-rose-300" role="alert">{error}</p>}
      {!plan.available ? !error && <div className="mt-2 space-y-1 text-sm text-[#9EA6B7]">
          <p>Live sweep needs setup.</p>
          <p>Ask your Hivemind operator to approve the exact bulbs for each floor. This is separate from the lights shown in Automations. You do not need to turn anything on.</p>
          {!secure && <p>After setup, open Director at its private HTTPS address to run it.</p>}
        </div>
       : !secure ? <p className="mt-2 text-sm text-[#9EA6B7]">Running requires a trusted HTTPS connection.</p>
       : <div className="mt-4 space-y-3">
          <p className="inline-flex items-start gap-2 text-sm text-[#9EA6B7]"><ShieldCheck size={17} aria-hidden="true" />Only run when everyone at home is comfortable with a brief light pulse.</p>
          <p className="text-sm text-[#9EA6B7]">Ask your Hivemind operator for a one-time approval code. It expires after five minutes.</p>
          <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={ready} onChange={e => setReady(e.target.checked)} />Everyone is ready for the sweep</label>
          <div className="flex flex-wrap items-end gap-2">
           <label className="grid gap-1 text-sm">One-time approval code<input value={code} onChange={e=>setCode(e.target.value)} type="password" autoComplete="off" maxLength={32}
             className="min-h-11 rounded-xl border border-white/15 bg-[#090A0D] px-3" /></label>
           <button type="button" className={button} onClick={() => void run()} disabled={!ready || !code.trim() || busy}>Run sweep once</button>
          </div>
        </div>}
    </div>}
  </section>;
}
